---
title: functools.cached_property 实测：非数据描述符缓存到实例字典、赋值覆盖、del 失效与三个 TypeError 坑
slug: python-functools-cached-property-lifecycle
summary: 实测 cached_property 实例字典缓存、覆盖删除、继承与三个精确 TypeError 触发条件。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-15'
publishedAt: '2026-10-15'
tags:
- python
- functools
- cached-property
- 描述符
- 面向对象
---

`functools.cached_property` 是 `functools` 标准库提供的描述符装饰器，把一个无参实例方法变成「首次访问时计算一次，结果缓存到实例 `__dict__` 里，后续读取直接走实例字典不再调函数」的属性，非常适合对象生命周期内不怎么变化的派生属性（如解析后的元数据、规范化后的路径、预计算索引表）。

它的机制用一句话就能概括：**`cached_property` 是一个非数据描述符（non-data descriptor），只实现了 `__get__` 和 `__set_name__`，没有 `__set__`**。所有你看到的「神奇行为」——赋值能覆盖缓存、`del` 能清掉缓存、第二次 `del` 报 `AttributeError`、实例字典手动写入同名键能绕过函数——全部由这一条协议性质推出来，Python 3.12 之后它连内部锁都去掉了，就是纯读写实例 `__dict__`。我们在 Python 3.13.10 上做了逐点实验，全部行为与这条底层模型严丝合缝。

但实验也压出了三个报错信息一字不差、不看源码根本猜不全的 `TypeError`：第一，**在纯 `__slots__`（没包含 `'__dict__'`）类上用 `cached_property`，首次访问直接抛 `TypeError`**（消息精确为 `No '__dict__' attribute on 'SlotOnly' instance to cache 'cp' property.`），因为实例根本没有 `__dict__` 可写！第二，**类定义完成后用 `Cls.attr = functools.cached_property(fn)` 动态挂到类上**，绕过了类创建时的 `__set_name__` 调用，访问时抛 `TypeError: Cannot use cached_property instance without calling __set_name__ on it.`（手动补调一次 `__set_name__` 后立刻恢复可用）。第三，同一个描述符实例先后用**两个不同名字**调用 `__set_name__` 会抛 `TypeError`（提示不能把同一个实例赋给两个不同属性名），且原来的 `attrname` 保持不变。

此外我们还实测了：子类用 `@property` 或新的 `@cached_property` 都能覆盖基类缓存属性、工厂函数抛异常时不会写入缓存（下次访问会重试！）、返回可变对象（如 list）按引用缓存、以及 `inspect.getattr_static` 在缓存前看到描述符、缓存后看到实例字典值的对照现象。

## 操作与核心参数

核心示例直观展示只算一次、赋值覆盖、`del` 后重算，以及纯 slots、动态挂载缺 `__set_name__` 两个典型 `TypeError`：

```python
import functools

calls = []

class Demo:
    @functools.cached_property
    def heavy(self):
        calls.append(1)
        return len(calls) * 100

d = Demo()
print('class attr type:', type(Demo.heavy).__name__)
print('first two reads:', d.heavy, d.heavy, 'factory calls:', len(calls), 'dict key:', d.__dict__['heavy'])

d.heavy = 999
print('after assign override (no factory call):', d.heavy, 'factory calls:', len(calls))
del d.heavy
print('after del recompute:', d.heavy, 'factory calls:', len(calls))

class SlotOnly:
    __slots__ = ('x',)
    @functools.cached_property
    def cp(self):
        return 1

try:
    _ = SlotOnly().cp
except TypeError as exc:
    print('slots-only TypeError:', str(exc))

class LateHost:
    pass
LateHost.h = functools.cached_property(lambda self: 'late-ok')
try:
    _ = LateHost().h
except TypeError as exc:
    print('dynamic attach TypeError:', str(exc))
LateHost.h.__set_name__(LateHost, 'h')
print('after manual __set_name__:', LateHost().h)
```

