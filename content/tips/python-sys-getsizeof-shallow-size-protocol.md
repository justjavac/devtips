---
title: getsizeof 浅尺寸与 __sizeof__ 协议：大属性为何不涨尺寸
slug: python-sys-getsizeof-shallow-size-protocol
summary: sys.getsizeof 只量对象自身浅尺寸与容量，递归总占用需按 id 去重遍历。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-20'
publishedAt: '2026-08-20'
tags:
- python
- sys
- memory
- sizeof
---

sys.getsizeof 返回的是 CPython 对象自身在当前解释器构建下的浅字节数，理解它与自定义 __sizeof__ 协议的差异、容器容量预分配和实例属性字典分离机制，才能避免把局部读数误当成进程总内存。

在 64 位 Python 3.13.10（Windows）实机上，None 是 16 字节、整数 0 是 28 字节、空元组 40、空列表 56、空字典 64、空字符串 41、空字节串 33、空集合 216，全部返回严格的 int。这些绝对值与对象头布局、指针宽度直接绑定：换成 32 位构建指针槽从 8 字节变 4 字节，跨 Python 大版本对象头也可能优化变动。因此它比进程工作集（RSS）窄得多，也不等于深拷贝整张对象图所需的总字节数，工程上更有迁移价值的是浅口径、容量阶梯和归属边界这三条结构规律。

最容易踩空的是容器的「浅」字：把 200,000 字节的字节串塞进三元素列表，列表自身的 getsizeof 仍是 80，和装三个 None 完全一样；把装着 5000 个整数的内层列表放进单元素列表，外层仍是 64，与装一个 None 相等。普通实例把大列表挂到属性上，实例本身仍报 48 字节，因为属性存放在独立的实例字典里。而列表按追加方式增长时会预分配槽位，append 第 1、5、9 个元素时尺寸依次跳到 88、120、184，长度都是 3 的列表也可能因为构造历史不同而报出不同字节数。

自定义尺寸协议同样有规律：类里写 __sizeof__ 返回 100，裸调用就是 100，但 sys.getsizeof 会返回 132（多 32）或 116（多 16），基类 object 实例则裸调与 getsizeof 都是 16、差值为 0，说明 sys.getsizeof 会在 __sizeof__ 基础上再补特定内部头开销。可选第二参数 default 对常规对象会被直接忽略，因为基类已实现 __sizeof__。本篇只讨论对象尺寸口径，不展开引用计数回收与 GC 分代阈值（后者已有回收专题）；下文所有精确整数均在指定版本实测，跨环境建议优先断言大小关系与差值。

## 操作与核心参数

核心代码先在 6 行内跑通一个带 id 去重的深尺寸函数 deep_size，再用两组同长度列表、嵌套列表、实例属性与自定义 __sizeof__ 类做对照。前两条断言锁死「装 200KB 负载的三元素列表仍是 80、装 5000 元素内层列表的外层仍是 64」；随后循环 append 12 次记录尺寸跳点，并验证自引用列表在 deep_size 里因为 id 去重而直接终止且只算一次外层。

运行结果依次打印六行固定文本：SHALLOW_3EQ=True、APPEND_STEPS 精确为 [(1, 88), (5, 120), (9, 184)]、INSTANCE_STAY=True（实例赋入 5000 元素列表前后自身仍为 48）、SIZEOF_DELTA=32（裸 __sizeof__ 返回 100、getsizeof 为 132）、DEFAULT_IGNORED=True（传第二参 999999 不改变读数）、CYCLE_GUARD=True。代码没有读取进程 RSS，也没有写任何外部文件，可在任意空目录重复执行得到完全相同的输出。

```python
import sys
def deep_size(obj, seen=None):
    if seen is None:
        seen = set()
    oid = id(obj)
    if oid in seen:
        return 0
    seen.add(oid)
    total = sys.getsizeof(obj)
    if isinstance(obj, dict):
        for k, v in obj.items():
            total += deep_size(k, seen) + deep_size(v, seen)
    elif isinstance(obj, (list, tuple, set, frozenset)):
        for item in obj:
            total += deep_size(item, seen)
    return total
big = b'Z' * 200000
a, b = [None] * 3, [big] * 3
inner = list(range(5000))
assert sys.getsizeof(a) == sys.getsizeof(b) == 80
assert sys.getsizeof([inner]) == sys.getsizeof([None]) == 64
steps, lst, prev = [], [], sys.getsizeof([])
for i in range(12):
    lst.append(i)
    cur = sys.getsizeof(lst)
    if cur != prev:
        steps.append((len(lst), cur))
        prev = cur
class Box:
    pass
p = Box()
s0 = sys.getsizeof(p)
p.payload = inner
assert s0 == sys.getsizeof(p) == 48
assert sys.getsizeof(p.__dict__) > sys.getsizeof({})
class Custom:
    def __sizeof__(self):
        return 100
c = Custom()
cyc = []
cyc.append(cyc)
assert deep_size(cyc) == sys.getsizeof(cyc)
print('SHALLOW_3EQ=' + str(sys.getsizeof(a) == sys.getsizeof(b)))
print('APPEND_STEPS=' + repr(steps))
print('INSTANCE_STAY=' + str(s0 == sys.getsizeof(p)))
print('SIZEOF_DELTA=' + str(sys.getsizeof(c) - c.__sizeof__()))
print('DEFAULT_IGNORED=' + str(sys.getsizeof(c, 999999) == sys.getsizeof(c)))
print('CYCLE_GUARD=' + str(deep_size(cyc) == sys.getsizeof(cyc)))
```

