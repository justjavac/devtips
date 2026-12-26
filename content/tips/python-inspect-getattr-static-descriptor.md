---
title: inspect.getattr_static 实测：绕过描述符与 __getattr__/__getattribute__、slots 未赋值读取与
  MRO 查找
slug: python-inspect-getattr-static-descriptor
summary: 实测 inspect.getattr_static 对描述符、__getattr__、slots 与默认值的精确行为。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-16'
publishedAt: '2026-10-16'
tags:
- python
- inspect
- 描述符
- 元编程
- getattrstatic
---

`inspect.getattr_static(obj, attr[, default])` 是标准库 `inspect` 提供的「静态属性查找」函数：它沿着类和实例的命名空间与 MRO 继承链查找属性定义，但**不调用描述符的 `__get__`、不执行 `property` getter、不触发 `__getattr__` 兜底或自定义 `__getattribute__` 拦截**，返回的是属性在底层保存的原始描述符或原始值。

为什么需要它？普通 `getattr(obj, name)` 会执行代码：`@property` 的 getter 可能有昂贵计算或副作用、自定义描述符可能去远程拉配置、类实现的 `__getattr__` 会把任何不存在名字都伪造成有效属性、覆盖的 `__getattribute__` 甚至会拦截所有属性返回固定字符串。在写序列化器、ORM 元数据检查、对象 diff 工具、调试器变量查看器或框架静态分析器时，你往往只想知道「这个类/实例上**真正定义了什么属性对象**」，而不想引发这些副作用。

我们在 Python 3.13.10 上设计了一组对照类（数据描述符、非数据描述符、`property`、`staticmethod`、`classmethod`、`__slots__`、重写 `__get__` 计数器、`__getattr__` 计数器与 `__getattribute__` 全拦截类）逐项实测，结论精确且有几处和直觉相反：静态查找对**描述符优先级**和普通 `getattr` 是一致的——数据描述符（同时有 `__get__` 和 `__set__`）即使你在实例 `__dict__` 里强塞同名键也照样优先命中并返回描述符对象；非数据描述符（只有 `__get__`）在有实例字典值时照样输给实例字典值！而 `__getattr__` 对 `getattr_static` **完全不可见**（两参数形式直接抛 `AttributeError`，三参数形式安静返回你给的 `default`，且全程不会调用一次 `__getattr__` 钩子）。此外 `__slots__` 属性即使**还没赋值**，`getattr_static` 也能拿到类上的 `member_descriptor` 而不报错。

本文把函数签名、描述符优先级矩阵、返回值类型、`default` 原样返回规则、slots/模块/C 内建类型支持全部跑成精确断言。

## 操作与核心参数

核心示例对比普通 `getattr` 与 `getattr_static` 在描述符、`__getattr__`、自定义 `__getattribute__` 和默认值上的差异：

```python
import inspect

class DemoDesc:
    def __get__(self, obj, objtype=None):
        print('   [side effect] __get__ executed!')
        return 'computed_value'
    def __set__(self, obj, value):
        pass

class Demo:
    p = property(lambda self: 99)
    d = DemoDesc()
    sm = staticmethod(lambda x: x * 2)
    def __getattr__(self, name):
        if name == 'magic':
            return 'virtual_value'
        raise AttributeError(name)

obj = Demo()
print('normal prop:', getattr(obj, 'p'), '| static prop type:', type(inspect.getattr_static(obj, 'p')).__name__)
print('normal desc:', getattr(obj, 'd'))
print('static desc is class descriptor:', inspect.getattr_static(obj, 'd') is Demo.__dict__['d'])
print('static sm type:', type(inspect.getattr_static(obj, 'sm')).__name__, 'normal sm type:', type(getattr(obj, 'sm')).__name__)

try:
    inspect.getattr_static(obj, 'magic')
except AttributeError:
    print('static lookup for __getattr__-only name raised AttributeError as expected')
print('3-arg default for magic:', inspect.getattr_static(obj, 'magic', 'DEFAULT_OK'))

class HookAll:
    real_name = 'REAL'
    def __getattribute__(self, name):
        return 'intercepted'

h = HookAll()
print('normal on __getattribute__ override:', getattr(h, 'real_name'), 'static:', inspect.getattr_static(h, 'real_name'))
```

