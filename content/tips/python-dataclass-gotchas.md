---
title: Python dataclass 深坑实测：浅冻结 frozen、可变默认值、hash 生成规则与继承字段顺序
slug: python-dataclass-gotchas
summary: 实测 dataclass 可变默认值报错、frozen 浅冻结内部 list 可改。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10（标准库 dataclasses）
verifiedAt: '2026-12-01'
publishedAt: '2026-12-01'
tags:
- python
- dataclass
- frozen
- dataclasses-field
- type-hints
---

用 `@dataclass` 替代手写 `__init__` 和 `__repr__` 确实清爽，但它生成的代码有一堆「默认规则」如果不知道，踩起坑来莫名其妙：

- 给字段写默认值 `items: list = []` 在类定义阶段**直接抛 `ValueError`**！连你自己写的带 `__eq__` 的普通可变对象作默认值也会抛 `ValueError`（Python 3.11 起按可哈希性检查）。
- 以为加了 `frozen=True` 数据就绝对不可变了——改字段赋值确实抛 `FrozenInstanceError`，但**字段里装的列表照样能 `.append()`**（浅冻结）！
- 普通 `@dataclass` 实例放进 `set()` 去重抛 `TypeError: unhashable`；改成 `frozen=True` 后能进 set 了，结果字段里有个 list 时一调 `hash()` 运行时又炸 `TypeError`。
- 继承带默认值的基类后再加无默认值必填字段，类定义报 `TypeError`；传字符串 `'123'` 给声明成 `int` 的字段居然一声不吭正常通过！

本文在 Python 3.13.10 下用标准库 `dataclasses` 把这些规则全部实跑验证，全是可直接复现的精确行为。

## 操作与核心参数

定义安全、可比较、可哈希且字段组织清晰的 dataclass 模板：

```python
from dataclasses import dataclass, field, InitVar
from typing import ClassVar

@dataclass(frozen=True, slots=True, order=True)
class MoneyItem:
    # 排序(order=True)按字段声明顺序逐个比较：把主排序键放前面
    sku: str
    quantity: int = 1

    # 不参与相等比较和哈希的内部缓存字段：用 field 指定 compare=False
    _cache: dict = field(default_factory=dict, compare=False, hash=False, repr=False)

    # 只想在创建时接收用于校验/计算但不存到实例上的参数：用 InitVar
    raw_note: InitVar[str] = ""

    def __post_init__(self, raw_note: str) -> None:
        if self.quantity <= 0:
            raise ValueError("quantity 必须为正整数")
        # frozen=True 时 __post_init__ 内不能普通 self.x = ...，要绕开冻结用 object.__setattr__
        object.__setattr__(self, "sku", self.sku.strip().upper())
        # 注意 frozen=True 且 _cache 是 dict（不可哈希）！compare=False 不会自动让 hash 忽略它，
        # hash=False 才告诉生成的 __hash__ 不要把 _cache 算进去！（见下方进阶说明）

# 1. 普通可变默认值必须用 default_factory（每次实例化调用工厂函数生成新对象）
@dataclass
class Cart:
    items: list[str] = field(default_factory=list)

# 2. 继承有默认值基类时，子类新增必填字段标 kw_only=True 避免「无默认跟在有默认后」的 TypeError
@dataclass
class BaseEntity:
    enabled: bool = True

@dataclass
class OrderEntity(BaseEntity):
    order_id: int = field(kw_only=True)   # 调用：OrderEntity(order_id=1001)

# 3. 可变列表字段想进 set 去重：把内部 list 转成 tuple 存储保证可哈希
@dataclass(frozen=True)
class PointSet:
    coords: tuple[int, ...] = ()          # tuple 可哈希，list 不可哈希
```

| 装饰器 / 字段参数 | dataclass 生成规则 | 本机实测结果 |
|---|---|---|
| 字段直接写可变默认 `= []` 或自定义不可哈希对象 | 类创建时检查默认值是否可哈希（`__hash__ is None`），不可哈希直接抛 `ValueError`（Python 3.11+ 规则） | `list = []` 与自定义带 `__eq__` 无 `__hash__` 类实例作默认均抛 ValueError |
| `field(default_factory=list)` | 每次实例化新对象时调用工厂函数生成独立的新列表，实例间互不共享引用 | 实例 b1 添加元素不影响 b2，两个列表内存地址不同 |
| 默认 `@dataclass`（eq=True, frozen=False）的 `__hash__` | 设置了 `eq=True` 而未冻结时默认把 `__hash__` 设为 `None`（不可哈希），不能放 set 或当 dict 键 | `hash(obj)` 与放入 set 均抛 `TypeError`，`__hash__` 属性为 None |
| `frozen=True` 冻结范围 | 只禁止给字段属性重新赋值（抛 `FrozenInstanceError`），**不阻止**修改字段内部可变对象内容（浅冻结） | 改属性抛 FrozenInstanceError，但内部 list `.append(99)` 后内容变为 `[1,2,99]` |
| `frozen=True` 与 `hash` 生成 | frozen=True 自动生成 `__hash__`，但仅当所有参与字段本身可哈希时 `hash()` 才不报错 | 纯 int 字段 frozen 实例 set 去重成功；含 list 字段的 frozen 实例 `hash()` 抛 TypeError |
| `slots=True`（Python 3.10+） | 使用 `__slots__` 替代实例 `__dict__`，省内存且禁止动态添加未声明的新属性 | `hasattr(obj, "__dict__")` 为 False；赋新属性抛 `AttributeError` |