| 本机实测边界与注意点 | 作用与默认行为 | 本机实测边界与注意点 |
|---|---|---|
| `sys.getsizeof(obj)` | 返回对象自身浅字节数的整数估计，内部会调用对象的 __sizeof__ 并补头开销 | 返回 type 严格的 int；只计自身结构，不递归累加元素或属性值指向的对象 |
| `sys.getsizeof(obj, default)` | 第二参 default 设计为对象缺少 __sizeof__ 实现时的兜底返回值 | 常规对象继承 object.__sizeof__，实测传 999999 也被忽略，返回原读数 |
| `obj.__sizeof__()` 类型裸尺寸方法 | 类型定义的底层尺寸方法，报告该对象自身逻辑占用的字节估计 | 不要直接把它当 getsizeof 终值；自定义返回 100 时 getsizeof 会再加内部头 |
| `object.__sizeof__` 基类默认尺寸实现 | 基类自带默认实现，保证普通 Python 对象都有 __sizeof__ 可查 | object() 裸调与 getsizeof 都是 16；这也是 default 参数极少生效的原因 |
| `list` 列表底层指针槽容量与预分配机制 | 列表头之外按已分配指针槽位计费，每个槽位保存一个对象引用地址 | append 预分配使 1、5、9 次插入跳变；3 元素重复构造为 80，扩展构造可为 88 |
| `dict` 字典哈希表桶结构与扩容阶梯规律 | 尺寸反映哈希表与键值槽结构本身的分配，而不是键值字节简单相加 | 空表 64 起跳，第 1、6、11、22 个键插入触发阶梯跳变；值换大对象外层不变 |
| `实例.__dict__ 与 __slots__` | 普通实例属性放在独立字典，__slots__ 实例则在固定槽位布局里存引用 | 实例自身 getsizeof 不随 __dict__ 或槽里负载变大；实例字典初始尺寸也不等于空字面量字典 |
| `id()` 深尺寸递归遍历的对象身份去重 | 自建递归累计容器、字典键值和实例字典尺寸时，用 seen 集合记录对象身份 | 既防止自引用环无限递归，又保证同一共享对象只计一次真实物理体积 |

## 任务队列内存预算排查与容量归因实战

假设你维护一个进程内任务队列：监控显示 Python 进程工作集（RSS）持续上涨，同事在排查脚本里写了 `sum(sys.getsizeof(t) for t in queue)`，算出队列只占了几十 KB，于是怀疑监控误报。这个结论错在口径：队列里每个任务 `t` 可能是一个带大字节串属性的普通实例，`getsizeof(t)` 只返回实例头部那几十字节，既不包含 `t.__dict__`，更不包含属性指向的负载对象。正确的第一步是把三层数字分开记录：任务实例自身 `sys.getsizeof(t)`、实例字典 `sys.getsizeof(t.__dict__)`、以及属性值对象本身的 `sys.getsizeof(t.payload)`。本机实测普通实例挂大列表后自身仍是 48，而实例字典超过空表，负载自身则是几十万字节，三列并排立刻能定位内存究竟挂在哪一层。

第二步是评估容量开销而不是只看 `len(queue)`。如果队列底层用 Python 列表循环 append 积压任务，空表从 56 字节起步，追加到第 1、5、9 个元素时跳到 88、120、184；即便消费后 `len` 降下来，已分配的指针槽也不会随删除自动缩回（实测十元素列表删掉一半后仍保持 136）。字典同理，逐个插入键时尺寸在第 1、6、11、22 项阶梯跳变，删空字典和新建空字典的占用也可能不同。给容量估算写告警阈值时，应按槽位区间做分桶统计（例如按 getsizeof 直方图观察多少对象处于 88、120、184 档），而不是假设占用与 len 呈精确线性比例，否则扩容临界点会出现误判。