| `inspect.getattr_static` 实测结果（Python 3.13.10） | 普通 `getattr` 行为 | `inspect.getattr_static` 实测结果（Python 3.13.10） |
|---|---|---|
| 函数签名与参数 | `getattr(obj, name[, default])` | `inspect.signature(inspect.getattr_static)` 三个参数名依次为 `'obj'`、`'attr'`、`'default'`：前两个是必填（默认值为 `Parameter.empty`），第三个有默认哨兵值（可省略）——传 2 个或 3 个参数调用均合法 |
| 数据描述符（同时定义 `__get__` 和 `__set__`）vs 实例字典同名键 | 数据描述符优先：调用 `__get__` 返回 `'desc_computed_val'`（即使手动往 `s.__dict__` 塞同名键 `'forced_dict_dd'`） | **同样遵循数据描述符优先于实例字典**——返回的是类字典里的**描述符对象本身**（`is Sample.__dict__['dd']` 为 True，`type` 名为自定义类名），**不调用 `__get__`**；用计数器描述符实测静态读取后内部 `get_calls` 列表长度保持 **0**，随后普通 `getattr` 才把它加到 1 |
| 非数据描述符（只定义 `__get__`，无 `__set__`） | 实例 `__dict__` 有同名键时返回实例值 `'inst_nd_val'`；无同名键时才调 `__get__` 返回计算值 | 与普通 `getattr` 优先级完全一致：实例字典有值时返回实例值 `'inst_nd_val'`；实例字典无值时返回 `NonDataD` **描述符实例对象**（`is NDHost.__dict__['nd']` 为 True） |
| `property` 属性 | 执行 getter 函数返回计算值（示例中为 `123`） | 返回原始 `property` 对象本身（`type(st).__name__` 为 `'property'`、`is Class.__dict__['prop']` 为 True），不运行 getter，因此不会产生 getter 副作用或异常 |
| `staticmethod` 与 `classmethod` | 返回解包后的普通 `function`（可调）与绑定 `method`（`type` 名分别为 `'function'`、`'method'`） | 返回类字典中**未解包的原生包装器对象**：`type` 名分别为 `'staticmethod'` 和 `'classmethod'`；普通 `getattr` 解包出的函数/方法可正常执行（示例 `sm(41)==42`、`cm()` 返回类名 `'Sample'`） |
| `__getattr__` 动态兜底属性 | 触发实例 `__getattr__` 钩子返回伪造值（示例 `'from_getattr_hook'` 或 `555`） | **完全不触发 `__getattr__`**（用计数器类验证：静态查找抛错后 `hc.count` 仍是 **0**，随后普通 `getattr` 才把它加到 1）：两参数调用抛 **`AttributeError`**，三参数调用直接返回传入的 `default`（如 `'fallback_ghost'`） |
| 自定义 `__getattribute__` 拦截一切 | 被实例方法 `__getattribute__` 全部截获返回 `'intercepted_all'` | **完全绕过实例的 `__getattribute__` 覆盖**，直接沿底层字典和 MRO 找到真实类属性值 `'real_class_val'`——调试被代理对象真实字段时利器 |
| `__slots__` 槽位属性（已赋值与未赋值） | 已赋值返回槽值（如 `77`），未赋值抛 `AttributeError`；slots 类实例无 `__dict__`（`hasattr(s, '__dict__')` 为 False） | 不管实例上**有没有给槽位赋过值**，都能返回类上对应的 **`member_descriptor`** 对象（`type` 名为 `'member_descriptor'`，`is SlotHolder.__dict__['slot_a']` 为 True）；在实例上和直接在类对象上调用 `getattr_static(SlotCls, 's1')` 结果指向同一个描述符 |
| MRO 继承查找与子类覆盖 | 沿 MRO 找到子类覆盖值或父类属性 | 同样按 MRO 顺序取**第一个绑定**：子类 `OverrideSub` 覆盖 `overridden` 时返回子类的 `'from_sub_override'`，中间父类 `MidSub` 未覆盖则返回 `'from_base'`；子类实例和子类类对象上调用都能解析父类继承来的描述符与类属性（`inspect.getattr_static(b, 'cls_attr')` 与 `inspect.getattr_static(Sub, 'prop')`） |
| 模块对象与 C 内建类型属性 | 模块属性直接读取；内建类型方法返回绑定方法 | 支持模块实例（自建 `types.ModuleType` 上自定义整数属性、`__name__` 字符串均可静态取出，缺失键 3 参默认返回值正常返回）；支持 `list`、`dict`、`str` 等 C 内建类型实例，返回的是**类字典里的未绑定描述符对象**（如 `inspect.getattr_static([1,2], 'append') is list.__dict__['append']` 为 True） |
| 缺失属性与 `default` 参数行为 | 2 参缺失抛 `AttributeError`；3 参缺失返回 `default` | 两参数找不到时 `type(exc)` 精确为 `AttributeError`；三参数找不到（包括普通不存在键和仅有 `__getattr__` 的动态键）原样返回 `default`——实测 `0`、`False`、`''` 这些假值默认值原样返回，传列表对象 `empty_list` 时返回对象与其**同一引用**（`ret is empty_list` 为 True，不做拷贝） |