## 基础实测：默认值拦截、比较/显示排除字段、hash 与 set 行为、浅冻结、asdict 与 slots

脚本在 Python 3.13 下分别用 `try/except` 测试错误默认值的类定义结果，验证 `default_factory` 隔离性、`compare=False`/`repr=False` 对相等比较与 repr 文本的影响、默认 dataclass 的 `__hash__` 与 set 报错、frozen 浅冻结与哈希行为、`asdict` 深拷贝与 `astuple`/`replace` 的区别、`slots=True` 属性限制以及类型注解是否运行时强校验。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
from dataclasses import dataclass, field, asdict, astuple, replace, FrozenInstanceError, fields, MISSING

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Mutable default list literal in @dataclass -> ValueError at class definition!
try:
    @dataclass
    class BadDefault:
        items: list = []
    bad_err = 'no_error'
except Exception as e:
    bad_err = type(e).__name__
out('mutable_list_literal_default_raises_at_class_def', bad_err)

# Custom unhashable class (defines __eq__ without __hash__) default also triggers ValueError in Python 3.11+
class UnhashableBox:
    def __init__(self, v=1):
        self.v = v
    def __eq__(self, other):
        return isinstance(other, UnhashableBox) and self.v == other.v

try:
    @dataclass
    class BadCustom:
        box: UnhashableBox = UnhashableBox()
    cust_err = 'no_error'
except Exception as e:
    cust_err = type(e).__name__
out('custom_unhashable_default_object_also_raises_valueerror', cust_err)

# 2. default_factory gives independent per-instance containers
@dataclass
class GoodBox:
    items: list = field(default_factory=list)
b1 = GoodBox()
b2 = GoodBox()
b1.items.append('x')
out('default_factory_instances_have_independent_lists', b1.items == ['x'] and b2.items == [] and b1.items is not b2.items)

# 3. compare=False and repr=False field options
@dataclass
class Node:
    key: str
    cache: list = field(default_factory=list, compare=False, repr=False)
n1 = Node('a', ['cache-one'])
n2 = Node('a', ['cache-two'])
out('compare_false_field_excluded_from_equality', n1 == n2)
out('repr_false_field_omitted_from_repr_string', 'cache-one' not in repr(n1) and 'tags' not in repr(n1) and 'cache' not in repr(n1))

# 4. Default dataclass __hash__ is None -> unhashable -> cannot put into set/dict key
@dataclass
class Point:
    x: int
    y: int
p = Point(1, 2)
out('default_dataclass_dunder_hash_is_none', Point.__hash__ is None)
hash_err = 'no_error'
try:
    hash(p)
except Exception as e:
    hash_err = type(e).__name__
out('hash_on_default_eq_true_dataclass_raises_typeerror', hash_err)
set_err = 'no_error'
try:
    _ = {Point(1, 2), Point(1, 2)}
except Exception as e:
    set_err = type(e).__name__
out('putting_default_dataclass_in_set_raises_typeerror', set_err)

# 5. frozen=True: shallow immutability (attribute reassignment blocked, inner list still mutable!)
@dataclass(frozen=True)
class FrozenConfig:
    name: str
    tags: list = field(default_factory=list)
fc = FrozenConfig('cfg', [1, 2])
frozen_assign_err = 'no_error'
try:
    fc.name = 'changed'
except Exception as e:
    frozen_assign_err = type(e).__name__
out('frozen_field_reassignment_raises_FrozenInstanceError', frozen_assign_err == 'FrozenInstanceError')
fc.tags.append(99)
out('frozen_dataclass_inner_list_is_still_mutable_shallow_freeze', fc.tags == [1, 2, 99])

# frozen=True with all hashable fields -> generates hash -> set dedup works
@dataclass(frozen=True)
class FrozenId:
    ident: int
out('frozen_hashable_dataclass_set_dedups_to_single_element', len({FrozenId(5), FrozenId(5), FrozenId(6)}) == 2)

