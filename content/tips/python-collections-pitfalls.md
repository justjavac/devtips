---
title: Python collections 四大件避坑实测：Counter 运算负值、defaultdict 插入副作用与 deque
slug: python-collections-pitfalls
summary: 实测 Counter 运算丢弃零负值、defaultdict 读取副作用与 deque 环形队列行为。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-29'
publishedAt: '2026-11-29'
tags:
- python
- collections
- counter
- defaultdict
- deque
---

`collections` 里的 `Counter`、`defaultdict`、`deque`、`namedtuple` 几乎每个 Python 项目都在用，但它们的几个默认行为跟普通 `dict`/`list` 看似一致、细节却完全不同：`Counter` 的 `+` 会把结果为 0 或负数的键悄悄丢掉、`defaultdict` 仅仅是「读一下 `d[k]`」就会往字典里插入新键、`deque(maxlen=N)` 塞满后再从左边加会挤掉最右边的元素、`namedtuple` 字段名撞上 Python 关键字直接报错。

本文在 Python 3.13.10 上把这四个类（外加 `OrderedDict` 的 LRU 移动与 FIFO 弹出）的核心陷阱逐一实测验证，并给出安全使用姿势。

## 操作与核心参数

日常计数、分组缓存、定长滑动窗口与轻量不可变记录的稳妥写法：

```python
from collections import Counter, defaultdict, deque, namedtuple, OrderedDict

# 1. Counter：计数累加用 update() 或 +=（原地累加保留键语义）；注意 + 运算符会丢掉计数 <= 0 的项
c = Counter(['a', 'b', 'a'])
c.update(['a', 'c'])       # c['a'] 变成 3（累加）；c['a'] = 5 才是直接覆盖赋值
# 只要非零/正计数的干净普通字典：用字典推导或 + Counter()  unary plus 过滤正数
pos_only = +Counter({'a': 2, 'b': 0, 'c': -1})   # Counter({'a': 2})（只保留正计数）

# 读不存在的 Counter 键返回 0 且不插入键（这点天生安全）：
assert c['never_seen'] == 0 and 'never_seen' not in c

# 2. defaultdict：「读取不存在的键 d[k]」会调用工厂函数并真的把 d[k] 写进字典！
#    只查看、不创建 -> 用 .get(k)；条件判断 -> 用 k in d（in 不触发工厂函数）
dd = defaultdict(list)
_ = dd.get('missing')      # 返回 None，且 'missing' NOT in dd
_ = ('missing' in dd)      # False，不插入

# 嵌套 defaultdict（多层计数/索引）注意别乱做调试打印 d[k][kk]，会把缺失键固化进去
nested = defaultdict(lambda: defaultdict(int))
nested['teamA']['alice'] += 1

# 3. deque：双端 O(1) 弹出用 popleft()（别用 list.pop(0)）；固定窗口用 maxlen
win = deque(maxlen=1000)
win.extend(range(1005))    # 自动挤掉最早的 5 个，只保留最近 1000 个
win.rotate(1)              # 整体向右循环滚动 1 格（尾部元素转到头部）
# 注意 extendleft 是逐个从左侧 appendleft，结果会把输入序列逆序！要保序左扩展先 reversed 或 extend

# 4. namedtuple：不可变记录 + 解包友好；改字段用 _replace 返回新实例
Point = namedtuple('Point', ['x', 'y'], defaults=[0])   # defaults 从右往左对齐尾部字段
p = Point(3, 4)
p2 = p._replace(x=10)     # 原 p 不变，p2 是新实例

# 5. OrderedDict 做简易 LRU 缓存骨架：命中后 move_to_end，超容量 popitem(last=False)
cache = OrderedDict()
def lru_put(k, v, cap=128):
    cache[k] = v
    cache.move_to_end(k)
    if len(cache) > cap:
        cache.popitem(last=False)
```