| Python 3.13.10 实测精确行为 | 底层发生了什么 | Python 3.13.10 实测精确行为 |
|---|---|---|
| 在类上直接访问（如 `C.val`） | 描述符在类 `__dict__` 中，此时无实例对象 | 返回**描述符对象本身**（`type(C.val).__name__` 精确为 `cached_property`，`C.val is C.__dict__['val']` 为 True），不会执行包装函数；描述符上可读文档属性 `.attrname`（等于属性名 `'val'`）和 `.func`（被包装的原始方法对象，`callable` 为 True） |
| 实例首次读取 `obj.val` | 实例 `__dict__` 中尚无 `'val'` 键，触发非数据描述符 `__get__` | 调用原始函数 `func(obj)` 计算出返回值，把结果**存入 `obj.__dict__['val']`** 后返回——实测首次与第二次读取都得到 `10` 而工厂调用记录列表只有 1 次，且 `obj.__dict__['val'] == 10` |
| 同实例后续重复读取 `obj.val` | 实例 `__dict__` 已有同名键，非数据描述符让位给实例字典 | 直接返回实例字典中的缓存值，不再进入描述符 `__get__`、不再调用工厂函数 |
| 不同实例各自缓存 | 缓存键写在**每个实例各自的** `__dict__` 里 | 实例 1 缓存 `10`、实例 2 访问后计算得 `20` 并写进实例 2 的字典，实例 1 的值仍为 `10` 不被覆盖；继承同一个基类描述符的不同子类实例也共享同一个描述器对象但各自缓存 |
| 直接赋值覆盖 `obj.val = 999` | 非数据描述符没有 `__set__` 钩子拦截赋值，默认对象 `__setattr__` 直接写实例字典 | 实例 `__dict__['val']` 被改成 `999`，后续读取返回 `999`，**工厂函数调用次数不增加**——赋值即覆盖缓存 |
| `del obj.val` 清除缓存后再次读取 | `del` 走实例字典键删除 | `del obj.val` 删除实例字典中的缓存键（`'val' not in obj.__dict__` 为 True）；下一次访问重新调用工厂函数计算新值并再次写入字典缓存 |
| 未缓存状态下执行 `del obj.val` | 实例字典里本来就没有该键 | 抛 **`AttributeError`**（和普通对象删不存在的实例属性完全一致）；注意如果你先 `del` 后又读取了一次属性，`del` 重算逻辑会把值**重新缓存回字典**，这时再 `del` 一次删掉的是刚重算出来的新缓存，第三次无访问再 `del` 才报 `AttributeError` |
| 工厂函数抛异常 | `__get__` 在拿到 `func(obj)` 返回值之前不会执行写实例字典那一步 | 异常原样抛出给调用方（实测 `RuntimeError` 消息原样保留），**实例字典里不会留下任何键**；下一次访问会**重新调用工厂重试**，工厂第二次成功返回结果后就正常缓存——利用这一点可以实现「失败后自动重试的惰性初始化」 |
| 子类覆盖基类的 `cached_property` | 正常 MRO 属性查找先命中子类命名空间 | 基类 `cached_property` 返回 `'base_val'`，子类用 `@property` 覆盖后返回 `'sub_prop_val'`，子类用新的 `@cached_property` 覆盖后返回 `'sub_cp_val'`；甚至子类用**普通类属性常量** `item = 'plain_const'` 覆盖也直接生效且不写实例字典 |
| 纯 `__slots__` 类（无 `__dict__`） | `cached_property` 必须写 `instance.__dict__` | 首次访问抛 **`TypeError`**，消息精确为 `No '__dict__' attribute on 'SlotOnly' instance to cache 'cp' property.`；如果类必须用 slots 省内存，可以在 `__slots__` 里显式加上 `'__dict__'`（如 `__slots__ = ('__dict__',)`），实例获得字典后 `cached_property` 立刻正常工作 |
| 类定义后动态挂载 `Cls.x = cached_property(fn)` | 绕过了 Python `type` 类创建流程中的自动 `__set_name__` 调用，描述符的 `attrname` 属性未初始化 | 首次访问抛 **`TypeError`**，消息精确为 `Cannot use cached_property instance without calling __set_name__ on it.`；手动执行一次 `Cls.x.__set_name__(Cls, "x")` 后立即可正常访问并缓存 |
| 重复调用 `__set_name__` | Python 3.12+ 防止同一描述符被复用挂到两个不同属性名下导致缓存键混乱 | 同一个 `cached_property` 实例先用 `'first_name'` 调一次 `__set_name__` 成功，再用 `'second_name'` 调第二次会抛 **`TypeError`**（消息精确为 `Cannot assign the same cached_property to two different names ('first_name' and 'second_name').`），且 `.attrname` 仍为 `'first_name'` |
| 返回可变对象（如 list、dict） | 实例字典缓存的是函数返回的对象引用本身，不是深拷贝 | 首次返回列表 `L1` 后往 `L1.append(...)` 修改内容，下次读取拿到同一个列表对象（`L1 is L2` 为 True）修改还在，且工厂只调过 1 次——和其他共享可变对象一样，调用方改脏的是缓存本体 |
| 配合 `inspect.getattr_static` | 静态查找遵循「非数据描述符让位于实例字典」但不执行 `__get__` | 未计算缓存前 `inspect.getattr_static(obj, 'val')` 返回 `cached_property` 描述符本身且**不触发工厂调用**；缓存计算完成后实例字典已有值，再调 `getattr_static` 返回的是**缓存值本身**——非常实用的只读缓存状态探测技巧 |