第三步才是计算逻辑对象图的深尺寸：写遍历函数同时处理字典键与值、常见序列容器以及实例的 `__dict__`，并用 `id(obj)` 集合做已访问去重。去重有两个不可替代的作用：遇到 `a.append(a)` 这类自引用结构时不会无限递归爆栈；多个任务共享同一个 200KB 大 bytes（例如引用同一份模板配置）时只把它算一份，得到接近物理内存的估计，而如果你要估算「深拷贝一份独立副本需要多少字节」，反而不能把共享负载去重成一份——两种业务问题的遍历策略恰好相反。最后把估算结果与进程级 RSS 趋势对照看方向与数量级即可：解释器分配器还有 arena/池化碎片、GC 头和未释放空闲列表，不要用单对象深尺寸去硬等进程 RSS 的精确字节数。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import gc
import sys

def check_base_sizes_exact():
    vals = {
        'None': sys.getsizeof(None),
        'int0': sys.getsizeof(0),
        'tuple0': sys.getsizeof(()),
        'list0': sys.getsizeof([]),
        'dict0': sys.getsizeof({}),
        'str0': sys.getsizeof(''),
        'bytes0': sys.getsizeof(b''),
        'set0': sys.getsizeof(set()),
    }
    expected = {'None': 16, 'int0': 28, 'tuple0': 40, 'list0': 56, 'dict0': 64, 'str0': 41, 'bytes0': 33, 'set0': 216}
    return vals == expected and all(type(v) is int for v in vals.values()) and sys.getsizeof(1) == 28

def check_shallow_three_refs():
    big = b'Z' * 200000
    la = [None] * 3
    lb = [big] * 3
    return sys.getsizeof(la) == 80 and sys.getsizeof(lb) == 80 and sys.getsizeof(la) == sys.getsizeof(lb) and sys.getsizeof(big) > 200000

def check_nested_inner_excluded():
    inner = list(range(5000))
    o1 = [inner]
    o2 = [None]
    return sys.getsizeof(o1) == 64 and sys.getsizeof(o2) == 64 and sys.getsizeof(inner) > sys.getsizeof(o1)

def check_instance_dict_split():
    class Plain:
        pass
    p = Plain()
    sp0 = sys.getsizeof(p)
    d0 = sys.getsizeof(p.__dict__)
    p.x = [0] * 1000
    p.y = 'k' * 5000
    sp1 = sys.getsizeof(p)
    d1 = sys.getsizeof(p.__dict__)
    return sp0 == 48 and sp1 == 48 and d0 == 296 and d1 == 296 and d0 > sys.getsizeof({}) and len(p.__dict__) == 2

def check_append_growth_steps():
    lst = []
    steps = []
    prev = sys.getsizeof(lst)
    start = prev
    for i in range(12):
        lst.append(i)
        cur = sys.getsizeof(lst)
        if cur != prev:
            steps.append((len(lst), cur))
            prev = cur
    return start == 56 and steps == [(1, 88), (5, 120), (9, 184)] and (88 - 56) // 8 == 4 and (120 - 56) // 8 == 8 and (184 - 56) // 8 == 16

def check_dict_resize_counts():
    d = {}
    prev = sys.getsizeof(d)
    ds = []
    for i in range(40):
        d[i] = i
        cur = sys.getsizeof(d)
        if cur != prev:
            ds.append(i + 1)
            prev = cur
    return prev > 64 and ds[:4] == [1, 6, 11, 22]

class Ret100:
    def __sizeof__(self):
        return 100

class Ret100Slots:
    __slots__ = ()
    def __sizeof__(self):
        return 100

def check_custom_sizeof_header_gap():
    r1 = Ret100()
    r2 = Ret100Slots()
    return (
        r1.__sizeof__() == 100
        and sys.getsizeof(r1) == 132
        and sys.getsizeof(r1) - r1.__sizeof__() == 32
        and r2.__sizeof__() == 100
        and sys.getsizeof(r2) == 116
        and sys.getsizeof(r2) - r2.__sizeof__() == 16
        and gc.is_tracked(r1) is True
        and gc.is_tracked(r2) is True
    )

def check_default_arg_ignored():
    r1 = Ret100()
    first = sys.getsizeof.__doc__.splitlines()[0] == 'getsizeof(object [, default]) -> int'
    return first and sys.getsizeof(r1, 999999) == sys.getsizeof(r1) == 132 and sys.getsizeof(0, 999999) == 28