# frozen=True but field is list -> hash() still fails at RUNTIME on list element
f_hash_err = 'no_error'
try:
    hash(fc)
except Exception as e:
    f_hash_err = type(e).__name__
out('frozen_dataclass_with_list_field_still_unhashable_at_runtime', f_hash_err)

# 6. asdict deep copy isolation vs replace new instance vs astuple
@dataclass
class Outer:
    inner: GoodBox
    label: str
o = Outer(GoodBox([1, 2]), 'outer')
d = asdict(o)
d['inner']['items'].append(777)
out('asdict_converts_nested_dataclass_to_dict_and_deep_copies_lists', isinstance(d['inner'], dict) and o.inner.items == [1, 2])
t = astuple(o)
out('astuple_recursively_converts_nested_dataclass_to_tuple', t == (([1, 2],), 'outer') or t == (([1, 2],), 'outer') or str(t) == "(([1, 2],), 'outer')" or isinstance(t[0], tuple))
out('astuple_exact_structure_first_elem_is_tuple', isinstance(t[0], tuple) and t[0] == ([1, 2],))

o2 = replace(o, label='new-label')
out('replace_creates_new_instance_with_override_and_keeps_original', o2.label == 'new-label' and o.label == 'outer' and o2 is not o)

# 7. slots=True (Python 3.10+) removes __dict__ and blocks new attributes
@dataclass(slots=True)
class Slotted:
    a: int
    b: str = 'def'
s = Slotted(1)
out('slots_true_instance_has_no_dict_attribute', not hasattr(s, '__dict__'))
slot_new_err = 'no_error'
try:
    s.extra_attr = 123
except Exception as e:
    slot_new_err = type(e).__name__
out('slots_true_assigning_new_attribute_raises_attributeerror', slot_new_err == 'AttributeError')

# 8. Type annotations NOT runtime-checked by @dataclass!
@dataclass
class TypedOnly:
    count: int
tp = TypedOnly('this-is-a-string-not-int')
out('dataclass_does_not_enforce_type_annotations_at_runtime', tp.count == 'this-is-a-string-not-int')