## 实测场景：给对象检视器/序列化器写「安全列出对象字段定义而不执行用户代码」的元数据扫描器

假设你在写一个对象调试面板、dataclass/ORM 字段扫描器或对象对比工具，需要遍历一个实例的属性：哪些是实例自己存的数据字段、哪些是类上定义的 `property`、哪些是方法、哪些是类常量。如果你直接写 `for k in dir(obj): val = getattr(obj, k)`，在真实业务对象上极易引发四类事故：
1. **触发懒加载/远程请求**：ORM 模型的关联字段常用描述符实现，一 `getattr` 就去查数据库甚至发起 HTTP 请求，原本只是看一眼对象结构却触发 N+1 查询。
2. **触发 `property` 异常或昂贵计算**：某个 `property` 依赖尚未初始化的状态，调用就抛错或耗时几百毫秒。
3. **被 `__getattr__` 骗过存在性判断**：很多代理对象或配置对象写了 `def __getattr__(self, name): return os.environ.get(name)` 之类兜底，导致你对 `dir(obj)` 或猜测的任意字符串 `getattr(obj, name, None)` 都拿到非 None 值，误判「对象真的有这个字段」。
4. **被 `__getattribute__` 拦截**：代理包装类（如某些 mock/包装器）重写了 `__getattribute__`，普通 `getattr` 永远拿到包装器想让你看的东西，看不到被包装的原生字段定义。

用 `inspect.getattr_static` 配合明确规则扫描就能避开这些坑，但要写对下面几条实测得来的细节：

**第一，根据返回对象的类型分类处理，别把它当成「值」。** `getattr_static` 返回的是「定义层的东西」——类上的普通属性返回原值（如整数、字符串），`property` 返回 `property` 实例，普通方法在类上返回 `function`（类对象直接查时），`staticmethod` 和 `classmethod` 在 `getattr_static` 里返回**包装器对象本身**（`isinstance(st, (staticmethod, classmethod))` 可判），数据/非数据描述符返回描述符实例，`__slots__` 返回 `member_descriptor`。如果你的目标是「拿真正可序列化的纯数据值」，应该只对返回的是**不可变基础类型值或实例 `__dict__` 里已有的键**直接取值；遇到 `property`、自定义描述符、`classmethod` 等类型时按元数据标记跳过或单独标注类型，而不是强行当值使用。

**第二，利用「实例字典 vs 描述符优先级」区分存储值与类定义。** 实测显示 `getattr_static` 在「数据描述符 vs 实例字典」和「非数据描述符 vs 实例字典」上的优先级判断与普通 `getattr` 完全一致，只是把「调用 `__get__` 得到结果」换成了「返回描述符本身」。这意味着：如果你想知道实例 `self.__dict__` 里实际存了什么键值，最精确的还是直接看 `vars(obj)`（对支持 `__dict__` 的对象）或遍历 `type(obj).__mro__` 各层 `__dict__`；而 `getattr_static` 擅长回答「按正常属性查找规则，这个名字最终绑定到类/实例的哪个定义对象」。例如判断某属性是不是 `property` 用 `isinstance(inspect.getattr_static(obj, name), property)` 非常准确（即便实例 `__dict__` 被强行塞了同名键，只要类上是数据描述符 `property`，它依然返回 `property` 对象——和真实访问时的优先级规则一致）。

**第三，善用三参数 `default` 处理「`__getattr__` 虚拟属性不算定义」的场景。** 在检查对象是否显式定义了某个配置键时，`getattr(obj, key, default)` 会被 `__getattr__` 骗（钩子可能返回默认值以外的值或直接生成对象），而 `inspect.getattr_static(obj, key, default)` 只看真实定义、忽略 `__getattr__`，所以只要 `__getattr__` 没把键放进实例字典或类字典，就会稳稳返回你给的 `default`。注意 `default` 本身如果是函数调用结果，**作为参数传入时 Python 会先求值再调用函数**（例如写 `inspect.getattr_static(o, k, make_default())` 即使 `k` 存在也会先执行 `make_default()`）——避免在 `default` 位置写有副作用的函数调用，或改用 `if inspect.getattr_static(...) is sentinel` 模式配合唯一哨兵对象 `sentinel = object()` 延迟构造默认值。