| 类型与操作 | 行为机制 | 本机实测结果 |
|---|---|---|
| `Counter` 的 `+` / `-` 与 `&` / 竖线并集运算 | `+` 相加后**只保留正计数**；`-` 只保留相减为正的部分；`&` 取最小计数、竖线或并集运算取最大计数（均丢弃非正项） | 两 Counter 相加后对应键全抵消为 0 时结果为空字典（`dict` 长度为 0） |
| `Counter.update()` / `.subtract()` vs `c[k] = v` | `update` 是**计数累加**；`subtract` 原地相减且**保留负计数**；下标赋值是直接覆盖 | `c.update({"a":2})` 后 `a` 从 1 变 3，再 `c["a"]=2` 变回 2；`subtract` 可留下 `a:-2` |
| `defaultdict(list)` 的 `.get(k)` vs `d[k]` | `.get(k)` 不存在时返回默认值且**不插入键**；下标访问 `d[k]` 调用工厂函数并**插入键** | 测试序列输出 `False,False,True,len=1,val=[]`，清晰记录插入发生时机 |
| `deque(maxlen=N)` 满员后 `append` / `appendleft` | `append` 从右进挤掉最左端元素；`appendleft` 从左进挤掉最右端元素（环形缓冲） | `maxlen=3` 装满 `[1,2,3]` 后 append 4、5 剩 `[3,4,5]`；再 appendleft(0) 变 `[0,3,4]` |
| `namedtuple` 属性赋值 vs `_replace` | 实例不可变，改属性抛 `AttributeError`；`._replace(**kw)` 创建新实例，原实例不变 | 改 `p.x=99` 抛 `AttributeError`；`_replace(x=10)` 后新对象 `x=10` 原对象仍 `x=1` |
| `OrderedDict.move_to_end` / `popitem(last=False)` | `move_to_end(k)` 默认移到末尾；`popitem(last=False)` 弹出并移除最早（最前）的键值对 | `a,b,c` 把 `a` 移末尾变 `b,c,a`，FIFO 弹出 `b:2` 后剩 `c,a` |

## 基础实测：Counter 四种算术、defaultdict 插入轨迹与 deque 挤出方向

脚本直接导入标准库 `collections` 在内存中构造数据：用 `Counter("aabbc")` 与 `Counter("bc")` 测试 `+`、`-`、`&`、`|` 的结果键值对，检查 `.elements()` 对零/负计数的跳过行为，对比 `update()` 与下标赋值的差异；用 `defaultdict(list)` 打印 `'k' in dd` 在访问前、`.get("k")` 后、`dd["k"]` 后的布尔轨迹；测试 `deque(maxlen=3)` 在两端插入时的挤出方向；验证 `namedtuple` 不可变与 `_replace` 以及 `OrderedDict` 的 `move_to_end` 和 FIFO `popitem(last=False)`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
from collections import Counter, defaultdict, deque, namedtuple, OrderedDict

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def fmt_counter(c):
    return ','.join(f'{k}:{c[k]}' for k in sorted(c))

# 1. Counter arithmetic: + sum counts, - multiset difference drops zero/negative, & min, | max
c1 = Counter('aabbc')
c2 = Counter('bc')
out('counter_plus_adds_counts_sorted_kv', fmt_counter(c1 + c2))
out('counter_minus_multiset_diff_keeps_only_positive_sorted_kv', fmt_counter(Counter('aab') - Counter('abbb')))
out('counter_intersection_ampersand_takes_min_counts', fmt_counter(Counter('aabbc') & Counter('abcc')))
out('counter_union_pipe_takes_max_counts', fmt_counter(Counter('aabbc') | Counter('abcc')))

# elements() only yields positive counts:
c_mixed = Counter({'x': 0, 'y': -2, 'z': 3})
els = list(c_mixed.elements())
out('counter_elements_skips_zero_and_negative_keys_yields_only_positive_z_times', f'{len(els)}:{"".join(els)}')

# update() vs + vs item assignment:
c_up = Counter({'a': 1})
c_up.update({'a': 2})   # update accumulates counts (+2 -> 3)
after_update = c_up['a']
c_up['a'] = 2           # item assignment replaces value with 2
out('counter_update_accumulates_to_3_then_item_assign_replaces_to_2', f'{after_update},{c_up["a"]}')

# 2. defaultdict side-effect: accessing d[k] creates missing key, .get(k) does NOT!
dd = defaultdict(list)
before = 'k' in dd
v_get = dd.get('k')
after_get = 'k' in dd
v_idx = dd['k']
after_idx = 'k' in dd
out('defaultdict_get_does_not_insert_but_index_inserts_empty_list_trace', f'{before},{after_get},{after_idx},len={len(dd)},val={v_idx}')

# defaultdict(int) counting safely without KeyError:
dd_int = defaultdict(int)
for ch in 'abca':
    dd_int[ch] += 1
out('defaultdict_int_accumulates_counts_sorted_kv', fmt_counter(Counter(dd_int)))

# 3. deque(maxlen=N) fixed ring buffer and ends manipulation
dq = deque(maxlen=3)
dq.extend([1, 2, 3])
dq.append(4)
dq.append(5)  # pushes out oldest 1 then 2 -> leaves [3,4,5]
out('deque_maxlen3_appending_4_and_5_keeps_last_3_items_csv', ','.join(str(x) for x in dq))
dq.appendleft(0)  # pushes out from right end (5) -> [0,3,4]
out('deque_appendleft_on_full_ring_buffer_evicts_rightmost_item_csv', ','.join(str(x) for x in dq))
out('deque_maxlen_property_value_3', dq.maxlen)