def check_capacity_not_length():
    lit = [None, None, None]
    app = []
    for v in (None, None, None):
        app.append(v)
    a = [None] * 3
    return lit == app == a and len(lit) == len(app) == 3 and sys.getsizeof(a) == 80 and sys.getsizeof(lit) == 88 and sys.getsizeof(app) == 88 and sys.getsizeof(app[:]) == 80

def check_object_base_protocol():
    o = object()
    raw = o.__sizeof__()
    ext = sys.getsizeof(o)
    da = sys.getsizeof({'k': b'Q' * 200000})
    db = sys.getsizeof({'k': None})
    return raw == 16 and ext == 16 and ext - raw == 0 and type(ext) is int and callable(sys.getsizeof) and da == db and da == 184

CHECKS = [
    ('base_sizes_exact', check_base_sizes_exact),
    ('shallow_three_refs', check_shallow_three_refs),
    ('nested_inner_excluded', check_nested_inner_excluded),
    ('instance_dict_split', check_instance_dict_split),
    ('append_growth_steps', check_append_growth_steps),
    ('dict_resize_counts', check_dict_resize_counts),
    ('custom_sizeof_header_gap', check_custom_sizeof_header_gap),
    ('default_arg_ignored', check_default_arg_ignored),
    ('capacity_not_length', check_capacity_not_length),
    ('object_base_protocol', check_object_base_protocol),
]

results = []
for key, fn in CHECKS:
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))

if len(results) != 10 or not all(v is True for _, v in results):
    for k, v in results:
        if v is not True:
            print('FAILED ' + k)
    sys.exit(1)