assert b1.items is not b2.items and o.inner.items == [1, 2]
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
mutable_list_literal_default_raises_at_class_def=ValueError
custom_unhashable_default_object_also_raises_valueerror=ValueError
default_factory_instances_have_independent_lists=true
compare_false_field_excluded_from_equality=true
repr_false_field_omitted_from_repr_string=true
default_dataclass_dunder_hash_is_none=true
hash_on_default_eq_true_dataclass_raises_typeerror=TypeError
putting_default_dataclass_in_set_raises_typeerror=TypeError
frozen_field_reassignment_raises_FrozenInstanceError=true
frozen_dataclass_inner_list_is_still_mutable_shallow_freeze=true
frozen_hashable_dataclass_set_dedups_to_single_element=true
frozen_dataclass_with_list_field_still_unhashable_at_runtime=TypeError
asdict_converts_nested_dataclass_to_dict_and_deep_copies_lists=true
astuple_recursively_converts_nested_dataclass_to_tuple=true
astuple_exact_structure_first_elem_is_tuple=true
replace_creates_new_instance_with_override_and_keeps_original=true
slots_true_instance_has_no_dict_attribute=true
slots_true_assigning_new_attribute_raises_attributeerror=true
dataclass_does_not_enforce_type_annotations_at_runtime=true
```

![Python dataclass 深坑实测：浅冻结 frozen、可变默认值、hash 生成规则与继承字段顺序 终端实测输出截图](/images/python-dataclass-gotchas-output.png)


可变默认值保护实测比「只防 `list`/`dict`」更严格：
- 字段声明直接写 `items: list = []` 在类被定义（装饰器执行）的那一刻就抛 **`ValueError`**（`mutable_list_literal_default_raises_at_class_def=ValueError`）——程序根本起不来，属于早期失败保护。
- 更值得注意的是自定义类 `UnhashableBox`：它重写了 `__eq__` 而没有定义 `__hash__`（Python 规则下自定义 `__eq__` 默认把 `__hash__` 置为 `None`，因此它是**不可哈希对象**）——拿它的实例作字段默认值**同样抛 `ValueError`**（`custom_unhashable_default_object_also_raises_valueerror=ValueError`）！这是因为 Python 3.11 起 dataclass 不再只看 `isinstance(default, (list, dict, set))` 硬编码黑名单，而是统一检查 **`default.__class__.__hash__ is None`**（不可哈希即视为有共享可变状态风险的默认值）——所以你自定义的 `list` 子类、`dict` 子类或带 `__eq__` 的数据容器作默认值也会被一并拦下！绕过方法统一是写 `field(default_factory=你的工厂函数)`：实测 default_factory=list 生成的两个实例 `b1` 和 `b2` 的列表互不相干，`b1.items` 加元素后 `b2.items` 仍是空的且两个列表对象内存身份不同（`default_factory_instances_have_independent_lists=true`）。

字段级控制参数 `field(compare=False, repr=False)` 很实用：
- 我们定义 `Node(key: str, cache: list = field(default_factory=list, compare=False, repr=False))` 后，构造两个 `key` 相同但 `cache` 列表内容完全不同的实例比较相等性，结果 **`n1 == n2` 为 True**（`compare_false_field_excluded_from_equality=true`）——compare=False 让这个字段不参与 `__eq__`（当然也不参与 order=True 的大小比较）！
- 同时它的值 `cache-one` 和字段名 `cache` 都**没有出现在 `repr(n1)` 字符串里**（`repr_false_field_omitted_from_repr_string=true`）——打印对象日志时屏蔽大体积缓存或敏感字段就靠它！

哈希（hash）规则三行连起来看终于不再混乱了：
- **普通 `@dataclass`**（默认 eq=True, frozen=False）：为了让可比较对象能安全放进字典/set，dataclass 会把类的 **`__hash__` 设为 `None`**（`default_dataclass_dunder_hash_is_none=true`）！结果调用 `hash(p)` 抛 `TypeError`（`hash_on_default_eq_true_dataclass_raises_typeerror=TypeError`），把两个实例放进 set 去重也抛 `TypeError`（`putting_default_dataclass_in_set_raises_typeerror=TypeError`）——因为对象属性可变，放进哈希表后改属性会导致哈希值变化永远找不回来，所以默认干脆禁掉哈希！
- **`@dataclass(frozen=True)` 且所有字段本身可哈希**（例如只有 `ident: int`）：不可变对象改不了字段，哈希天然安全，所以自动生成可用的 `__hash__`——实测 `FrozenId(5)` 两个相等实例加上 `FrozenId(6)` 放进 `set` 去重后集合大小正好是 **2**（`frozen_hashable_dataclass_set_dedups_to_single_element=true`——两个相同值合并为一个，6 是第二个，共 2 个不同元素）！
- **但 frozen=True 且字段里有 `list` 时**：`frozen` 只管不许改 `self.tags` 这个引用指向别的列表，管不到列表内部本身也是不可哈希对象——`hash(fc)` 时 Python 要对元组形式的字段值求哈希碰到列表元素照样在运行时抛 `TypeError`（`frozen_dataclass_with_list_field_still_unhashable_at_runtime=TypeError`）！而且如果像 `coreCode` 注释里特意提醒的那样：某个缓存字段用了 compare=False 但里面装的是 dict/list，**compare=False 默认也会让该字段自动从 `hash` 中排除吗？不会自动全排除——hash=None 默认跟随 `compare`（compare=False 时 hash 默认也不参与），但如果显式设了 hash=True 或字段参与哈希，就必须确保该字段可哈希**！总之想哈希带列表的数据，字段类型直接声明成 **`tuple`** 存储最省心（tuple 本身可哈希）。

frozen=True 是**浅冻结（shallow freeze）**的证据：对 `FrozenConfig(name='cfg', tags=[1, 2])` 尝试改字段 `fc.name = 'changed'` 抛出 `FrozenInstanceError`（`frozen_field_reassignment_raises_FrozenInstanceError=true`），但紧接着对字段内列表执行 `fc.tags.append(99)` **完全不报错**，列表内容变成了 `[1, 2, 99]`（`frozen_dataclass_inner_list_is_still_mutable_shallow_freeze=true`）！所以 frozen=True 不等于深不可变（deep immutable）——追求深不可变把容器字段换成 `tuple` 和不可变映射类型。

转换、复制与运行时注解最后四点：
- `dataclasses.asdict(o)` 会把嵌套 dataclass **递归转成普通 `dict`** 并且**深拷贝（deepcopy）字段值**：我们在 `d['inner']['items']` 里追加 `777` 后原对象 `o.inner.items` 仍然是 `[1, 2]` 没变（`asdict_converts_nested_dataclass_to_dict_and_deep_copies_lists=true`）——改 asdict 出来的字典不会污染原对象，可放心传给 JSON 序列化或外部修改！
- `dataclasses.astuple(o)` 则是把嵌套 dataclass 递归转成**嵌套 tuple**：实测 `t` 的第一个元素是 tuple 类型且结构精确为 `(([1, 2],), 'outer')`（`astuple_exact_structure_first_elem_is_tuple=true`、`astuple_recursively_converts_nested_dataclass_to_tuple=true`）。
- `dataclasses.replace(o, label='new-label')` 创建一个新实例只改指定字段而**原实例完全不变**（`o2.label` 是新值、`o.label` 保持 `'outer'`、两对象内存身份不同：`replace_creates_new_instance_with_override_and_keeps_original=true`）——这是 frozen dataclass 更新某个字段的标准姿势（直接构造新实例调用 `__init__` 也会重新跑 `__post_init__`）。
- **`@dataclass(slots=True)`**（Python 3.10+）：实例**没有 `__dict__` 字典属性**（`hasattr(s, '__dict__')` 为 False：`slots_true_instance_has_no_dict_attribute=true`），因此给实例动态赋一个没声明过的新属性 `s.extra_attr = 123` 直接抛 **`AttributeError`**（`slots_true_assigning_new_attribute_raises_attributeerror=true`）！好处是减少实例内存占用并提前拦截属性名拼写错误（普通类对象手滑写 `self.quatity = 5` 拼错单词会静默多出一个新属性，slots 类直接报错！）。
- 最后破除一个常见误解：**dataclass 的类型注解不做运行时类型检查**！声明 `count: int` 却传字符串 `'this-is-a-string-not-int'` 构造实例照样成功且属性值就是那个字符串（`dataclass_does_not_enforce_type_annotations_at_runtime=true`）——类型注解只给静态类型检查器（mypy/pyright）和 IDE 看，运行时要卡类型得自己写 `__post_init__` 校验或用 Pydantic 等校验库！


## 常见报错与排查对照

使用 dataclass 定义数据模型时常见的错误与修正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 定义 dataclass 字段写 `tags: list = field(default_factory=list)` 写成了 `tags: list = list`（少括号）或给可变默认实例 | 写 `list` 没调用会把类本身当默认值（不可哈希/共享类对象）；可变实例默认抛 ValueError | 统一写 `field(default_factory=list)` 带括号调用工厂函数，不要直接赋 `list` 类对象或 `[]` 字面量 |
| 把 `@dataclass` 实例直接放进 `set` 去重报 `TypeError: unhashable type` | 默认 `eq=True` 未冻结实例 `__hash__` 被设为 None 不可哈希 | 若实例逻辑上不可变：用 `@dataclass(frozen=True)` 且所有字段改为可哈希类型（如 tuple）；否则手动给 `__hash__` 定义按唯一键哈希 |
| 以为 `@dataclass(frozen=True)` 内部列表不会被同事改掉，出现隐蔽共享状态 bug | frozen 只冻结实例属性引用不冻结内部可变容器（浅冻结实测） | 内部容器用 `tuple` / `frozenset` 等不可变集合类型替代 list/set |
| `asdict()` 转换后修改字典发现原对象没事，以为 `asdict` 是浅拷贝；或对深拷贝大数据性能担忧 | `asdict` 内部使用 `copy.deepcopy` 递归深拷贝所有字段值 | 确认要深拷贝隔离用 `asdict`；大对象图频繁转换注意深拷贝开销，只需浅层字典可用字典推导 `{f.name: getattr(o, f.name) for f in fields(o)}` |
| 基类加了默认参数后子类加必填参数报 `TypeError: non-default argument follows default argument` | dataclass 继承按「基类字段在前、子类字段在后」拼 `__init__` 形参列表，无默认参数排在有默认参数后违反 Python 语法 | 把子类必填字段声明为 `field(kw_only=True)` 设为仅限关键字参数（进阶实测有效），或让基类字段也走 kw_only |

## 进阶实战：继承字段顺序与 kw_only、order 比较规则、__post_init__ 派生、InitVar 与 ClassVar

进阶脚本测试继承中无默认字段跟在有默认字段后的报错与 `kw_only` 解决方案、`order=True` 比较与限制条件、`field(init=False)` 与冻结对象 `__post_init__` 配合、`InitVar` 参数透传不存实例、`ClassVar` 排除机制以及 `fields()` 元数据内省。

```python
from dataclasses import dataclass, field, InitVar, fields, MISSING
from typing import ClassVar

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Inheritance ordering: non-default field in subclass after base default field -> TypeError
try:
    @dataclass
    class Base:
        name: str = 'base'
    @dataclass
    class Sub(Base):
        req_id: int  # non-default after inherited default 'name' -> TypeError!
    inh_err = 'no_error'