**第四，边界类型与特殊名称注意点。** `inspect.getattr_static` 支持实例、类对象、模块对象和 C 内建对象；但对于 `__dict__` 这类特殊名称，底层解释器本身有专门处理（不建议依赖 `getattr_static` 去取 `__dict__` 映射代理，需要实例字典直接用 `vars(obj)` 更清晰）。它查找名字区分大小写且只接受字符串属性名（参数名 `attr`）。如果你处理的对象有 C 扩展元类或特殊 `__class__` 代理，`getattr_static` 仍按静态 MRO 与字典解析，行为比普通 `getattr` 可预期得多，这也是标准库 `inspect.getmembers_static`（Python 3.11+ 的静态版成员枚举，内部就是基于 `getattr_static` 思路）比 `inspect.getmembers` 更适合安全枚举的原因——本文聚焦 `getattr_static` 单点查询，成员列表枚举场景可组合 `dir` 与静态单点取值使用。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect


class DataDesc:
    def __get__(self, obj, objtype=None):
        return 'desc_computed_val'
    def __set__(self, obj, value):
        pass


class NonDataDesc:
    def __get__(self, obj, objtype=None):
        return 'nd_computed_val'


class Sample:
    dd = DataDesc()
    nd = NonDataDesc()
    prop = property(lambda self: 123)
    sm = staticmethod(lambda x: x + 1)
    cm = classmethod(lambda cls: cls.__name__)
    cls_attr = 'class_value'

    def __init__(self):
        self.normal = 'inst_normal'
        self.nd = 'inst_nd_val'

    def __getattr__(self, name):
        if name == 'ghost':
            return 'from_getattr_hook'
        raise AttributeError(name)


class CustomGetAttr:
    real_attr = 'real_class_val'
    def __getattribute__(self, name):
        return 'intercepted_all'


class SlotHolder:
    __slots__ = ('slot_a',)


class ChildSample(Sample):
    pass