for k, _ in results:
    print(k + '=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
base_sizes_exact=true
shallow_three_refs=true
nested_inner_excluded=true
instance_dict_split=true
append_growth_steps=true
dict_resize_counts=true
custom_sizeof_header_gap=true
default_arg_ignored=true
capacity_not_length=true
object_base_protocol=true
```

![getsizeof 浅尺寸与 __sizeof__ 协议：大属性为何不涨尺寸 终端实测输出截图](/images/python-sys-getsizeof-shallow-size-protocol-output.png)

basic 脚本共十项检查，全部通过后输出十行固定的布尔键值。先看基础读数口径：`base_sizes_exact=true` 锁住了本机 64 位 Python 3.13.10 的八个精确值——None 16、int0 28、空元组 40、空列表 56、空字典 64、空串 41、空 bytes 33、空 set 216，并验证每个值 `type(v) is int`（不是 bool 冒充 int），同时确认小整数 1 和 0 同为 28，说明小整数缓存影响的是「是否复用同一个对象身份」，不影响单个整数对象自身的浅尺寸。`object_base_protocol=true` 进一步测出 `object()` 裸 `__sizeof__()` 为 16、`sys.getsizeof` 也是 16、差值恰为 0；同项还用两个键同为 `k` 的字典对照值是 200KB bytes 与 None 的情况，两者 `getsizeof` 都是 184，再次证明哈希容器只对自身的表结构计费，不随某个槽里的值对象变大而变。

接下来三项是「浅尺寸」最直观的铁证。`shallow_three_refs=true` 对比 `[None] * 3` 与 `[big] * 3`（big 是 200,000 字节的 bytes）：前者 80，后者也是 80，而 big 自身 `getsizeof` 大于 200,000（本机实测 200033）。外层列表只多算了 3 个 8 字节引用槽（56 + 24 = 80），不管槽里指向的是全局单例 None 还是大块字节负载，外层读数纹丝不动。`nested_inner_excluded=true` 换成容器套容器：`inner` 是 5000 个整数的列表，`[inner]` 和 `[None]` 都是 64（56 + 8），同时满足 `getsizeof(inner) > getsizeof(o1)`——内层列表自己很大，但外层只存了它的地址。这也解释了为什么把嵌套 JSON 或配置树塞进一个字段后量外层对象，数字几乎不动；想量内层必须显式遍历进去。

第三组揭示「长度不等于占用」的容量机制。`append_growth_steps=true` 从空列表 append 12 次，尺寸变化点精确为 [(1, 88), (5, 120), (9, 184)]：88 - 56 = 32 即 4 个指针槽，120 - 56 = 64 即 8 槽，184 - 56 = 128 即 16 槽，这就是脚本同时断言 `(size - 56) // 8` 为 4、8、16 的依据；在第 2–4 个元素追加期间尺寸一直停在 88，直到第 5 个才跳到 120。`capacity_not_length=true` 则给了一个比预想更细的发现：同样内容都是三个 None 且 `==` 相等，乘号重复 `[None] * 3` 是精确分配 3 槽的 80，而三元素字面量 `[None, None, None]` 和循环 append 三次都得到容量 4 的 88，对后者再做一次切片 `app[:]` 又精确收缩重分配回 80。`dict_resize_counts=true` 记录空字典逐个插入 40 个键的尺寸跳点，前四次键数精确为 [1, 6, 11, 22]，第 1 个键就触发首次扩容而非等到装满空表，再次印证哈希容器是桶表阶梯扩容而非按键数线性累加。

最后三项处理实例归属、`__sizeof__` 协议与 default 参数。`instance_dict_split=true` 中普通 `Plain` 实例 `sp0` 和赋入 1000 元素列表及 5000 字符字符串后的 `sp1` 都是 48；有意思的是它背后的实例字典：初始长度还是 0 时 `getsizeof(p.__dict__)` 实测已是 296（实例字典采用键共享等内部表布局，初始读数不等于普通空字面量 dict 的 64），赋完两个属性长度变 2 后尺寸仍是 296，并且严格大于 64——所以脚本断言的是 296 不变且大于空表，而不是想当然地断言「赋属性后字典一定变大」。`custom_sizeof_header_gap=true` 对照两类自定义 `__sizeof__` 返回 100：普通类 `Ret100` 经 getsizeof 得 132（多 32），带空 `__slots__` 的 `Ret100Slots` 得 116（多 16），二者 `gc.is_tracked` 均为 True，说明额外开销随对象内部头布局不同而不同，不能写死成统一加某一个常数。`default_arg_ignored=true` 同时核对 `sys.getsizeof.__doc__` 首行精确为 `getsizeof(object [, default]) -> int`，并验证普通对象与整数传第二参 999999 都原样忽略。

## 常见报错与排查对照

下表汇总在真实项目里使用 getsizeof 与 __sizeof__ 时最容易误判的八类现象、背后的口径原因和可直接落地的修正办法。排查时先确认你量的是对象自身、实例字典还是整张引用图，再核对运行环境的位数与解释器版本。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| getsizeof 求和后远小于进程 RSS | 浅尺寸不含子对象、实例字典与分配器碎片，也未统计解释器其他模块占用 | 把 getsizeof 定位为单对象口径；进程总占用看 RSS 与 tracemalloc，深尺寸用 id 去重另算 |
| 普通实例挂大属性后尺寸仍是 48 | 普通实例属性存放在独立的 __dict__，实例自身只含固定头结构 | 分别打印实例、p.__dict__ 与属性值三处 getsizeof，必要时合并做分层估算 |
| 元素长度相同的两个列表字节数不一样 | append 预分配容量大于 len，乘号重复和切片拷贝按精确长度分配 | 容量敏感场景用切片拷贝或列表推导后量尺寸，并按容量档而非 len 写断言 |
| 实例 __dict__ 不等于空字典 64 | 实例字典内部键表有预分配或键共享布局，初始空字典读数本机实测为 296 | 不要拿字面量空字典尺寸硬套实例字典；比较前后同一字典自身的变化与总浅加和 |
| 自定义 __sizeof__ 与 getsizeof 不等 | sys.getsizeof 在 __sizeof__ 结果上再加对象内部头开销，实测差 32 或 16 | __sizeof__ 只报自身逻辑字节估计，对外统一经 sys.getsizeof 读取，测试断言差值关系 |
| 传 default 参数后返回值没变 | 基类 object 已实现 __sizeof__，常规对象走不到 default 兜底分支 | 不要拿 default 当自定义默认尺寸参数；它只服务于极少数缺少 __sizeof__ 的特殊对象 |
| 递归深尺寸计算爆栈或结果数值虚高 | 自引用环导致无限递归，多槽引用同一共享对象导致重复累加负载体积 | 递归入口维护 seen 集合存 id(obj)，已见身份直接返回 0，并区分深拷贝与物理占用目标 |
| 换 32 位或别的 Python 版断言红 | 指针宽度与对象头布局随架构和版本变化，绝对字节数不是跨平台常量 | 跨环境测试只断言相等性、单调关系和增量差值；精确整数只在固定构建环境锁死 |

## 对象图深尺寸、slots 布局与字符串编码宽度

进阶脚本把视角从「单个对象报多少字节」推进到「怎样正确估算一整张对象图」以及「为什么同样逻辑结构的对象浅尺寸不同」。前半部分围绕带 id() 去重的 deep_size 展开三组实验：相等内容但身份独立的两个 bytes 与共享同一 bytes 的差异、三处引用共享 200KB 负载与三份独立负载的差异、列表与字典自引用环的终止边界，同时检验 `__slots__` 实例与普通实例在 `__dict__` 归属上的差异。

后半部分专门拆解容易被表象掩盖的分配细节：为什么 `p1` 装 10 万元素列表、`p2` 装 None 时「实例加实例字典」的浅加和仍完全相等；为什么列表 `del` 掉一半元素后 `getsizeof` 不变而切片能精确收缩；元组与列表头部固定开销差 16 字节如何体现；以及 bytes 按元素线性增长与 PEP 393 字符串按 1、2、4 字节内部宽度增长之间的精确增量差。所有关系都用相对差值与恒等式断言，避免把偶然常量当成跨场景定律。

```python
import sys

def deep_size(obj, seen=None):
    if seen is None:
        seen = set()
    oid = id(obj)
    if oid in seen:
        return 0
    seen.add(oid)
    total = sys.getsizeof(obj)
    if isinstance(obj, dict):
        for k, v in obj.items():
            total += deep_size(k, seen) + deep_size(v, seen)
    elif isinstance(obj, (list, tuple, set, frozenset)):
        for item in obj:
            total += deep_size(item, seen)
    if not isinstance(obj, type) and hasattr(obj, '__dict__'):
        total += deep_size(vars(obj), seen)
    return total

def check_deep_size_id_dedup():
    leaf = bytes(bytearray(5000))
    other = bytes(bytearray(5000))
    root = [leaf, leaf]
    root2 = [leaf, other]
    shared_sum = deep_size(root)
    twice_sum = deep_size(root2)
    return (
        id(leaf) == id(root[0])
        and id(leaf) != id(other)
        and leaf == other
        and sys.getsizeof(root) == sys.getsizeof(root2)
        and shared_sum == sys.getsizeof(root) + sys.getsizeof(leaf)
        and twice_sum == sys.getsizeof(root2) + 2 * sys.getsizeof(leaf)
        and twice_sum - shared_sum == sys.getsizeof(leaf)
    )

def check_deep_size_shared_once():
    big = b'Z' * 200000
    shared = [big, big, big]
    distinct = [bytes(bytearray(200000)) for _ in range(3)]
    if len({id(x) for x in distinct}) != 3 or len({sys.getsizeof(x) for x in distinct}) != 1:
        return False
    ds = deep_size(shared)
    dd = deep_size(distinct)
    cap_gap = sys.getsizeof(distinct) - sys.getsizeof(shared)
    return ds == sys.getsizeof(shared) + sys.getsizeof(big) and dd == sys.getsizeof(distinct) + 3 * sys.getsizeof(distinct[0]) and dd - ds == 2 * sys.getsizeof(big) + cap_gap and sys.getsizeof(distinct[0]) == sys.getsizeof(big)

def check_deep_size_cycle_guard():
    cyc = []
    cyc.append(cyc)
    d = {'self': None}
    d['self'] = d
    return deep_size(cyc) == sys.getsizeof(cyc) and deep_size(d) == sys.getsizeof(d) + sys.getsizeof('self') and deep_size([cyc, cyc]) == sys.getsizeof([cyc, cyc]) + sys.getsizeof(cyc)

def check_slots_layout_fixed():
    class Slotted:
        __slots__ = ('a', 'b')
    s = Slotted()
    sz0 = sys.getsizeof(s)
    s.a = [0] * 5000
    s.b = b'B' * 50000
    sz1 = sys.getsizeof(s)
    return sz0 == 48 and sz1 == sz0 and not hasattr(s, '__dict__') and sys.getsizeof(s.a) > 40000

def check_delete_keeps_capacity():
    c = [None] * 10
    s10 = sys.getsizeof(c)
    del c[5:]
    after_del = sys.getsizeof(c)
    c2 = list(range(10))
    s_c2 = sys.getsizeof(c2)
    return s10 == 136 and len(c) == 5 and after_del == s10 and s_c2 == s10 and sys.getsizeof(c[:]) == sys.getsizeof([None] * 5)

def check_bytes_size_linear_delta():
    b0 = sys.getsizeof(b'')
    b1 = sys.getsizeof(b'Z')
    b100 = sys.getsizeof(b'Z' * 100)
    b1100 = sys.getsizeof(b'Z' * 1100)
    return b0 == 33 and b1 == 34 and b100 - b0 == 100 and b1100 - b100 == 1000

def check_str_pep393_widths():
    a100 = sys.getsizeof('a' * 100)
    a200 = sys.getsizeof('a' * 200)
    c100 = sys.getsizeof(chr(0x4e2d) * 100)
    c200 = sys.getsizeof(chr(0x4e2d) * 200)
    e100 = sys.getsizeof(chr(0x1f600) * 100)
    e200 = sys.getsizeof(chr(0x1f600) * 200)
    return a200 - a100 == 100 and c200 - c100 == 200 and e200 - e100 == 400 and a100 < c100 < e100

def check_tuple_exact_allocation():
    t0 = sys.getsizeof(())
    t3 = sys.getsizeof((1, 2, 3))
    t10 = sys.getsizeof((0,) * 10)
    l10 = sys.getsizeof([0] * 10)
    return t0 == 40 and t3 == 64 and t10 == 120 and l10 == 136 and t3 - t0 == 24 and l10 - t10 == 16

def check_instance_shallow_sum_partial():
    class Box:
        pass
    big = [0] * 100000
    p1 = Box()
    p2 = Box()
    p1.payload = big
    p2.payload = None
    sum1 = sys.getsizeof(p1) + sys.getsizeof(p1.__dict__)
    sum2 = sys.getsizeof(p2) + sys.getsizeof(p2.__dict__)
    return sum1 == sum2 and p1.__dict__ is not p2.__dict__ and sys.getsizeof(p1.__dict__) > sys.getsizeof({}) and sum1 > sys.getsizeof(p1) and sys.getsizeof(big) > 800000

def check_equal_lists_diff_capacity():
    a = [None] * 3
    b = []
    b.append(None)
    b.append(None)
    b.append(None)
    c = b[:]
    return (
        a == b and a is not b
        and sys.getsizeof(a) == 80 and sys.getsizeof(b) == 88 and sys.getsizeof(c) == 80
        and deep_size(a) == sys.getsizeof(a) + sys.getsizeof(None)
        and deep_size(b) - deep_size(a) == sys.getsizeof(b) - sys.getsizeof(a) == 8
    )

CHECKS = [
    ('deep_size_id_dedup', check_deep_size_id_dedup),
    ('deep_size_shared_once', check_deep_size_shared_once),
    ('deep_size_cycle_guard', check_deep_size_cycle_guard),
    ('slots_layout_fixed', check_slots_layout_fixed),
    ('delete_keeps_capacity', check_delete_keeps_capacity),
    ('bytes_size_linear_delta', check_bytes_size_linear_delta),
    ('str_pep393_widths', check_str_pep393_widths),
    ('tuple_exact_allocation', check_tuple_exact_allocation),
    ('instance_shallow_sum_partial', check_instance_shallow_sum_partial),
    ('equal_lists_diff_capacity', check_equal_lists_diff_capacity),
]

results = []
for key, fn in CHECKS:
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))

if len(results) != 10 or not all(v is True for _, v in results):
    for k, v in results:
        if v is not True:
            print('FAILED ' + k)
    sys.exit(1)

for k, _ in results:
    print(k + '=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
deep_size_id_dedup=true
deep_size_shared_once=true
deep_size_cycle_guard=true
slots_layout_fixed=true
delete_keeps_capacity=true
bytes_size_linear_delta=true
str_pep393_widths=true
tuple_exact_allocation=true
instance_shallow_sum_partial=true
equal_lists_diff_capacity=true
```

前三项专门验证深尺寸里 `id()` 去重的双重语义。`deep_size_id_dedup=true` 准备了一个 5000 字节负载 `leaf` 和内容相等但内存身份不同的 `other`（用 `id` 确认不同、`==` 确认相等）：在 `[leaf, leaf]` 中负载只计一次，在 `[leaf, other]` 中计两次，而外层两元素列表自身尺寸相同，所以两次深尺寸之差精确等于 `sys.getsizeof(leaf)`。`deep_size_shared_once=true` 把放大倍数拉到 200KB：三槽引用同一个 big 时深尺寸恰为「外层列表自身尺寸 + big 自身尺寸」；另外三个由 `bytes(bytearray(200000))` 在运行期新造的独立 bytes 身份两两不同，深尺寸比前者多出「两份负载自身尺寸 + 两个列表容量差」，实测列表推导生成的列表容量比三元素精确重复构造多 8 字节，公式严格闭合。`deep_size_cycle_guard=true` 构造 `cyc.append(cyc)` 与 `d["self"] = d`：自引用列表深尺寸恰等于它自身的浅尺寸（内部指向自己的那一项被去重为 0），自引用字典深尺寸等于字典浅尺寸加键字符串的浅尺寸。这里要注意深尺寸回答的是「这张引用图在内存里占了多少对象字节」，不是「逻辑树展开后有多少节点」；同理，列表里重复放小整数时因为小整数对象被共享，去重也会把它们只算一次，这与物理内存里只存在一份小整数对象是一致的。

`slots_layout_fixed=true` 与 `instance_shallow_sum_partial=true` 从两个方向证明「属性值负载永远不在外层浅读数里」。带 `__slots__ = ("a", "b")` 的实例没有 `__dict__`（`not hasattr(s, "__dict__")` 为真），初始自身尺寸实测 48，给 `s.a` 赋一个 5000 元素整数列表（该列表自身 getsizeof 超过 40000 字节）、给 `s.b` 赋 50000 字节 bytes 后，实例自身尺寸仍是 48——因为槽位里存的仍然只是对象地址，槽地址占的内存已在创建实例时定型。另一项用两个普通 `Box` 实例，`p1.payload` 指向 100,000 元素的列表，`p2.payload` 指向 None：两者「实例 getsizeof + 实例字典 getsizeof」的浅加和完全相等且大于实例自身尺寸，但 `p1.payload` 自身读数大于 800,000 字节，同时两个实例的 `__dict__` 也不是同一个字典对象。这直接击碎了一个常见折中方案的幻觉：很多人以为不加递归、只把 `getsizeof(obj) + getsizeof(obj.__dict__)` 加起来就算「准深尺寸」，实测它对属性值的大小依然一无所知，而且对实例字典与字面量字典的内部表尺寸差异也很敏感。

接下来三项把容量预分配与不可变序列精确分配对照讲透。`delete_keeps_capacity=true` 先造 `[None] * 10`（136 字节 = 56 头 + 10 槽），再执行 `del c[5:]`：元素个数从 10 掉到 5，`getsizeof(c)` 却仍是 136；同一脚本里 `list(range(10))` 也是 136，而对删剩的列表取切片 `c[:]` 会得到精确 5 槽的 80（与 `[None] * 5` 相同）。这说明删除元素通常只移动或清除数组里的引用计数并减少逻辑长度，底层指针数组不一定缩容，只有新建精确长度的容器才会重算容量。`equal_lists_diff_capacity=true` 再把这个结论推到深尺寸上：乘号重复得到的 `a`（80）与 append 三次得到的 `b`（88）用 `==` 判断完全相等、长度都是 3、但 `a is not b`，两者切片后的 `c = b[:]` 又回到 80；因为元素都是同一个单例 None，`deep_size(b) - deep_size(a)` 精确等于浅尺寸差 8，不多不少。`tuple_exact_allocation=true` 则展示不可变元组不玩追加扩容：`()` 40、`(1, 2, 3)` 64、`(0,) * 10` 120，增量恰为 24（3 乘 8）；同样 10 个元素的列表 `[0] * 10` 是 136，比同长度元组恰好多 16 字节头部结构差。

最后两项量化不可变缓冲的字节增长规律。`bytes_size_linear_delta=true` 测得 `b""` 是 33、`b"Z"` 是 34（多出的 1 字节正是首字符），`b"Z" * 100` 比空 bytes 恰好多 100，`b"Z" * 1100` 比 `b"Z" * 100` 恰好多 1000——空 bytes 的 33 里已含结尾 NUL 占位字节，所以长度增量与元素个数呈严格 1 比 1 线性，不受引用指针概念干扰。`str_pep393_widths=true` 验证 PEP 393 灵活字符串表示：100 个 ASCII 字符与 200 个 ASCII 字符差 100 字节（每字符 1 字节内部宽度），100 个 BMP 汉字（U+4E2D）与 200 个之间差 200 字节（每字符 2 字节宽度），100 个非 BMP 表情码点（U+1F600）与 200 个之间差 400 字节（每字符 4 字节宽度），且同长度下满足 `ascii < cjk < emoji`。这有两个直接推论：一是内部字符串尺寸由「整串最大码点落在哪个区间」决定，纯 ASCII 串里混入一个非 BMP 字符会把内部表示宽度整体拉宽；二是 PEP 393 内部宽度不等于 UTF-8 编码后的字节数（UTF-8 是变长外部编码，一个汉字 UTF-8 是 3 字节而内部可能按 2 字节槽存），估算传输体积用 `len(s.encode("utf-8"))`，估算解释器内存占用用 `sys.getsizeof`，两者不要混用。

## 注意事项与适用边界

- `sys.getsizeof` 返回当前解释器构建下的单对象浅尺寸，不是进程 RSS 或深拷贝总字节数；32 位与不同 Python 版本绝对值会变，跨环境请断言关系。
- 普通实例的属性值存放在独立的 `__dict__` 里，`__slots__` 槽位里也只是引用地址；量到实例自身 48 不变不代表新增的大属性没有占内存。
- 自建深尺寸遍历必须用 `id()` 集合去重以防环引用死循环与共享负载重复计数，但要注意小整数、短字符串等共享身份也会被一起去重。
- 重写 `__sizeof__` 时应返回对象自身逻辑字节估计而非最终对外读数，`sys.getsizeof` 会再补内部头；第二参 `default` 对常规对象不起作用。