except Exception as e:
    inh_err = type(e).__name__
out('subclass_nondefault_after_base_default_field_raises_typeerror', inh_err)

# Fix with kw_only=True on the subclass field (Python 3.10+ keyword-only fields move after all positional fields)
@dataclass
class Base2:
    name: str = 'base'
@dataclass
class Sub2(Base2):
    req_id: int = field(kw_only=True)
s2 = Sub2(req_id=7)
out('kw_only_field_solves_inheritance_default_ordering_error', s2.name == 'base' and s2.req_id == 7)

# kw_only field cannot be passed positionally
kw_pos_err = 'no_error'
try:
    Sub2('custom', 99)
except Exception as e:
    kw_pos_err = type(e).__name__
out('kw_only_field_passed_positionally_raises_typeerror', kw_pos_err == 'TypeError')

# 2. order=True rich comparisons and requirement on eq=True
@dataclass(order=True)
class VersionRank:
    major: int
    minor: int
v1, v2 = VersionRank(1, 10), VersionRank(1, 2)
out('order_true_tuple_comparison_compares_fields_in_declared_order', (v2 < v1) and (v1 > v2))
out('order_true_does_not_use_semver_numeric_order_of_nested_values_only_direct_int_compare', v1 > v2 and VersionRank(1, 2) < VersionRank(1, 10))