## 实测场景：在模型/配置对象上安全使用 `cached_property` 并设计正确的失效（缓存刷新）策略

很多代码把 `cached_property` 当 `@property` 的「加速版」随手加上，结果在对象状态变化后出现「明明改了源字段，读到的还是旧值」的 bug。理解了它是「一次性写进实例字典的键值缓存」，就能写出既快又不会脏读的代码。

**1. 缓存生命周期 = 实例字典键的生命周期，不是自动响应源数据变化的响应式缓存。** `cached_property` 只算一次——**它完全不知道你包装函数内部读了哪些其他属性**！比如你的方法里写了 `return self.width * self.height`，用 `@cached_property` 装饰后，用户后来执行 `obj.width = 20` 改变了 `width`，再读 `obj.area` 依然返回第一次缓存下来的旧面积！因为 `obj.area` 直接从实例字典取旧值，函数根本没再执行。所以设计原则是：**只把依赖「实例创建后永远不变的配置」或「本实例内一旦算出就不再变」的计算标成 `cached_property`**；如果源字段会变，变更源字段时必须主动清缓存——显式调用 `del obj.area`（注意先判断 `'area' in self.__dict__` 或用 `self.__dict__.pop('area', None)` 避免未计算时报 `AttributeError`），提供专门的 `invalidate()` 方法集中清理相关缓存键最稳妥，用 `self.__dict__.pop(key, None)` 还比 `try/except AttributeError` 或两次 `del` 更不容易踩坑（实测无缓存时直接 `del` 会抛 `AttributeError`）。

**2. 手动刷新缓存最干净的写法：`obj.__dict__.pop('prop', None)` 或重赋值。** 如果你想「强制下次重算」，用 `obj.__dict__.pop('prop', None)` 幂等删除缓存键最安全；如果你想直接**注入一个已知的新值当缓存**（比如反序列化对象时已有预计算结果），直接 `obj.prop = new_value` 就写进了缓存——下次读直接拿到 `new_value`，工厂一次都不用跑（实测确认赋值不触发函数、不产生额外开销）。反过来想手动改实例 `__dict__` 来热替换也有效，但走普通属性赋值 `obj.prop = value` 语义更清晰。

**3. `__slots__` 省内存类的取舍。** 如果你的类实例成千上万（例如解析器 AST 节点、图节点），为了省内存用了 `__slots__`，结果加了个 `@cached_property` 一访问就炸 `TypeError`。三种解决路径按推荐度：
- 如果该类只是少量实例或确实需要缓存：在 `__slots__` 元组里保留 `'_other_slot'` 的同时显式加入 `'__dict__'`（如 `__slots__ = ('__dict__', 'x')`），实例就拥有字典了，`cached_property` 正常缓存到 `__dict__`（实测完全可用）。代价是每个实例多了字典对象的内存开销。
- 保持纯 slots 无字典：不要用 `cached_property`，改用「普通方法 + 一个专用 slot 存哨兵标记」手动写 5 行缓存逻辑（例如在 `__slots__` 里预留 `'_cache_val'` 初始为 `None` 或专用哨兵对象），自己判断哨兵再计算——同样只算一次还不依赖 `__dict__`。
- 或者把计算放在 `__init__` 中一次性算好赋给只读普通 slot 属性。