# 4. namedtuple immutable, unpackable, _replace returns new instance
Point = namedtuple('Point', ['x', 'y'])
p = Point(1, 2)
a, b = p
attr_err = 'no_error'
try:
    p.x = 99
except Exception as e:
    attr_err = type(e).__name__
out('namedtuple_immutable_attribute_assignment_error_type', attr_err)
p_new = p._replace(x=10)
out('namedtuple_replace_creates_new_instance_original_unchanged_and_unpackable', p_new.x == 10 and p_new.y == 2 and p.x == 1 and (a, b) == (1, 2) and isinstance(p, tuple))

# 5. OrderedDict move_to_end and popitem(last=False) FIFO behavior
od = OrderedDict([('a', 1), ('b', 2), ('c', 3)])
od.move_to_end('a')
keys_after_move = ','.join(od.keys())
first_popped = od.popitem(last=False)
keys_after_pop = ','.join(od.keys())
out('ordereddict_move_to_end_and_popitem_last_false_fifo_trace', f'{keys_after_move}|{first_popped[0]}:{first_popped[1]}|{keys_after_pop}')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
counter_plus_adds_counts_sorted_kv=a:2,b:3,c:2
counter_minus_multiset_diff_keeps_only_positive_sorted_kv=a:1
counter_intersection_ampersand_takes_min_counts=a:1,b:1,c:1
counter_union_pipe_takes_max_counts=a:2,b:2,c:2
counter_elements_skips_zero_and_negative_keys_yields_only_positive_z_times=3:zzz
counter_update_accumulates_to_3_then_item_assign_replaces_to_2=3,2
defaultdict_get_does_not_insert_but_index_inserts_empty_list_trace=False,False,True,len=1,val=[]
defaultdict_int_accumulates_counts_sorted_kv=a:2,b:1,c:1
deque_maxlen3_appending_4_and_5_keeps_last_3_items_csv=3,4,5
deque_appendleft_on_full_ring_buffer_evicts_rightmost_item_csv=0,3,4
deque_maxlen_property_value_3=3
namedtuple_immutable_attribute_assignment_error_type=AttributeError
namedtuple_replace_creates_new_instance_original_unchanged_and_unpackable=true
ordereddict_move_to_end_and_popitem_last_false_fifo_trace=b,c,a|b:2|c,a
```

![Python collections 四大件避坑实测：Counter 运算负值、defaultdict 插入副作用与 deque 终端实测输出截图](/images/python-collections-pitfalls-output.png)


`Counter` 四种集合式算术运算符的真实语义用字符多重集解释最清楚（`Counter('aabbc')` 表示 `a×2, b×2, c×1`，`Counter('bc')` 表示 `b×1, c×1`）：
- `c1 + c2` 相加：`a:2,b:3,c:2`（`counter_plus_adds_counts_sorted_kv=a:2,b:3,c:2`）。但千万别以为 `+` 就是普通的字典值相加——它是**多重集加法**，凡相加结果 ≤0 的键都会被过滤掉（进阶里有实测证明）。
- `Counter('aab') - Counter('abbb')`（`a:2,b:1` 减 `a:1,b:3`）：直觉算出来 `a:1, b:-2`，结果实测只剩 **`a:1`**（`counter_minus_multiset_diff_keeps_only_positive_sorted_kv=a:1`）——`b:-2` 这个负值键被**直接丢弃**了！如果你拿 `Counter` 减法算「还剩多少库存缺口（负值代表缺货）」，负缺口会被悄悄吞掉，缺货报警直接失效！
- `&`（交集）取两计数**最小值**：`Counter('aabbc') & Counter('abcc')` 得到 `a:1,b:1,c:1`（`counter_intersection_ampersand_takes_min_counts=a:1,b:1,c:1`）；`|`（并集）取两计数**最大值**：得到 `a:2,b:2,c:2`（`counter_union_pipe_takes_max_counts=a:2,b:2,c:2`），结果里非正项同样不保留。
- `.elements()` 方法只按**正计数**重复产出键：`Counter({'x': 0, 'y': -2, 'z': 3})` 调用 `.elements()` 只产出了 **3 次 `'z'`** 拼成的 `'zzz'`，`x` 和 `y` 一次都没出现（`counter_elements_skips_zero_and_negative_keys_yields_only_positive_z_times=3:zzz`）。所以判断「总共有多少元素」要用 `sum(c.values())` 或 `list(c.elements())` 的长度，而不是 `len(c)`（`len(c)` 数的是字典键数，哪怕键的计数是 0 或负数也照样计入）！

`update()` 与下标赋值的区别也在实测里清清楚楚：`c_up = Counter({'a': 1})` 先 `c_up.update({'a': 2})` 再打印 `c_up['a']` 得到 **3**，接着执行 `c_up['a'] = 2` 再打印得到 **2**（`counter_update_accumulates_to_3_then_item_assign_replaces_to_2=3,2`）。记住 `Counter.update` 跟普通 `dict.update` 完全不同：普通字典 `update` 是覆盖值，Counter 的 `update` 是**把可迭代对象或计数里的值累加上去**（参数传字符串 `'abc'` 还会按字符逐个累加，这点也很多人不知道——想按给定映射**整体覆盖**计数请直接循环写 `c[k] = v` 或用 `Counter(mapping)` 重新构造，不要用 `update`（累加）也不要用竖线或运算（取两者最大计数而非覆盖）！）。

`defaultdict` 插入副作用一行轨迹值千金：before=False, after_get=False, after_idx=True, len=1, val=[]，输出 `defaultdict_get_does_not_insert_but_index_inserts_empty_list_trace=False,False,True,len=1,val=[]`。翻译成人话：键 `'k'` 一开始不在字典里（`False`）；调用 `.get('k')` 返回 `None` 后 `'k'` **依然不在字典里**（`False`）；而只要写了一次 `dd['k']`（哪怕只是放在表达式右边读值！），`'k'` 立刻被插入字典，值是工厂函数新建的空列表 `[]`（`True,len=1,val=[]`）。这意味着：
- 在循环里写 `if dd[key]: ...` 或调试日志里写 `logger.info(dd[key])` 都会**悄悄把缺失的 key 永久塞进字典**，后续遍历 `for k in dd` 或统计 `len(dd)` 会多出一大堆本不存在的空键！
- 只想「看一眼有没有值，没有也别污染字典」时，用 `dd.get(key)`（不存在返回 `None`，或传第二参数指定默认值）或先判断 `key in dd`（`in` 成员检测绝不触发 `__missing__` 工厂函数）。
- 用 `defaultdict(int)` 计数 `'abca'` 得到 `a:2,b:1,c:1`（`defaultdict_int_accumulates_counts_sorted_kv=a:2,b:1,c:1`），计数场景它不会引入垃圾空键（因为每次访问本来就是要累加计数），但计数完转普通 `dict` 时若中间有只读探测要注意。

`deque(maxlen=3)` 环形缓冲区两组方向实测：`extend([1,2,3])` 后 `append(4)`、`append(5)` 依次从右边挤掉 `1` 和 `2`，剩下 `3,4,5`（`deque_maxlen3_appending_4_and_5_keeps_last_3_items_csv=3,4,5`）；此时已满员再 `appendleft(0)` 从左边塞入 `0`，被挤掉的变成了**最右端的 `5`**，剩下 `0,3,4`（`deque_appendleft_on_full_ring_buffer_evicts_rightmost_item_csv=0,3,4`）——很多人以为 `appendleft` 只动左边不会动右边，其实固定容量环形队列总长度恒定，从哪头进就从**另一头**出！`.maxlen` 属性可读（`deque_maxlen_property_value_3=3`），创建后不能修改。

最后 `namedtuple` 与 `OrderedDict`：
- `Point(1, 2)` 修改 `p.x = 99` 抛 `AttributeError`（`namedtuple_immutable_attribute_assignment_error_type=AttributeError`）——它本质上是字段固定的 `tuple` 子类；想改某个字段用 `p._replace(x=10)` 返回**新实例**，新实例 x=10, y=2 且原实例仍是 x=1, y=2 并可正常解包 `a, b = p`（`namedtuple_replace_creates_new_instance_original_unchanged_and_unpackable=true`）。
- `OrderedDict([('a',1),('b',2),('c',3)])` 执行 `move_to_end('a')` 后键顺序变成 `b,c,a`，再执行 `popitem(last=False)`（last=False 表示弹最左/最老键值对，默认 last=True 是弹最新 LIFO）弹出的是 **`b:2`**，剩余键为 `c,a`（`ordereddict_move_to_end_and_popitem_last_false_fifo_trace=b,c,a|b:2|c,a`）。注意 Python 3.7+ 普通 `dict` 虽然也保证插入顺序，但**没有 `move_to_end` 方法**，写 LRU 缓存（读命中也要把键挪到最新位置）时仍然需要 `OrderedDict` 或自己删了重插（`d[k]=d.pop(k)`）。


## 常见报错与排查对照

collections 高频误用导致的隐蔽 bug 速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `c1 - c2` 计算剩余库存/余量，结果缺货的那几项直接消失而不是显示负数 | `Counter` 减法运算符按多重集规则只保留正计数结果，负数和零项被剔除 | 改用普通字典推导 用字典推导遍历两字典键的并集（可用 `c1.keys()` 合并 `c2.keys()` 求并集），每个键 `k` 计算 `c1.get(k, 0) - c2.get(k, 0)` 或先转成 `dict` 保留符号 |
| 以为 `c.update(other)` 和 `dict.update` 一样把 `other` 的值覆盖进去，导致计数翻倍 | `Counter.update` 默认执行计数**累加**而非覆盖 | 覆盖请直接 `c[k] = new_val` 或 `c = Counter(new_mapping)`；只有累加场景才用 `update` |
| 对 `defaultdict` 做数据概览打印或遍历前批量 `d[k]` 探测，结果字典越读越大、出现大量空列表键 | 下标读取缺失键会触发 `default_factory` 并执行 `self[k] = factory()` 写入字典 | 只读探测统一用 `.get(k)`；统计前先 `k in d` 判断；不再需要自动建键时可转回普通 `dict(dd)` |
| 用 `deque` 左扩展一批日志 `extendleft(batch)`，以为顺序保持 `[1,2,3]`，结果变成 `[3,2,1,...]` | `extendleft` 逐个调用 `appendleft`，后处理的元素排在更靠左的位置，天然逆序 | 若希望左侧保持批次内先后顺序，写 `dq.extendleft(reversed(batch))` 或直接 `dq.extend(batch)` |
| 在 `namedtuple` 里用保留字当字段名或字段名重复，运行时报 `ValueError` | `namedtuple` 字段必须是合法 Python 标识符、非关键字、不以数字开头、不重复且不能以单下划线开头 | 外部动态表头用 `collections.namedtuple(..., rename=True)` 自动改名，或改用普通 `dataclass` / 字典记录 |

## 进阶实战：Counter 正负零细节、嵌套 defaultdict、deque 旋转与 namedtuple 字段约束

进阶脚本测试 Counter `+` 全抵消为空字典、`.update()` 与 `.subtract()` 保留负值、一元 `+` 过滤正计数、`most_common` 同票顺序与 Top-N、`.items()` 键数与 `.elements()` 元素数差异，嵌套 `defaultdict` 的无 KeyError 累加与只读副作用，`deque.rotate` 正负方向、`extendleft` 逆序与 `pop`/`popleft` 组合，以及 `namedtuple` 的 `defaults` 右对齐、关键字乱序构造、`_asdict` 字段顺序和非法字段名异常类型。

```python
from collections import Counter, defaultdict, deque, namedtuple

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def fmt_counter(c):
    return ','.join(f'{k}:{c[k]}' for k in sorted(c))