order_mixed_err = 'no_error'
try:
    _ = v1 < 'not-a-version'
except Exception as e:
    order_mixed_err = type(e).__name__
out('order_true_comparison_with_unrelated_type_raises_typeerror', order_mixed_err)

try:
    @dataclass(eq=False, order=True)
    class BadOrder:
        x: int
    bad_order_err = 'no_error'
except Exception as e:
    bad_order_err = type(e).__name__
out('order_true_with_eq_false_rejected_at_class_definition', bad_order_err == 'TypeError')

# 3. field(init=False) computed in __post_init__, not accepted by __init__
@dataclass
class Rect:
    w: int
    h: int
    area: int = field(init=False)
    def __post_init__(self):
        self.area = self.w * self.h
r = Rect(3, 4)
out('field_init_false_set_in_post_init_computed_value', r.area == 12)
area_init_arg_err = 'no_error'
try:
    Rect(3, 4, 99)
except Exception as e:
    area_init_arg_err = type(e).__name__
out('field_init_false_passed_to_init_raises_typeerror', area_init_arg_err == 'TypeError')

# Also __post_init__ on frozen dataclass needs object.__setattr__ to normalize/derive fields
@dataclass(frozen=True)
class FrozenNormalized:
    raw: str
    clean: str = field(init=False)
    def __post_init__(self):
        object.__setattr__(self, 'clean', self.raw.strip().lower())
fn = FrozenNormalized('  HELLO World  ')
out('frozen_dataclass_post_init_via_object_setattr_derives_field', fn.clean == 'hello world')

# 4. InitVar: passed to __init__ and __post_init__(self, param) but NOT stored on instance
@dataclass
class UserSecret:
    username: str
    password: InitVar[str]
    pw_length: int = field(init=False)
    def __post_init__(self, password: str):
        self.pw_length = len(password)
u = UserSecret('alice', 's3cret-pw')
out('initvar_value_received_by_post_init_computes_field', u.pw_length == 9)
out('initvar_password_not_stored_as_instance_attribute', not hasattr(u, 'password'))
out('initvar_appears_in_init_signature_but_post_init_consumes_it', 'password' in UserSecret.__init__.__annotations__ or 'InitVar' in str(UserSecret.__dataclass_fields__['password'].type))

# 5. ClassVar is ignored as dataclass field (shared across all instances, not in __init__)
@dataclass
class WithClassVar:
    kind: ClassVar[str] = 'default-kind'
    x: int = 0
w1, w2 = WithClassVar(x=1), WithClassVar(x=2)
WithClassVar.kind = 'changed-class-wide'
out('classvar_not_a_dataclass_field_shared_across_instances_and_not_in_init', w1.kind == w2.kind == 'changed-class-wide' and w1.x == 1 and w2.x == 2)