**4. 动态给类注入 `cached_property`（如元类、插件框架装饰类）时别忘了 `__set_name__`。** 正常在 `class` 语句里用 `@cached_property` 装饰时，Python 的 `type.__new__` 会自动对每个类属性调用 `__set_name__(cls, name)`，所以平时根本不用操心；但一旦你在类已经定义好之后写 `MyModel.result = functools.cached_property(_compute_result)`，这次赋值只是普通类字典赋值，不会触发 `__set_name__`，结果一访问就是 `Cannot use cached_property instance without calling __set_name__ on it.`。动态挂载后紧跟一句 `MyModel.result.__set_name__(MyModel, 'result')` 就能修复。同时别把一个 `cached_property` 实例复用赋给**两个不同名字**（如 `Cls.a = cp` 又 `Cls.b = cp`），第二次 `__set_name__` 会抛 `TypeError` 拒绝改名；想给两个不同属性用就各自 `functools.cached_property(同一个函数)` 创建两个独立描述符实例。

**5. 多线程读取同一个 `cached_property` 的并发边界（Python 3.12+ 无锁变化）。** Python 3.12 之前 `cached_property` 内部带一把锁，能保证并发首次访问时工厂只执行一次；Python 3.12 起为了降低锁开销和规避死锁官方移除了内部锁——**如果两个线程同时首次访问同一个未缓存实例属性，工厂函数可能被并发执行两次**，两次算出的值后写覆盖先写（只要工厂幂等无副作用通常无害，但如果工厂会申请昂贵外部资源、打开连接或追加列表副作用就要注意）。对幂等纯计算通常直接接受「偶尔算两次取其一缓存」；对非幂等昂贵初始化请在对象初始化阶段单线程预热（先访问一次触发缓存，再启动工作线程分发对象）或用业务自己的锁保护。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import functools


def make_class():
    calls = []

    class C:
        @functools.cached_property
        def val(self):
            calls.append('computed')
            return len(calls) * 10

    return C, calls


class BaseCP:
    @functools.cached_property
    def item(self):
        return 'base_val'


class SubMethod(BaseCP):
    @property
    def item(self):
        return 'sub_prop_val'


class SubCP(BaseCP):
    @functools.cached_property
    def item(self):
        return 'sub_cp_val'


class SlotOnly:
    __slots__ = ('x',)

    @functools.cached_property
    def cp(self):
        return 123


def ext_fn(self):
    return 'ext'