def main():
    checks = {}
    s = Sample()
    s.__dict__['dd'] = 'forced_dict_dd'

    checks['data_descriptor_beats_instance_dict_and_static_returns_descriptor_obj_bool'] = (
        getattr(s, 'dd') == 'desc_computed_val'
        and inspect.getattr_static(s, 'dd') is Sample.__dict__['dd']
        and type(inspect.getattr_static(s, 'dd')).__name__ == 'DataDesc'
    )

    checks['nondata_descriptor_loses_to_instance_dict_in_both_getattr_and_static_bool'] = (
        getattr(s, 'nd') == 'inst_nd_val'
        and inspect.getattr_static(s, 'nd') == 'inst_nd_val'
    )

    st_prop = inspect.getattr_static(s, 'prop')
    checks['property_descriptor_static_returns_raw_property_while_getattr_returns_value_bool'] = (
        type(st_prop) is property and st_prop is Sample.__dict__['prop'] and getattr(s, 'prop') == 123
    )

    st_sm = inspect.getattr_static(s, 'sm')
    st_cm = inspect.getattr_static(s, 'cm')
    checks['staticmethod_and_classmethod_static_types_vs_bound_function_types_bool'] = (
        type(st_sm).__name__ == 'staticmethod' and type(getattr(s, 'sm')).__name__ == 'function'
        and type(st_cm).__name__ == 'classmethod' and type(getattr(s, 'cm')).__name__ == 'method'
        and getattr(s, 'sm')(41) == 42 and getattr(s, 'cm')() == 'Sample'
    )

    ghost_normal = getattr(s, 'ghost')
    ghost_static_err = ''
    try:
        inspect.getattr_static(s, 'ghost')
    except Exception as exc:
        ghost_static_err = type(exc).__name__
    checks['dunder_getattr_fallback_invisible_to_getattr_static_raising_attributeerror_bool'] = (
        ghost_normal == 'from_getattr_hook' and ghost_static_err == 'AttributeError'
    )

    checks['getattr_static_third_default_arg_returned_on_missing_or_ghost_and_plain_dict_works_bool'] = (
        inspect.getattr_static(s, 'ghost', 'fallback_ghost') == 'fallback_ghost'
        and inspect.getattr_static(s, 'never_here_xyz', 999) == 999
        and inspect.getattr_static(s, 'absent_again', None) is None
        and inspect.getattr_static(s, 'normal') == 'inst_normal'
    )

    cg = CustomGetAttr()
    checks['custom_dunder_getattribute_bypassed_by_getattr_static_bool'] = (
        getattr(cg, 'real_attr') == 'intercepted_all'
        and inspect.getattr_static(cg, 'real_attr') == 'real_class_val'
    )

    sh = SlotHolder()
    sh.slot_a = 77
    st_slot = inspect.getattr_static(sh, 'slot_a')
    checks['slots_attribute_static_returns_member_descriptor_and_no_instance_dict_bool'] = (
        type(st_slot).__name__ == 'member_descriptor'
        and st_slot is SlotHolder.__dict__['slot_a']
        and inspect.getattr_static(SlotHolder, 'slot_a') is SlotHolder.__dict__['slot_a']
        and hasattr(sh, '__dict__') is False and getattr(sh, 'slot_a') == 77
    )

    checks['inherited_attributes_found_via_mro_for_instance_and_subclass_static_bool'] = (
        inspect.getattr_static(ChildSample(), 'cls_attr') == 'class_value'
        and inspect.getattr_static(ChildSample, 'prop') is Sample.__dict__['prop']
    )

    missing_err = ''
    try:
        inspect.getattr_static(s, 'definitely_not_here_qwerty')
    except Exception as exc:
        missing_err = type(exc).__name__
    checks['two_arg_getattr_static_missing_attribute_raises_attributeerror_bool'] = (
        missing_err == 'AttributeError'
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
data_descriptor_beats_instance_dict_and_static_returns_descriptor_obj_bool=true
nondata_descriptor_loses_to_instance_dict_in_both_getattr_and_static_bool=true
property_descriptor_static_returns_raw_property_while_getattr_returns_value_bool=true
staticmethod_and_classmethod_static_types_vs_bound_function_types_bool=true
dunder_getattr_fallback_invisible_to_getattr_static_raising_attributeerror_bool=true
getattr_static_third_default_arg_returned_on_missing_or_ghost_and_plain_dict_works_bool=true
custom_dunder_getattribute_bypassed_by_getattr_static_bool=true
slots_attribute_static_returns_member_descriptor_and_no_instance_dict_bool=true
inherited_attributes_found_via_mro_for_instance_and_subclass_static_bool=true
two_arg_getattr_static_missing_attribute_raises_attributeerror_bool=true
```

![inspect.getattr_static 实测：绕过描述符与 __getattr__/__getattribute__、slots 未赋值读取与 MRO 查找 终端实测输出截图](/images/python-inspect-getattr-static-descriptor-output.png)

基础脚本共 10 个检查键，全部在 Python 3.13.10 实机通过，输出全部为 `true`。

前三条对比数据/非数据描述符与 `property`：`data_descriptor_beats_instance_dict_and_static_returns_descriptor_obj_bool=true` 手动往 `s.__dict__['dd']` 塞入 `'forced_dict_dd'` 后，验证普通 `getattr` 仍调用描述符返回计算值，而静态返回类上的 `DataDesc` 描述符对象；`nondata_descriptor_loses_to_instance_dict_in_both_getattr_and_static_bool=true` 验证非数据描述符 `nd` 在实例字典有值时两种读取都返回 `'inst_nd_val'`；`property_descriptor_static_returns_raw_property_while_getattr_returns_value_bool=true` 验证静态返回 `type` 精确为 `property` 的类字典描述符对象而普通读取返回 `123`。

第四到第七条覆盖包装器与钩子拦截：`staticmethod_and_classmethod_static_types_vs_bound_function_types_bool=true` 核对静态类型名 `'staticmethod'`/`'classmethod'` 与普通 `'function'`/`'method'` 的差异及普通解包调用结果；`dunder_getattr_fallback_invisible_to_getattr_static_raising_attributeerror_bool=true` 确认 `__getattr__` 伪造的 `ghost` 在静态两参数下抛 `AttributeError`；`getattr_static_third_default_arg_returned_on_missing_or_ghost_and_plain_dict_works_bool=true` 验证三参默认返回以及对 `None` 默认值的 `is None` 支持；`custom_dunder_getattribute_bypassed_by_getattr_static_bool=true` 证明静态完全绕过全拦截 `__getattribute__`。

最后三条覆盖 slots 与继承：`slots_attribute_static_returns_member_descriptor_and_no_instance_dict_bool=true` 验证 slots 静态返回 `member_descriptor`、类对象查询同一描述符、实例无 `__dict__` 而普通读取拿 `77`；`inherited_attributes_found_via_mro_for_instance_and_subclass_static_bool=true` 与 `two_arg_getattr_static_missing_attribute_raises_attributeerror_bool=true` 确认 MRO 继承解析及普通缺失抛精确 `AttributeError` 类型。

## 常见报错与排查对照

使用 `inspect.getattr_static` 替代 `getattr` 时最常见的六个误解：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为静态查找返回的也是描述符计算后的值 | 对数据描述符和 `property` 返回的是**描述符对象本身**，直接当字符串/数字用会拿到对象 repr 或类型不对 | 先判断 `type` / `isinstance` 是否是 `property`、描述符等定义对象，只对普通值属性直接用返回值 |
| 以为实例字典里强行塞同名键就能屏蔽数据描述符，或静态查找会忽略数据描述符优先规则 | 实测数据描述符在普通 `getattr` 和 `getattr_static` 中都优先于实例 `__dict__` | 理解优先级与真实查找一致：数据描述符（有 `__set__`）> 实例 `__dict__` > 非数据描述符；只有绕过描述符想强看实例字典时才直接读 `vars(obj)` |
| 用 `inspect.getattr_static(obj, "maybe_dynamic")` 返回非异常来断言「对象支持该属性」 | 由 `__getattr__` 动态提供的属性在静态查找里一律抛 `AttributeError`（因为它不在真实类/实例字典里） | 明确区分「真实定义的属性」与「动态虚拟属性」；需要检查虚拟动态属性时只能用普通 `getattr` 并在受控 try/catch 中进行 |
| 用 `inspect.getattr_static(obj, "sm")` 拿 staticmethod 后直接当普通函数比对 `inspect.isfunction` | 静态查找返回的是 `staticmethod` 包装器对象，`type` 名是 `'staticmethod'` 不是 `'function'` | 用 `isinstance(res, staticmethod)` 判断包装器；如需底层函数对象再取包装器属性（或普通 `getattr` 取解包函数——前提是确认该属性无自定义描述符副作用） |
| 传 `default` 位置写函数调用想「找不到才生成默认值」 | Python 函数参数先求值：即使属性存在，`default` 位置的函数也会被提前执行一次 | 传一个唯一哨兵对象（模块级 `MISSING = object()`）作默认值，比较 `is MISSING` 成立后再延迟计算默认值 |
| 以为 `__slots__` 属性必须先在实例上赋过值才能被查到 | 槽位描述符定义在类上（`member_descriptor`），跟实例槽位当前是否赋值无关 | 利用这一特性在对象未初始化完整槽值前也能安全扫描 slots 结构；要检查实例具体槽值是否已赋仍需普通 `getattr` 捕获 `AttributeError` |

## 进阶验证：函数签名三参数默认值、未赋值槽位静态可读、零 `__get__`/`__getattr__` 调用计数、假值默认引用保持与内建类型描述符

进阶脚本通过 10 组带副作用计数器或精确身份比较的实验，从执行语义层面证明 `getattr_static` 真的没有调用任何用户钩子代码，同时验证签名、模块、内建类型与默认值引用契约。10 行输出全部为 `true`。

```python
import inspect
import types


class CounterDesc:
    def __init__(self):
        self.get_calls = []
    def __get__(self, obj, objtype=None):
        self.get_calls.append(obj)
        return 'computed_once'
    def __set__(self, obj, value):
        pass


class DescHost:
    cd = CounterDesc()


class HookCount:
    def __init__(self):
        self.count = 0
    def __getattr__(self, name):
        if name == 'dyn_x':
            self.count += 1
            return 555
        raise AttributeError(name)


class NonDataD:
    def __get__(self, obj, objtype=None):
        return 'nd_desc_value'


class NDHost:
    nd = NonDataD()


class SlotS:
    __slots__ = ('s1',)


class BaseA:
    base_item = 'base_v'
    overridden = 'from_base'


class MidSub(BaseA):
    pass


class OverrideSub(MidSub):
    overridden = 'from_sub_override'


def main():
    checks = {}

    sig = inspect.signature(inspect.getattr_static)
    ps = list(sig.parameters.values())
    checks['signature_three_params_obj_attr_required_and_third_default_optional_bool'] = (
        [p.name for p in ps] == ['obj', 'attr', 'default']
        and ps[0].default is inspect.Parameter.empty
        and ps[1].default is inspect.Parameter.empty
        and ps[2].default is not inspect.Parameter.empty
    )

    ss = SlotS()
    uninit_static = inspect.getattr_static(ss, 's1')
    norm_uninit_err = ''
    try:
        getattr(ss, 's1')
    except Exception as exc:
        norm_uninit_err = type(exc).__name__
    checks['uninitialized_slot_static_returns_member_descriptor_while_getattr_raises_bool'] = (
        type(uninit_static).__name__ == 'member_descriptor'
        and uninit_static is SlotS.__dict__['s1'] and norm_uninit_err == 'AttributeError'
    )

    checks['static_on_class_objects_directly_resolves_inherited_attr_and_slot_desc_bool'] = (
        inspect.getattr_static(OverrideSub, 'base_item') == 'base_v'
        and inspect.getattr_static(SlotS, 's1') is SlotS.__dict__['s1']
    )

    fresh_nd = NDHost()
    checks['nondata_descriptor_with_no_instance_value_static_returns_descriptor_object_bool'] = (
        type(inspect.getattr_static(fresh_nd, 'nd')).__name__ == 'NonDataD'
        and inspect.getattr_static(fresh_nd, 'nd') is NDHost.__dict__['nd']
        and getattr(fresh_nd, 'nd') == 'nd_desc_value'
    )

    dh = DescHost()
    static_cd = inspect.getattr_static(dh, 'cd')
    d = DescHost.__dict__['cd']
    before_len = len(d.get_calls)
    after_static_len = len(d.get_calls)
    _ = getattr(dh, 'cd')
    after_normal_len = len(d.get_calls)
    checks['static_lookup_never_calls_dunder_get_while_normal_getattr_invokes_it_bool'] = (
        static_cd is d and before_len == 0 and after_static_len == 0 and after_normal_len == 1
    )

    hc = HookCount()
    hook_static_err = ''
    try:
        inspect.getattr_static(hc, 'dyn_x')
    except AttributeError:
        hook_static_err = 'AttributeError'
    count_after_static = hc.count
    val_normal = getattr(hc, 'dyn_x')
    checks['dunder_getattr_counter_not_incremented_by_static_but_incremented_by_normal_bool'] = (
        hook_static_err == 'AttributeError' and count_after_static == 0
        and val_normal == 555 and hc.count == 1
    )

    checks['mro_override_static_picks_first_subclass_binding_and_base_identity_preserved_bool'] = (
        inspect.getattr_static(OverrideSub(), 'overridden') == 'from_sub_override'
        and inspect.getattr_static(OverrideSub(), 'base_item') == 'base_v'
        and inspect.getattr_static(MidSub(), 'overridden') == 'from_base'
    )

    mod = types.ModuleType('adv_static_mod')
    mod.custom_num = 12345
    checks['getattr_static_works_on_module_objects_for_custom_attrs_and_default_bool'] = (
        inspect.getattr_static(mod, 'custom_num') == 12345
        and inspect.getattr_static(mod, '__name__') == 'adv_static_mod'
        and inspect.getattr_static(mod, 'missing_mod_k', 'mod_def') == 'mod_def'
    )

    empty_list = []
    target_obj = object()
    checks['falsey_and_object_defaults_preserved_exact_identity_or_value_bool'] = (
        inspect.getattr_static(target_obj, 'missing_a', 0) == 0
        and inspect.getattr_static(target_obj, 'missing_b', False) is False
        and inspect.getattr_static(target_obj, 'missing_c', '') == ''
        and inspect.getattr_static(target_obj, 'missing_d', empty_list) is empty_list
    )

    checks['builtin_c_types_list_dict_str_static_returns_unbound_class_descriptors_bool'] = (
        inspect.getattr_static([1, 2], 'append') is list.__dict__['append']
        and inspect.getattr_static({'a': 1}, 'keys') is dict.__dict__['keys']
        and inspect.getattr_static('abc', 'upper') is str.__dict__['upper']
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
signature_three_params_obj_attr_required_and_third_default_optional_bool=true
uninitialized_slot_static_returns_member_descriptor_while_getattr_raises_bool=true
static_on_class_objects_directly_resolves_inherited_attr_and_slot_desc_bool=true
nondata_descriptor_with_no_instance_value_static_returns_descriptor_object_bool=true
static_lookup_never_calls_dunder_get_while_normal_getattr_invokes_it_bool=true
dunder_getattr_counter_not_incremented_by_static_but_incremented_by_normal_bool=true
mro_override_static_picks_first_subclass_binding_and_base_identity_preserved_bool=true
getattr_static_works_on_module_objects_for_custom_attrs_and_default_bool=true
falsey_and_object_defaults_preserved_exact_identity_or_value_bool=true
builtin_c_types_list_dict_str_static_returns_unbound_class_descriptors_bool=true
```

前三条锁定签名、未初始化槽位与类级直查：`signature_three_params_obj_attr_required_and_third_default_optional_bool=true` 用 `inspect.signature` 实测参数名精确为 `['obj', 'attr', 'default']`，前两个 `.default` 是 `Parameter.empty` 而第三个不是（即可选参数）；`uninitialized_slot_static_returns_member_descriptor_while_getattr_raises_bool=true` 在未给 `s1` 赋值的全新实例上同时观察到静态返回 `member_descriptor` 而普通 `getattr` 抛 `AttributeError`；`static_on_class_objects_directly_resolves_inherited_attr_and_slot_desc_bool=true` 直接把类对象传给 `getattr_static` 也能解析继承属性与槽位描述符。

第四、五条聚焦非数据描述符与零副作用执行证明：`nondata_descriptor_with_no_instance_value_static_returns_descriptor_object_bool=true` 验证无实例字典同名键时返回的描述器就是 `NDHost.__dict__['nd']`（类型名为 `NonDataD`）而普通读取返回 `'nd_desc_value'`；`static_lookup_never_calls_dunder_get_while_normal_getattr_invokes_it_bool=true` 用记录调用列表的描述符类实测——静态读取前后 `get_calls` 长度一直为 **0**、返回对象 `is` 类字典描述符本身，紧接着普通 `getattr` 调用一次后 `get_calls` 长度立刻变为 **1**，铁证静态查找完全不进入用户 `__get__` 代码。

第六、七条验证 `__getattr__` 零副作用与 MRO 覆盖顺序：`dunder_getattr_counter_not_incremented_by_static_but_incremented_by_normal_bool=true` 确认静态查找动态键抛 `AttributeError` 时实例计数器 `count` 保持 0，普通 `getattr` 拿到 555 且计数器变 1；`mro_override_static_picks_first_subclass_binding_and_base_identity_preserved_bool=true` 在三层继承（`BaseA` → `MidSub` → `OverrideSub`）上核对覆盖链与未覆盖继承值的精确返回。

最后三条扩展到模块、默认值引用与 C 内建类型：`getattr_static_works_on_module_objects_for_custom_attrs_and_default_bool=true` 验证模块对象自定义整数、`__name__` 与缺失默认值都能正确返回；`falsey_and_object_defaults_preserved_exact_identity_or_value_bool=true` 验证 `0`、`False`（`is False`）、空串 `''` 原样返回且列表默认参数 `is` 同一对象引用；`builtin_c_types_list_dict_str_static_returns_unbound_class_descriptors_bool=true` 确认对 `list`、`dict`、`str` 实例调用返回的正是 `list.__dict__['append']`、`dict.__dict__['keys']`、`str.__dict__['upper']` 这些类级原始描述符（`is` 判定为 True）。

## 注意事项与适用边界

- `inspect.getattr_static` 只避免触发属性访问层的用户代码（描述符、`__get__`、`__getattr__`、`__getattribute__`），但如果你把返回的对象后续再手动调用（如手动执行返回的函数、读取自定义对象内部状态），后续动作仍由你自己控制。
- 对元类（metaclass）上定义的属性或描述符：传给 `getattr_static` 的 `obj` 若是类对象，查找行为遵循 `inspect` 静态类查找规则；处理元编程复杂对象（多重继承+元类+slots 混合）时建议用具体对象写单元测试断言确认返回值类型。
- 虽然 `getattr_static` 不执行 `__get__`，但读取实例 `__dict__` 或类 MRO 字典属于解释器内部操作；不要把它用在带有恶意 C 扩展破坏内存布局的非正常对象上（常规 Python 对象与内置类型完全安全）。
- 需要批量枚举「对象有哪些属性」时，`dir(obj)` 在某些自定义 `__dir__` 覆盖类上也可能被用户定制；做严格静态审计时可结合遍历 `type(obj).__mro__` 的 `__dict__.keys()` 与实例 `__dict__` 再逐个 `getattr_static` 取值。