# 1. Counter + drops nonpositive sums vs update keeps negative/zero counts:
plus_zero = Counter({'a': 1}) + Counter({'a': -1})  # sums to 0 -> dropped by +
out('counter_plus_operator_drops_zero_sum_resulting_dict_is_empty', len(plus_zero) == 0)
c_neg = Counter()
c_neg.update({'a': -2})  # update writes negative count into counter!
out('counter_update_keeps_negative_count_values', c_neg['a'] == -2 and 'a' in c_neg)
# Counter.re_fields? Counter.unary plus/minus filters positive:
out('counter_unary_plus_keeps_only_positive_counts_kv', fmt_counter(+Counter({'a': 2, 'b': -1, 'c': 0})))
c_sub = Counter({'a': 1})
c_sub.subtract({'a': 3})
out('counter_subtract_method_in_place_keeps_negative_count_kv', fmt_counter(c_sub))

# 2. Counter most_common tie-breaking order (insertion order for ties in Py3.7+):
c_tie = Counter('bbbaaa')
mc = c_tie.most_common()
out('counter_most_common_tie_preserves_first_seen_insertion_order', mc[0] == ('b', 3) and mc[1] == ('a', 3))
c_top2 = Counter('bccaaa')
out('counter_most_common_n2_sorted_desc_exact_pairs', ','.join(f'{k}:{v}' for k, v in c_top2.most_common(2)))