def main():
    checks = {}
    C, calls = make_class()

    checks['class_attribute_access_returns_cached_property_descriptor_with_attrname_bool'] = (
        type(C.val).__name__ == 'cached_property' and C.val.attrname == 'val' and C.val is C.__dict__['val']
    )

    c1, c2 = C(), C()
    v1a, v1b = c1.val, c1.val
    checks['first_access_computes_once_and_caches_in_instance_dict_for_repeat_reads_bool'] = (
        v1a == 10 and v1b == 10 and calls == ['computed'] and c1.__dict__.get('val') == 10
    )

    v2 = c2.val
    checks['second_instance_caches_independently_without_overwriting_first_instance_bool'] = (
        v2 == 20 and len(calls) == 2 and c1.val == 10 and c1.__dict__['val'] == 10 and c2.__dict__['val'] == 20
    )

    n_calls_before_assign = len(calls)
    c1.val = 999
    checks['direct_assignment_overrides_cached_value_without_calling_factory_bool'] = (
        c1.val == 999 and c1.__dict__['val'] == 999 and len(calls) == n_calls_before_assign
    )

    n_before_del_recompute = len(calls)
    del c2.val
    dict_cleared = 'val' not in c2.__dict__
    v2_re = c2.val
    checks['del_invalidates_cache_and_next_read_recomputes_via_factory_bool'] = (
        dict_cleared and v2_re == (n_before_del_recompute + 1) * 10 and len(calls) == n_before_del_recompute + 1
    )

    del c2.val
    second_del_err = ''
    try:
        del c2.val
    except Exception as exc:
        second_del_err = type(exc).__name__
    checks['deleting_when_no_cached_entry_present_raises_attributeerror_bool'] = (
        second_del_err == 'AttributeError'
    )

    checks['subclass_overrides_with_property_or_new_cached_property_take_precedence_bool'] = (
        BaseCP().item == 'base_val' and SubMethod().item == 'sub_prop_val' and SubCP().item == 'sub_cp_val'
    )

    so = SlotOnly()
    slot_err = None
    try:
        _ = so.cp
    except Exception as exc:
        slot_err = (type(exc).__name__, str(exc))
    checks['slots_only_class_without_dict_raises_exact_typeerror_message_on_access_bool'] = (
        slot_err == ('TypeError', "No '__dict__' attribute on 'SlotOnly' instance to cache 'cp' property.")
    )

    class DynHost:
        pass
    DynHost.late = functools.cached_property(ext_fn)
    d = DynHost()
    late_err = None
    try:
        _ = d.late
    except Exception as exc:
        late_err = (type(exc).__name__, str(exc))
    DynHost.late.__set_name__(DynHost, 'late')
    after_fix_val = d.late
    checks['dynamic_attach_without_set_name_typeerror_and_manual_set_name_fixes_bool'] = (
        late_err == ('TypeError', 'Cannot use cached_property instance without calling __set_name__ on it.')
        and after_fix_val == 'ext'
    )

    cp_d = functools.cached_property(ext_fn)
    cp_d.__set_name__(DynHost, 'first_name')
    twice_err = None
    try:
        cp_d.__set_name__(DynHost, 'second_name')
    except Exception as exc:
        twice_err = (type(exc).__name__, str(exc))
    checks['set_name_second_different_name_raises_typeerror_and_keeps_first_name_bool'] = (
        twice_err == ('TypeError', "Cannot assign the same cached_property to two different names ('first_name' and 'second_name').")
        and cp_d.attrname == 'first_name'
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
class_attribute_access_returns_cached_property_descriptor_with_attrname_bool=true
first_access_computes_once_and_caches_in_instance_dict_for_repeat_reads_bool=true
second_instance_caches_independently_without_overwriting_first_instance_bool=true
direct_assignment_overrides_cached_value_without_calling_factory_bool=true
del_invalidates_cache_and_next_read_recomputes_via_factory_bool=true
deleting_when_no_cached_entry_present_raises_attributeerror_bool=true
subclass_overrides_with_property_or_new_cached_property_take_precedence_bool=true
slots_only_class_without_dict_raises_exact_typeerror_message_on_access_bool=true
dynamic_attach_without_set_name_typeerror_and_manual_set_name_fixes_bool=true
set_name_second_different_name_raises_typeerror_and_keeps_first_name_bool=true
```

![functools.cached_property 实测：非数据描述符缓存到实例字典、赋值覆盖、del 失效与三个 TypeError 坑 终端实测输出截图](/images/python-functools-cached-property-lifecycle-output.png)

基础脚本共 10 个精确断言键，全部在 Python 3.13.10 实机通过并输出 `true`。

前三条锁定基本缓存语义：`class_attribute_access_returns_cached_property_descriptor_with_attrname_bool=true` 验证类上访问返回描述符本身（类型名 `cached_property`）、`.attrname` 为 `'val'` 且与类字典对象同一引用；`first_access_computes_once_and_caches_in_instance_dict_for_repeat_reads_bool=true` 确认连读两次得 `10` 而工厂只跑 1 次、值写入实例字典；`second_instance_caches_independently_without_overwriting_first_instance_bool=true` 确认第二个实例独立算得 `20` 而第一个实例仍为 `10`。

第四到第六条验证覆盖与删除生命周期：`direct_assignment_overrides_cached_value_without_calling_factory_bool=true` 确认赋值 `999` 直接覆盖字典缓存且不触发工厂；`del_invalidates_cache_and_next_read_recomputes_via_factory_bool=true` 验证 `del` 后键从字典消失、下次读取重算并缓存新值；`deleting_when_no_cached_entry_present_raises_attributeerror_bool=true` 确认无缓存时 `del` 抛 `AttributeError`。

第七条确认子类覆盖优先级：`subclass_overrides_with_property_or_new_cached_property_take_precedence_bool=true` 同时测试基类默认、子类 `@property` 覆盖和子类 `@cached_property` 覆盖三种结果精确区分。

最后三条验证三个 `TypeError` 契约（全部核对到精确异常类型和逐字消息文本）：`slots_only_class_without_dict_raises_exact_typeerror_message_on_access_bool=true` 对纯 slots 类捕获精确消息；`dynamic_attach_without_set_name_typeerror_and_manual_set_name_fixes_bool=true` 捕获未 `__set_name__` 的精确 TypeError 并验证手动补调后恢复可用；`set_name_second_different_name_raises_typeerror_and_keeps_first_name_bool=true` 捕获二次异名 `__set_name__` 的精确消息并核对 `.attrname` 仍是 `'first_name'`。

## 常见报错与排查对照

使用 `cached_property` 时最常见的六个坑与正确姿势：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把它当响应式 `@property` 用，源字段变了不手动清缓存 | 缓存后实例字典直接命中旧值，函数不再执行，永远不知道源字段已变 | 只缓存不变量；源字段变更时同步调用 `self.__dict__.pop('cached_attr', None)` 失效缓存，或改回普通 `@property` |
| 写 `del self.prop` 清缓存时没考虑从未访问过的情况 | 缓存还没生成时实例字典无此键，裸 `del` 抛 `AttributeError` | 用 `self.__dict__.pop("prop", None)` 做幂等缓存清理（也可写成 `if "prop" in self.__dict__: del self.prop`） |
| 在纯 `__slots__` 类上直接加 `@cached_property` | 实例没有 `__dict__`，首次访问抛 `TypeError`（无字典属性无法缓存） | 在 `__slots__` 中显式加入 `'__dict__'`，或改用普通方法配专用 slot 手动缓存 |
| 类定义后动态写 `Cls.attr = cached_property(fn)` 就以为能直接用 | 动态赋值不自动调用描述符的 `__set_name__`，`attrname` 未设置导致访问抛 `TypeError` | 紧跟调用 `Cls.attr.__set_name__(Cls, "attr")`；同一个描述符实例不要赋给两个不同名字 |
| 工厂函数里返回全局共享的可变列表/字典后直接修改它 | 缓存在实例字典里的是对象引用本身，修改返回对象等于修改缓存值，所有后续读取都会看到改动 | 若缓存内部基准数据不想被外部改脏，可在函数内返回不可变结构（如 `tuple`）或调用方按需 `copy()` |
| 依赖「首次访问工厂只跑一次」在多线程共享同一实例时做非幂等初始化 | Python 3.12+ `cached_property` 去掉了内部锁，多线程同时首访可能重复执行工厂函数 | 多线程使用前先在主线程访问一次预热缓存；非幂等资源初始化放 `__init__` 或加业务锁显式保护 |

## 进阶验证：描述符协议方法、`getattr_static` 前后变化、手动字典写读绕过与恢复、工厂异常重试、引用缓存与含 `__dict__` slots

进阶脚本通过 10 个布尔检查从描述符协议与 `__dict__` 操作层面交叉印证缓存机制，每一项断言都在本机 Python 3.13.10 沙盒独立验证且跨沙盒逐字稳定。

```python
import functools
import inspect


def make_counter_cls():
    calls = []

    class C:
        @functools.cached_property
        def val(self):
            calls.append(1)
            return 100 + len(calls)

    return C, calls


class SharedBase:
    @functools.cached_property
    def item(self):
        return object()


class SubInherit(SharedBase):
    pass


class BaseLabel:
    @functools.cached_property
    def item(self):
        return 'base_cp'


class SubPlain(BaseLabel):
    item = 'plain_const'


class SlotWithDict:
    __slots__ = ('__dict__',)

    @functools.cached_property
    def cp(self):
        return 'sd-ok'


def main():
    checks = {}
    C, calls = make_counter_cls()

    checks['cached_property_non_data_descriptor_protocol_methods_presence_bool'] = (
        hasattr(C.val, '__get__') and hasattr(C.val, '__set_name__') and not hasattr(C.val, '__set__')
    )

    obj0 = C()
    st_before = inspect.getattr_static(obj0, 'val')
    calls_after_static_before = len(calls)
    computed = obj0.val
    st_after = inspect.getattr_static(obj0, 'val')
    checks['getattr_static_sees_descriptor_before_cache_and_value_after_without_triggering_factory_bool'] = (
        st_before is C.__dict__['val'] and calls_after_static_before == 0
        and st_after == computed and len(calls) == 1
    )

    sb1, sb2 = SharedBase(), SubInherit()
    desc_same = inspect.getattr_static(SubInherit, 'item') is inspect.getattr_static(SharedBase, 'item')
    o1, o2 = sb1.item, sb2.item
    checks['inherited_shared_descriptor_caches_distinct_object_per_instance_bool'] = (
        desc_same and (o1 is not o2) and sb1.__dict__['item'] is o1 and sb2.__dict__['item'] is o2
    )

    obj_m = C()
    obj_m.__dict__['val'] = 555
    calls_before_m = len(calls)
    got_manual = obj_m.val
    calls_mid_m = len(calls)
    del obj_m.__dict__['val']
    got_after_del_m = obj_m.val
    checks['direct_dict_write_bypasses_factory_and_removing_key_restores_factory_bool'] = (
        got_manual == 555 and calls_mid_m == calls_before_m
        and got_after_del_m != 555 and len(calls) == calls_before_m + 1
    )

    sp_inst = SubPlain()
    checks['subclass_plain_value_attribute_shadows_base_cached_property_without_dict_cache_bool'] = (
        sp_inst.item == 'plain_const' and 'item' not in sp_inst.__dict__
    )

    retry_calls = []

    class FlakyHost:
        @functools.cached_property
        def retry_prop(self):
            retry_calls.append(1)
            if len(retry_calls) == 1:
                raise RuntimeError('compute failed once')
            return 'recovered'

    fl = FlakyHost()
    first_exc = None
    try:
        _ = fl.retry_prop
    except Exception as exc:
        first_exc = (type(exc).__name__, str(exc))
    key_absent_after_error = 'retry_prop' not in fl.__dict__
    second_val = fl.retry_prop
    checks['factory_exception_not_cached_and_next_access_retries_factory_successfully_bool'] = (
        first_exc == ('RuntimeError', 'compute failed once') and key_absent_after_error
        and second_val == 'recovered' and len(retry_calls) == 2
    )

    x1, x2 = C(), C()
    v1_first = x1.val
    v2_first = x2.val
    calls_before_del_one = len(calls)
    del x1.val
    v1_again = x1.val
    v2_still = x2.val
    checks['invalidating_one_instance_cache_leaves_other_instance_cache_untouched_bool'] = (
        v2_still == v2_first and len(calls) == calls_before_del_one + 1 and v1_again != v1_first
    )

    checks['descriptor_exposes_func_and_attrname_documented_attributes_bool'] = (
        C.val.func.__name__ == 'val' and C.val.attrname == 'val' and callable(C.val.func)
    )

    s_wd = SlotWithDict()
    checks['slots_class_explicitly_including_dunder_dict_supports_cached_property_bool'] = (
        hasattr(s_wd, '__dict__') and s_wd.cp == 'sd-ok' and s_wd.__dict__['cp'] == 'sd-ok'
    )

    list_calls = []

    class MutableHost:
        @functools.cached_property
        def bucket(self):
            list_calls.append(1)
            return []

    mh = MutableHost()
    l1 = mh.bucket
    l1.append('entry')
    l2 = mh.bucket
    checks['mutable_return_value_cached_by_reference_and_mutations_persist_without_recompute_bool'] = (
        l1 is l2 and l2 == ['entry'] and len(list_calls) == 1
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
cached_property_non_data_descriptor_protocol_methods_presence_bool=true
getattr_static_sees_descriptor_before_cache_and_value_after_without_triggering_factory_bool=true
inherited_shared_descriptor_caches_distinct_object_per_instance_bool=true
direct_dict_write_bypasses_factory_and_removing_key_restores_factory_bool=true
subclass_plain_value_attribute_shadows_base_cached_property_without_dict_cache_bool=true
factory_exception_not_cached_and_next_access_retries_factory_successfully_bool=true
invalidating_one_instance_cache_leaves_other_instance_cache_untouched_bool=true
descriptor_exposes_func_and_attrname_documented_attributes_bool=true
slots_class_explicitly_including_dunder_dict_supports_cached_property_bool=true
mutable_return_value_cached_by_reference_and_mutations_persist_without_recompute_bool=true
```

前三条验证协议本质与 `__dict__` 关系：`cached_property_non_data_descriptor_protocol_methods_presence_bool=true` 确认描述符有 `__get__` 和 `__set_name__` 但**没有** `__set__`（非数据描述符的铁证）；`getattr_static_sees_descriptor_before_cache_and_value_after_without_triggering_factory_bool=true` 验证 `inspect.getattr_static` 在未缓存时返回类字典描述符且不触发工厂（工厂计数保持 0），计算缓存后再查则返回实例字典里的计算值；`inherited_shared_descriptor_caches_distinct_object_per_instance_bool=true` 让工厂每次返回新 `object()`，验证基类与子类共享同一个类级描述符对象（`getattr_static` `is` 判定相等）但两个实例各自缓存了不同的对象实例。

第四、五条直接操作实例字典验证优先级规则：`direct_dict_write_bypasses_factory_and_removing_key_restores_factory_bool=true` 在未访问前手写 `obj.__dict__['val']` 写入 `555` 后读 `obj.val` 直接得 `555`（工厂未跑），删掉该字典键后再读则重新调用工厂得到新计算值；`subclass_plain_value_attribute_shadows_base_cached_property_without_dict_cache_bool=true` 确认子类用普通字符串常量覆盖基类 `cached_property` 时读取得常量且实例字典里依然无该键。

第六、七条验证异常与实例隔离边界：`factory_exception_not_cached_and_next_access_retries_factory_successfully_bool=true` 构造第一次抛 `RuntimeError('compute failed once')`、第二次返回 `'recovered'` 的工厂，确认第一次报错后实例字典**没有**残留键，第二次访问重试成功且总调用次数为 2；`invalidating_one_instance_cache_leaves_other_instance_cache_untouched_bool=true` 验证 `del x1.val` 重算只让工厂多跑一次，而 `x2` 的缓存值原封不动未重算。

最后三条覆盖公开属性、slots 解决方案和可变对象引用：`descriptor_exposes_func_and_attrname_documented_attributes_bool=true` 核对描述符的 `.func` 指向原方法且 `.attrname` 正确；`slots_class_explicitly_including_dunder_dict_supports_cached_property_bool=true` 验证 `__slots__` 中显式加入 `'__dict__'` 类实例既有 `__dict__` 又能正常缓存 `cached_property`；`mutable_return_value_cached_by_reference_and_mutations_persist_without_recompute_bool=true` 确认返回的列表被外部 append 后再次读取仍是同一列表对象（`is` 为 True）且修改保留、工厂未重跑。

## 注意事项与适用边界

- 本文实测基于 Python 3.13.10（`cached_property` 为 Python 3.12 起移除内部锁后的无锁实现）；在 Python 3.11 及更早版本其内部锁和个别错误消息文案可能不同，升级版本时可重点回归 `__set_name__` 重复调用与多线程首访场景。
- 不要对 `async def` 协程方法直接使用标准 `cached_property`——第一次访问缓存下来的会是一个协程对象（coroutine），它只能被 await 一次，第二次读取会报协程已等待错误；异步场景用显式的异步缓存封装或缓存已 await 的结果值。
- 实例本身若重写了 `__setattr__` 或 `__delattr__` 拦截字典写入/删除，赋值覆盖和 `del` 的实际效果会受自定义逻辑影响；而 `cached_property.__get__` 内部写实例字典依赖底层属性设置机制，自定义拦截类建议实测确认。
- 单元测试里为验证「工厂只调了一次」用闭包计数器断言调用次数非常方便（如本文示例），但线上业务代码不要把计数器或副作用放进被缓存的函数里——缓存未命中才执行的特性意味着副作用不保证每次属性读取都发生。