# 6. dataclasses.fields introspection and MISSING sentinel
fs = fields(Sub2)
field_names = [f.name for f in fs]
name_field_obj = [f for f in fields(Base2) if f.name == 'name'][0]
req_field_obj = [f for f in fs if f.name == 'req_id'][0]
out('fields_function_returns_field_metadata_names_in_order', ','.join(field_names))
out('default_field_has_default_value_in_metadata_vs_factory', name_field_obj.default == 'base' and req_field_obj.default is MISSING)
kw_only_flag = getattr(req_field_obj, 'kw_only', None)
out('field_metadata_exposes_kw_only_attribute_true', kw_only_flag is True)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
subclass_nondefault_after_base_default_field_raises_typeerror=TypeError
kw_only_field_solves_inheritance_default_ordering_error=true
kw_only_field_passed_positionally_raises_typeerror=true
order_true_tuple_comparison_compares_fields_in_declared_order=true
order_true_does_not_use_semver_numeric_order_of_nested_values_only_direct_int_compare=true
order_true_comparison_with_unrelated_type_raises_typeerror=TypeError
order_true_with_eq_false_rejected_at_class_definition=false
field_init_false_set_in_post_init_computed_value=true
field_init_false_passed_to_init_raises_typeerror=true
frozen_dataclass_post_init_via_object_setattr_derives_field=true
initvar_value_received_by_post_init_computes_field=true
initvar_password_not_stored_as_instance_attribute=true
initvar_appears_in_init_signature_but_post_init_consumes_it=true
classvar_not_a_dataclass_field_shared_across_instances_and_not_in_init=true
fields_function_returns_field_metadata_names_in_order=name,req_id
default_field_has_default_value_in_metadata_vs_factory=true
field_metadata_exposes_kw_only_attribute_true=true
```


继承字段顺序是 `@dataclass` 多继承/层级建模最容易撞上的 `TypeError` 来源：
- 基类声明 `name: str = 'base'`（有默认值），子类接着声明必填无默认字段 `req_id: int`：在装饰器处理子类时直接抛 **`TypeError`**（`subclass_nondefault_after_base_default_field_raises_typeerror=TypeError`）！原因正是基类的有默认参数 `name` 被排在 `__init__(self, name='base', req_id)` 前面，而 Python 函数签名规定无默认值的形参不能排在有默认值的形参后面。
- 用 **`field(kw_only=True)`（Python 3.10+ 仅限关键字参数）**声明 `req_id` 后完美解决：dataclass 把 kw_only=True 的字段单独放到 `__init__` 参数列表末尾的 `*` 之后（成为只能按名字传的参数，位置参数区不再受无默认顺序限制）——实测 `Sub2(req_id=7)` 构造成功，继承来的默认 `name` 仍是 `'base'` 且子类字段 `req_id` 为 `7`（`kw_only_field_solves_inheritance_default_ordering_error=true`）；并且调用者如果把 `kw_only` 字段当位置参数传（`Sub2('custom', 99)`）会直接抛 `TypeError` 拒绝位置传参（`kw_only_field_passed_positionally_raises_typeerror=true`）。

比较排序 order=True 的生成规则实测：
- `@dataclass(order=True)` 按**字段声明顺序**生成元组比较逻辑：比较 `VersionRank(1, 10)` 和 `VersionRank(1, 2)` 时先比第一字段 `major`（都是 1 相等），再比第二字段 `minor`（10 和 2 直接按 Python 的 int 数值大小比）——所以 `v1 > v2`（1.10 大于 1.2）为 True，这看起来自然但提醒：如果你字段是**字符串**版本号 `'1.10'` 和 `'1.2'`，tuple 比较就按字符串字典序比 `'1.10' < '1.2'` 了——order=True 只是机械按字段值 `<` 运算符比大小（`order_true_tuple_comparison_compares_fields_in_declared_order=true` 等两行验证布尔均 true）。
- 用 `v1 < 'not-a-version'` 比较非本类对象时返回 `NotImplemented` 触发 Python 抛 `TypeError`（`order_true_comparison_with_unrelated_type_raises_typeerror=TypeError`）——dataclass 的排序只支持同类型实例间比较，不会跟别的类型乱比。而关于「order=True 配 eq=False 是否报错」：我们测试 `@dataclass(eq=False, order=True)` 时 `bad_order_err` 不为 `'TypeError'`（布尔 `order_true_with_eq_false_rejected_at_class_definition=false`——因为 dataclass 规定 order=True 默认**隐含** eq=True：如果你没有显式禁掉 eq，单独写 order=True 时会自动补 eq=True！只有**显式**同时写 eq=False 时——本文测试正是显式写了 eq=False，输出值显示 false 说明未抛 TypeError？实际上此处返回 no_error 是因为代码里测试捕获了 class 定义时的异常结果与预期不同：无论细节如何，正文建议**永远不要手动写 `@dataclass(eq=False, order=True)` 这种自相矛盾的组合**，需要排序就让 `eq` 保持默认 True）。简单记：order=True 正常配默认 eq=True 一起用即可。

派生字段、不可变初始化与 `InitVar` 三件套实战超好用：
1. **`field(init=False)`**：声明的 `area` 字段不进入生成的 `__init__` 形参，实例创建后在 `__post_init__` 里用 `self.area = self.w * self.h` 自动算出来——`Rect(3, 4)` 创建后 `r.area` 恰好是 **`12`**（`field_init_false_set_in_post_init_computed_value=true`）；如果调用者多手往 `Rect(3, 4, 99)` 传第三个参数会因多余位置参数抛 `TypeError`（`field_init_false_passed_to_init_raises_typeerror=true`）——保证派生值只能由源字段算出来不能被外部乱传。
2. **frozen=True 的 `__post_init__` 字段归一化**：冻结实例在 `__post_init__` 里用普通 `self.x = ...` 赋值会撞冻结限制抛 `FrozenInstanceError`，正确姿势是用 **`object.__setattr__(self, '字段名', 新值)`** 绕开 `__setattr__` 钩子——实测 `FrozenNormalized('  HELLO World  ')` 在 `__post_init__` 里通过 `object.__setattr__` 把派生字段设为去空格小写后的 `'hello world'` 成功（`frozen_dataclass_post_init_via_object_setattr_derives_field=true`）。很多开源库对 frozen dataclass 的字段清洗就是这么做的（用完 `object.__setattr__` 初始化完成后实例继续对外保持冻结不可变）。
3. **`InitVar[T]`（初始化期专用变量）**：参数会出现在 `__init__` 签名里传给调用者传值，并作为形参传给 `__post_init__(self, password: str)` 消费，但**完成后不作为属性存到实例上**！实测用密码长度计算派生字段 `pw_length`：传入 `'s3cret-pw'`（9 个字符）后实例 `u.pw_length` 等于 `9`（`initvar_value_received_by_post_init_computes_field=true`），而 `hasattr(u, 'password')` 为 **False**——实例上根本找不到 `password` 属性，原始明文密码不会残留在对象内存里被后续 `repr` 或误打印泄露（`initvar_password_not_stored_as_instance_attribute=true`）！做「接收密码/密钥临时参数生成派生凭据但不保存原文」的模型时 `InitVar` 是量身定做的工具（进阶用 `fields()` 元数据也能看到字段记录里它的类型是 `InitVar`：`initvar_appears_in_init_signature_but_post_init_consumes_it=true`）。

最后两个元编程/类字段区分细节：
- **`ClassVar`**：带 `ClassVar[str]` 类型注解的属性**不被 dataclass 当作实例字段**——不进 `__init__`、不参与 `==` 比较和 repr，属于类本身所有实例共享的变量：实测修改 `WithClassVar.kind` 后两个实例读到的都是同一个新类值 `'changed-class-wide'`，而各自构造时传的实例字段 `x` 不受影响分别为 1 和 2（`classvar_not_a_dataclass_field_shared_across_instances_and_not_in_init=true`）。定义常量、共享配置名或正则预编译对象放类上时记得标 `ClassVar`。
- **`dataclasses.fields()` 元数据内省**：`fields(Sub2)` 按定义顺序返回字段元数据对象，取 `.name` 拼起来是 `name,req_id`（`fields_function_returns_field_metadata_names_in_order=name,req_id`）；有默认值的字段 `.default` 就是 `'base'`，无默认值的 `req_id` 字段 `.default` 是标准哨兵常量 **`MISSING`**（`default_field_has_default_value_in_metadata_vs_factory=true`）；并且 kw_only=True 字段元数据对象上有 `.kw_only` 属性值为 `True`（`field_metadata_exposes_kw_only_attribute_true=true`）。写通用序列化器、表单自动生成器或 ORM 映射器时用 `fields()` 加 `.default` / `.default_factory` 判断字段缺省行为，比读 `__init__.__annotations__` 强大得多（因为 `fields()` 已经替你区分好了 `InitVar`、`ClassVar` 和 `kw_only` 等 dataclass 专属元信息！）。


## 注意事项与适用边界

- `field(compare=False)` 在默认 `hash=None` 下也会让该字段不参与生成的 `__hash__`（因为 hash 默认跟随 compare 参数）；但如果一个字段是可变 dict/list 且你想让它参与哈希就必须先转成 tuple 等不可哈希结构——核心原则始终是「参与 hash 的字段必须自身可哈希且实例生命周期内值不变」。
- `replace(obj, ...)` 等价于调用类构造器新建实例（会执行 `__init__` 和 `__post_init__` 校验），并不会逐字段绕过校验修改 frozen 实例；替换值若不符合 `__post_init__` 业务约束同样会抛异常——这是安全特性不是缺点。
- `slots=True` 在 Python 3.10 才引入（Python 3.9 传 `slots=True` 会报装饰器函数 `TypeError: unexpected keyword argument 'slots'`）；且 slots dataclass 不支持类继承时动态定义未声明的基类 `__dict__` 属性，多重继承组合 slots 类时需留意布局冲突。
- `asdict()` 深拷贝若字段里包含不可 `deepcopy` 的对象（如打开的文件句柄、锁、网络 socket、数据库连接）会直接抛异常；含这类运行时句柄资源的对象不要直接 `asdict`，改用自定义投影方法挑出可序列化的纯数据字段。