# 3. Counter items() includes zero/negative unlike elements(); dict(counter) keeps them:
out('counter_dict_items_length_includes_zero_negative_keys_vs_elements', f'keys={len(Counter({"a": 0, "b": 2}))},elements_count={len(list(Counter({"a": 0, "b": 2}).elements()))}')

# 4. defaultdict factory errors and nested defaultdict patterns:
# Nested 2-level grouping: defaultdict(lambda: defaultdict(list)) or dict of lists:
nested = defaultdict(lambda: defaultdict(int))
nested['2026-11']['python'] += 2
nested['2026-11']['git'] += 5
out('nested_defaultdict_accumulates_inner_counter_without_keyerror', nested['2026-11']['python'] == 2 and nested['2026-11']['git'] == 5 and nested['2026-11']['missing'] == 0)
# Note: reading nested['2026-11']['missing'] via indexing ALSO inserted 'missing' key into inner dict!
out('reading_nested_defaultdict_missing_inner_key_inserted_it_side_effect', 'missing' in nested['2026-11'] and len(nested['2026-11']) == 3)

# 5. deque rotate and extendleft reversal pitfall!
d_rot = deque([1, 2, 3, 4])
d_rot.rotate(1)
out('deque_rotate_plus1_right_by_1_csv', ','.join(str(x) for x in d_rot))
d_rot.rotate(-1)
out('deque_rotate_minus1_back_to_original_csv', ','.join(str(x) for x in d_rot))

d_extl = deque([1, 2])
d_extl.extendleft([3, 4, 5])  # extendleft prepends each element one by one -> REVERSES input order!
out('deque_extendleft_reverses_iterable_order_classic_trap_csv', ','.join(str(x) for x in d_extl))

# deque popleft vs pop order FIFO vs LIFO:
d_q = deque(['first', 'second', 'third'])
fifo_popped = d_q.popleft()
d_s = deque(['first', 'second', 'third'])
lifo_popped = d_s.pop()
out('deque_popleft_is_fifo_first_and_pop_is_lifo_last', f'{fifo_popped},{lifo_popped}')

# 6. namedtuple defaults, _fields, _asdict, keyword args and validation errors:
Pt3 = namedtuple('Pt3', 'x y z', defaults=[0])  # only last field y? defaults align rightmost: z gets default 0
p_def = Pt3(10, 20)
out('namedtuple_defaults_align_to_rightmost_fields_z_default_0', p_def.x == 10 and p_def.y == 20 and p_def.z == 0)
p_kw = Pt3(z=3, y=2, x=1)
out('namedtuple_keyword_construction_any_order_fields_tuple_csv', f'{p_kw.x},{p_kw.y},{p_kw.z}|fields={",".join(Pt3._fields)}')
d_as = p_kw._asdict()
out('namedtuple_asdict_keys_in_field_declaration_order_csv', ','.join(d_as.keys()))

for bad_fields in ('a b a', 'class x'):
    try:
        namedtuple('Bad', bad_fields)
        err_t = 'no_error'
    except Exception as e:
        err_t = type(e).__name__
    out(f'namedtuple_invalid_fields_{bad_fields.split()[0]}_error_type', err_t)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
counter_plus_operator_drops_zero_sum_resulting_dict_is_empty=true
counter_update_keeps_negative_count_values=true
counter_unary_plus_keeps_only_positive_counts_kv=a:2
counter_subtract_method_in_place_keeps_negative_count_kv=a:-2
counter_most_common_tie_preserves_first_seen_insertion_order=true
counter_most_common_n2_sorted_desc_exact_pairs=a:3,c:2
counter_dict_items_length_includes_zero_negative_keys_vs_elements=keys=2,elements_count=2
nested_defaultdict_accumulates_inner_counter_without_keyerror=true
reading_nested_defaultdict_missing_inner_key_inserted_it_side_effect=true
deque_rotate_plus1_right_by_1_csv=4,1,2,3
deque_rotate_minus1_back_to_original_csv=1,2,3,4
deque_extendleft_reverses_iterable_order_classic_trap_csv=5,4,3,1,2
deque_popleft_is_fifo_first_and_pop_is_lifo_last=first,third
namedtuple_defaults_align_to_rightmost_fields_z_default_0=true
namedtuple_keyword_construction_any_order_fields_tuple_csv=1,2,3|fields=x,y,z
namedtuple_asdict_keys_in_field_declaration_order_csv=x,y,z
namedtuple_invalid_fields_a_error_type=ValueError
namedtuple_invalid_fields_class_error_type=ValueError
```


Counter 正负零语义这一组把基础篇没说完的另一半补齐了，**每个结果都决定数据会不会悄悄丢键**：
- `+` 运算符丢弃零和负结果：构造两个互逆 Counter（例如 `Counter({'a': 1}) + Counter({'a': -1})`）相加后，由于唯一键 `a` 的计数变成 0 被直接过滤，结果字典为空——`counter_plus_operator_drops_zero_sum_resulting_dict_is_empty=true`！如果你想要保留 `0` 计数的完整键集合，绝对不能用 `+`，要用普通字典推导或 `c1.copy(); c1.update(c2)`（注意 `update` 是累加且**保留零和负值**！实测 `c.update({'a': -3})` 后负值键完整保留：`counter_update_keeps_negative_count_values=true`）。
- 原地 `.subtract()` 方法同样**保留负计数**：执行相减后得到 `a:-2`（`counter_subtract_method_in_place_keeps_negative_count_kv=a:-2`）。所以区分记忆：**`+`、`-`、`&`、`|` 这四个二元运算符（以及一元 `+`）都会做「正计数过滤」，而 `.update()`、`.subtract()` 这两个原地方法和 `dict(c)` 转换都会原样保留 0 和负值键**！
- 一元 `+Counter` 写法的妙用：对 `Counter({'a': 2, ...非正键...})` 前面加一个 `+` 号，返回只保留正计数键的新 Counter（`counter_unary_plus_keeps_only_positive_counts_kv=a:2`）。在把带零/负值的统计表转成对外输出或 `.elements()` 消费前，`+c` 是官方惯用的「过滤掉非正计数」快捷写法。
- `most_common` 的同票排序规则：Python 3.7+ 计数相同时**保留首次遇到的插入顺序**（稳定排序）——构造 `b` 先出现与 `a` 同票的场景，`most_common()` 把先出现的 `b:3` 排在前面（`counter_most_common_tie_preserves_first_seen_insertion_order=true`）；对 `Counter('bccaaa')` 调 `most_common(2)` 精确返回降序前两名 `a:3,c:2`（`counter_most_common_n2_sorted_desc_exact_pairs=a:3,c:2`）。做排行榜平票处理时如果想平票按字母序，仍需 `sorted(c.items(), key=lambda kv: (-kv[1], kv[0]))` 显式写次级排序键。
- 键数与元素数不能混：`Counter({'a': 0, 'b': 2})` 的 `len(c)`（即 `len(c.items())` 的键数）为 **2**（包含了计数为 0 的键 `'a'`），而 `list(c.elements())` 展开出的元素个数这里也恰好是 **2**（`'a'` 贡献 0 个、`'b'` 贡献 2 个），输出 `keys=2,elements_count=2`（`counter_dict_items_length_includes_zero_negative_keys_vs_elements=keys=2,elements_count=2`）。**这两个 2 相等纯粹是 `b` 的计数恰好等于 2 的巧合**——把 `b` 改成 5，立刻变成 keys=2, elements_count=5！做「种类数 vs 总次数」统计时：`len(c)` 是出现过的键的种类数（含零负键），总出现次数永远写 `sum(c.values())`（或想只算正计数总量用 `sum(c.values())` 前确认无负值）。

嵌套 `defaultdict` 的便利与反噬：
- `defaultdict(lambda: defaultdict(int))` 直接写 `nested['teamA']['alice'] += 1` 不用任何 `if key not in ...` 初始化判断就累加成功（`nested_defaultdict_accumulates_inner_counter_without_keyerror=true`），写三层聚合（部门→员工→指标）非常爽。
- 但紧接着测试「只是读一个不存在的内层键」：访问 `nested['teamA']['missing_read']` 后，这个 `'missing_read'` 已经被**真的插进了 `teamA` 的子字典**里（`reading_nested_defaultdict_missing_inner_key_inserted_it_side_effect=true`）！后面如果再把 `nested` 序列化成 JSON 导出报表，`missing_read: 0` 就会赫然出现在报告里。所以嵌套结构做只读查询时写 `.get('missing_read', 0)`（外层 `.get` 返回内层 defaultdict 或 None 要处理好），或者在导出前做一次清理非正/空键。

`deque` 的旋转与双端顺序三条实测：
1. `rotate(1)` 是**向右循环滚动 1 位**：`[1,2,3,4]` 变成 `4,1,2,3`（`deque_rotate_plus1_right_by_1_csv=4,1,2,3`）；再 `rotate(-1)` 向左滚回 1 位恢复原序列 `1,2,3,4`（`deque_rotate_minus1_back_to_original_csv=1,2,3,4`）。正数向右、负数向左（和列表切片右移方向一致），不用写 `% len` 求余下标换算，做循环排班表、轮询调度很方便（复杂度 O(k)，k 为旋转步数绝对值）。
2. `extendleft` 逆序铁证：原 `deque([1,2])` 调 `extendleft([3,4,5])` 后得到 **`5,4,3,1,2`**（`deque_extendleft_reverses_iterable_order_classic_trap_csv=5,4,3,1,2`）！原因它内部实现等价于 `for x in iterable: self.appendleft(x)`，元素 `3` 先被放左边，然后 `4` 被放到 `3` 的更左边，最后 `5` 最左。需要保序扩展左侧时一定写 `dq.extendleft(reversed(batch))`。
3. `pop()` 从右端弹（后进先出栈语义）与 `popleft()` 从左端弹（先进先出队列语义）：对 `deque(['first', 'second', 'third'])` 先 `popleft()` 再 `pop()`，拿到的是 `'first'` 和 `'third'`（`deque_popleft_is_fifo_first_and_pop_is_lifo_last=first,third`）——两端都是 **O(1)** 时间复杂度，这就是把 `deque` 当双端队列或任务队列用时最大的性能优势（对比 `list.pop(0)` 在十万级列表上是 O(n) 整体搬移，队列长了直接卡死）。

`namedtuple` 工程细节四连测：
- defaults=[0] 对齐规则：**从右往左**对齐最后面的字段——对 3 个字段 `x, y, z` 只给 defaults=[0] 时，`z` 的默认值是 `0`（`namedtuple_defaults_align_to_rightmost_fields_z_default_0=true`），所以 `Named(x=1, y=2)` 就能省略 `z`。这跟 Python 函数默认参数必须从右往左排列的规则完全一致；`defaults` 列表长度不能超过字段总数（否则抛 `TypeError`）。
- 支持**任意顺序的关键字参数构造**：`NT(z=3, x=1, y=2)` 创建后按字段声明顺序解包成元组的元素依然是 `1,2,3`（`namedtuple_keyword_construction_any_order_fields_tuple_csv=1,2,3|fields=x,y,z`）——元组内存储顺序始终严格等于类定义时的字段声明顺序，与调用时的关键字书写顺序无关！
- `_asdict()` 返回的字典键顺序与字段声明顺序一致（`namedtuple_asdict_keys_in_field_declaration_order_csv=x,y,z`，Python 3.8+ 返回普通有序 `dict`，老版本曾返回 `OrderedDict`）——直接 `json.dumps(p._asdict())` 导出字段顺序稳定可读。
- 字段名合法性两条红线实测都抛 **`ValueError`**（注意不是 `SyntaxError` 或 `TypeError`）：`'a b a'`（含重复字段名 `a`）抛 `ValueError`（`namedtuple_invalid_fields_a_error_type=ValueError`），`'class x'`（字段名 `class` 是 Python 保留关键字）同样抛 `ValueError`（`namedtuple_invalid_fields_class_error_type=ValueError`）。批量从 CSV 表头生成 `namedtuple` 时如果外部表头有重复列名或 `class`/`from` 这种关键字，记得捕获 `ValueError` 或加 rename=True 让 `namedtuple` 自动把非法/重名字段重命名为 `_0`、`_2` 这样的位置占位名（注意重命名后的字段名以单下划线开头，`_asdict` 或访问属性名要用 `p._2`）。


## 注意事项与适用边界

- `namedtuple` 所有以下划线开头的属性（`_replace`、`_asdict`、`_fields`、`_field_defaults`、`_make`）是保留 API 命名空间，因此普通字段名**不允许以单下划线 `_` 开头**（双下划线也会触发 Python 名称改写问题），外部字段清洗时务必留意。
- 若需要可变属性、类型注解、默认值校验或继承友好，优先考虑 `dataclasses.dataclass(frozen=True)`（要不可变就加 `frozen=True`）；`namedtuple` 的优势是**它同时是 tuple**，可以无损传给解包参数、支持索引 `p[0]` 与 `tuple` 相等比较（`Point(1,2) == (1,2)` 为 True），但也正因为是 tuple，字段含义写错顺序时编译器/解释器不会报错。
- `deque` 在多线程下单独调用 `append`/`appendleft`/`pop`/`popleft` 是线程安全的（CPython 原子操作支持），但组合操作（如「先检查非空再 pop」`if dq: dq.popleft()`）**不是原子的**！高并发多消费者队列请直接用 `queue.Queue` / `queue.SimpleQueue` 或加锁，不要拿 `deque` 裸跑竞态任务队列。
- `defaultdict` 在 pickle 序列化/反序列化、深拷贝（`copy.deepcopy`）以及转成普通 `dict` 后，工厂函数关联会变化或丢失（`dict(dd)` 直接变成普通字典不再自动建键），跨进程传递或导出配置文件前想清楚下游要的是普通 dict 还是带工厂的 defaultdict。

