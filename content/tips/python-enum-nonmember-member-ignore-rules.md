---
title: nonmember、member 与 _ignore_：枚举类体收集规则实测
slug: python-enum-nonmember-member-ignore-rules
summary: 普通常量默认成成员、函数默认不成成员；nonmember 留属性删成员资格，_ignore_ 连属性一起删。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-16'
publishedAt: '2026-08-16'
tags:
- python
- enum
- stdlib
- metaclass
---

在 Python 标准库 enum 的类体构造阶段，普通常量与函数默认可调用对象的归宿完全不同，nonmember、member 与 _ignore_ 分别负责保留普通属性、强制收录成员和彻底删除名字这三件事。

很多开发者第一次写带配置常量的枚举时会踩同一个坑：在类体里写下 `DEFAULT_TAG = 'prod'` 或映射表常量后，本想把它当普通配置值使用，结果它直接变成了枚举成员，既出现在成员迭代列表里，又能通过值查找命中；更麻烦的是值查找拿到的成员 `.value` 才是那个字符串，而 `Cls.DEFAULT_TAG` 拿到的是枚举实例而不是裸字符串。反过来，把普通 `def` 方法、lambda 或装饰过的静态方法放进类体时，它们默认又不会成为成员。理解这套默认规则，比死记三个工具的名字重要得多：nonmember 解决的是「非可调用常量值默认会被收编」的问题，member 解决的是「可调用对象默认会被忽略」的问题，两者方向正好相反。

本篇在 Python 3.13.10 上把类构建期的规则逐条拆开实测，特别核实了几个常被二手文章写错的细节。其一是 nonmember 与 member 的导出形态：在本机这两个名字都是类（type），调用后各自生成一个只持有 `.value` 的轻量包装实例，真正的分流动发生在 EnumMeta 构建类对象时，构建结束后类字典里留下的已经是解包后的原始值或成员对象，不会残留包装壳。其二是 nonmember 包函数的场景：nonmember 并不会改变 Python 函数的描述符协议，包装解开之后它就是类命名空间里的普通函数，通过类访问仍是 function，通过枚举成员实例访问依然会被绑定成 method 并自动塞入实例参数，少写 self 时调用就会抛 TypeError。

至于 `_ignore_`，它的行为与 nonmember 有本质区别：nonmember 把值留在类上供类和实例读取，而 `_ignore_` 列表中列出的名字连同 `_ignore_` 属性本身，在类创建完成后会被从类命名空间彻底清掉，hasattr 返回 False，再访问就是 AttributeError。进阶部分还会实测单下划线名、dunder 名与 sunder 保留名的不同待遇、重复值别名与 lambda 相等性边界，帮你分清「迭代成员、__members__、原始 __dict__、hasattr」四套视图。本文只聚焦类体属性如何被判定为成员或普通属性，位运算标志、StrEnum 与 auto、自定义值查找 `_missing_` 等主题已有各自专文，不在此展开。

## 操作与核心参数

下面这段核心代码只定义一个枚举类 Mode，同时放入普通整数常量、nonmember 字符串、member 包装的 lambda、_ignore_ 忽略的临时名、普通实例方法与 nonmember 包装的函数，先跑完硬断言再打印结果。

阅读输出时可以按四条线核对：成员列表里只剩哪两个名字；TAG 在类上和 __dict__ 里是什么类型；用 'prod' 按值查找得到什么异常；twice 函数在类上与实例上调用各是什么结果，以及忽略的名字是否真的从类上消失。

```python
import enum

class Mode(enum.Enum):
    PORT = 8080
    TAG = enum.nonmember('prod')
    FN = enum.member(lambda x: x + 1)
    _ignore_ = ['TMP']
    TMP = 99

    def label(self):
        return 'member:' + self.name

    @enum.nonmember
    def twice(x):
        return x * 2

names = [m.name for m in Mode]
assert names == ['PORT', 'FN']
assert Mode.TAG == 'prod' and type(Mode.TAG) is str
assert type(Mode.__dict__['TAG']) is str
assert not hasattr(Mode, 'TMP') and not hasattr(Mode, '_ignore_')

err_lookup = ''
try:
    Mode('prod')
except ValueError as e:
    err_lookup = type(e).__name__
assert err_lookup == 'ValueError'

err_bound = ''
try:
    Mode.PORT.twice(4)
except TypeError as e:
    err_bound = type(e).__name__
assert err_bound == 'TypeError'
assert Mode.twice(4) == 8
assert Mode.FN.value(4) == 5
assert Mode.PORT.label() == 'member:PORT'

print('members:', names)
print('tag attr:', Mode.TAG, 'raw type:', type(Mode.TAG).__name__)
print('lookup tag error:', err_lookup)
print('class twice(4):', Mode.twice(4), 'instance twice(4) error:', err_bound)
print('member fn .value(4):', Mode.FN.value(4), 'method label:', Mode.PORT.label())
print('ignore removed TMP and _ignore_:', not hasattr(Mode, 'TMP') and not hasattr(Mode, '_ignore_'))
```

| 实测关键行为与边界 | 默认或包装后归宿 | 实测关键行为与边界 |
|---|---|---|
| 普通字符串、数字等数据常量（不做包装） | 默认成为正式枚举成员，成员属性是枚举实例 | 如 PORT = 8080 会进入迭代与 `__members__`，值查找命中成员，`.value` 才是原始整数或字符串 |
| 普通 `def` 方法或 lambda 函数 | 默认就不是成员，保留为类上的普通函数属性 | 类上访问类型是 `function`，可带 `self` 写成实例方法直接调用；裸 lambda 在实例上同样会触发方法绑定 |
| `@staticmethod` 或 `@classmethod` | 默认就不是成员，完整保留原描述符行为 | 不进 `__members__`，可经类或成员实例正常调用；classmethod 首参收到枚举类本身 |
| `enum.nonmember(value)` | 不成成员，解包后把原始值保留为普通类属性 | 构建后 `Cls.__dict__` 里直接是原始 `str` 或 `int` 类型；按该值调用 `Cls(value)` 抛 `ValueError` |
| `enum.member(value)` | 强制收为正式成员，成员 `.value` 为原对象 | 用于把 lambda 等可调用对象拉进成员表；`.value` 可调用，但成员实例本身不直接可调用 |
| 新成员的值与已有成员的值相等时 | 无论普通赋值还是 `enum.member` 都走别名规则 | 别名与主成员指向同一实例，迭代只产主成员，别名 `.name` 返回主成员名，而 `__members__` 保留别名键 |
| 名字写入 `_ignore_` 列表或元组 | 不成成员，类构建完成后从类命名空间彻底删除 | `Cls.__dict__` 与 `hasattr` 都找不到该属性，访问抛 `AttributeError`；`_ignore_` 自身也被删掉 |
| 单下划线名、dunder 名与 sunder 名 | 命名形态各不相同，元类默认处置完全不同 | 单下划线非首尾包围名照成成员；dunder 名不成成员但留属性；首尾单下划线 sunder 名直接抛 `ValueError` |

## 在配置枚举中混放业务成员、默认常量与内部辅助函数

假设你在写一个订单状态与默认渠道配置的模块，希望把业务状态导出成正式的 Status 枚举供 API 层做值查找和 JSON 序列化，同时又想把「默认渠道名」「状态映射提示元组」这类配置常量放在同一个命名空间里方便团队集中维护。若不加包装直接写普通字符串常量，它立刻成为正式枚举成员：外部遍历枚举生成下拉选项时会多出这个配置项，拿该字符串做值查找也不会报值不存在，反而返回一个枚举实例。反过来，把临时调试开关写进类体再用 `_ignore_` 隐藏时，要明确它连类属性本身都会被删掉，类外部再也读不到这个值。

实操步骤很清晰：第一步，把需要被外部按值反查、参与成员迭代的业务状态写成普通属性；第二步，把仅供代码内部读取的字符串、元组、映射表写成 `enum.nonmember(...)` 包起来的形式，这样 `Status.DEFAULT_CHANNEL` 在类和成员实例上读到的都是原始字符串，而迭代和值查找完全不受它干扰。第三步，枚举上的业务辅助方法直接写成带 `self` 的普通 `def` 方法，或者用 `@staticmethod` 写成无实例状态的纯函数，不需要给它们再包一层 nonmember。如果确实需要把某个纯函数本身当作一个枚举值保存（例如策略表里的不同处理函数作为枚举值成员），再使用 `enum.member(fn)`，调用时通过 `成员.value(...)` 取函数执行。

验证预期结果时建议写三行断言作为提交前自检：用 `[m.name for m in Status]` 确认迭代列表只含业务状态；用 `hasattr(Status, 配置名)` 与 `type(Status.__dict__[配置名])` 确认 nonmember 常量仍在且类型是原始类型；用 `try/except ValueError` 确认拿配置常量的值去做 `Status(value)` 查找会明确失败。这样团队后续新增配置或方法时不易破坏对外成员契约。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import enum


def check_exports_shapes():
    return (
        hasattr(enum, 'nonmember')
        and hasattr(enum, 'member')
        and isinstance(enum.nonmember, type)
        and isinstance(enum.member, type)
        and type(enum.nonmember).__name__ == 'type'
        and type(enum.member).__name__ == 'type'
        and callable(enum.nonmember)
        and callable(enum.member)
    )


def check_plain_value_member_lookup():
    class PlainStr(enum.Enum):
        PORT = 8080
        DEFAULT_TAG = 'prod'

    return (
        [m.name for m in PlainStr] == ['PORT', 'DEFAULT_TAG']
        and PlainStr('prod') is PlainStr.DEFAULT_TAG
        and PlainStr(8080) is PlainStr.PORT
        and type(PlainStr.DEFAULT_TAG).__name__ == 'PlainStr'
        and PlainStr.DEFAULT_TAG.value == 'prod'
    )


def check_plain_callables_default_excluded():
    class FnEnum(enum.Enum):
        A = 1

        def plain_method(self):
            return 'method'

    class PlainFn(enum.Enum):
        NORMAL = 1
        HELPER = lambda a: a + 10

    class WithStatic(enum.Enum):
        M = 1

        @staticmethod
        def st_fn(a):
            return a * 3

        @classmethod
        def cls_fn(cls, a):
            return cls.__name__ + ':' + str(a)

    return (
        sorted(FnEnum.__members__.keys()) == ['A']
        and type(FnEnum.plain_method).__name__ == 'function'
        and FnEnum.A.plain_method() == 'method'
        and [m.name for m in PlainFn] == ['NORMAL']
        and callable(PlainFn.HELPER)
        and PlainFn.HELPER(7) == 17
        and [m.name for m in WithStatic] == ['M']
        and WithStatic.M.st_fn(3) == 9
        and WithStatic.M.cls_fn(2) == 'WithStatic:2'
        and WithStatic.cls_fn(2) == 'WithStatic:2'
    )


class Cfg(enum.Enum):
    PORT = 8080
    DEFAULT_TAG = enum.nonmember('prod')
    meta_tuple = enum.nonmember((1, 2))
    helper_const = enum.nonmember(100)


def check_nonmember_const_retained_not_member():
    return (
        [m.name for m in Cfg] == ['PORT']
        and sorted(Cfg.__members__.keys()) == ['PORT']
        and Cfg.DEFAULT_TAG == 'prod'
        and type(Cfg.DEFAULT_TAG).__name__ == 'str'
        and Cfg.meta_tuple == (1, 2)
        and type(Cfg.meta_tuple).__name__ == 'tuple'
        and Cfg.helper_const == 100
        and Cfg.PORT.helper_const == 100
    )


def check_nonmember_value_lookup_valueerror():
    err_name = ''
    try:
        Cfg('prod')
    except ValueError as e:
        err_name = type(e).__name__
    return err_name == 'ValueError' and Cfg(8080) is Cfg.PORT


def check_nonmember_unwrapped_in_dict():
    return (
        type(Cfg.__dict__['DEFAULT_TAG']).__name__ == 'str'
        and Cfg.__dict__['DEFAULT_TAG'] == 'prod'
        and type(Cfg.__dict__['meta_tuple']).__name__ == 'tuple'
        and type(Cfg.__dict__['helper_const']).__name__ == 'int'
        and not isinstance(Cfg.__dict__['DEFAULT_TAG'], enum.nonmember)
        and not isinstance(Cfg.__dict__['meta_tuple'], enum.nonmember)
    )


def check_nonmember_fn_binding_quirk():
    class WithFn(enum.Enum):
        M = 1

        @enum.nonmember
        def twice(x):
            return x * 2

    class RawCheck(enum.Enum):
        NM_STR = enum.nonmember('plain')
        NM_FN = enum.nonmember(lambda x: x)
        NORMAL = 1

    err_name = ''
    try:
        WithFn.M.twice(4)
    except TypeError as e:
        err_name = type(e).__name__
    return (
        type(WithFn.twice).__name__ == 'function'
        and WithFn.twice(4) == 8
        and type(WithFn.M.twice).__name__ == 'method'
        and err_name == 'TypeError'
        and type(RawCheck.__dict__['NM_STR']).__name__ == 'str'
        and RawCheck.__dict__['NM_STR'] == 'plain'
        and type(RawCheck.__dict__['NM_FN']).__name__ == 'function'
    )


def check_member_callable_forced():
    class ForceFn(enum.Enum):
        NORMAL = 1
        HELPER = enum.member(lambda a: a + 10)

    return (
        [m.name for m in ForceFn] == ['NORMAL', 'HELPER']
        and sorted(ForceFn.__members__.keys()) == ['HELPER', 'NORMAL']
        and type(ForceFn.HELPER.value).__name__ == 'function'
        and ForceFn.HELPER.value(5) == 15
        and not callable(ForceFn.HELPER)
        and ForceFn(ForceFn.HELPER.value) is ForceFn.HELPER
    )


def check_member_duplicate_alias():
    class Tup(enum.Enum):
        A = (1, 2)
        B = enum.member((1, 2))

    return (
        Tup.B is Tup.A
        and [m.name for m in Tup] == ['A']
        and Tup.B.name == 'A'
        and Tup.B.value == (1, 2)
        and list(Tup.__members__.keys()) == ['A', 'B']
        and 'B' in Tup.__members__
        and Tup.__members__['B'] is Tup.A
        and Tup((1, 2)) is Tup.A
    )


def check_ignore_deletes_attrs():
    class Ign(enum.Enum):
        _ignore_ = ['skip_me', 'also_skip']
        skip_me = 'IGNORED_VALUE'
        also_skip = 99
        KEEP = 7

    err_name = ''
    try:
        _ = Ign.skip_me
    except AttributeError as e:
        err_name = type(e).__name__
    return (
        [m.name for m in Ign] == ['KEEP']
        and list(Ign.__members__.keys()) == ['KEEP']
        and not hasattr(Ign, 'skip_me')
        and not hasattr(Ign, 'also_skip')
        and not hasattr(Ign, '_ignore_')
        and err_name == 'AttributeError'
    )


results = [
    ('exports_shapes_ok', check_exports_shapes()),
    ('plain_value_member_lookup_ok', check_plain_value_member_lookup()),
    ('plain_callables_excluded_ok', check_plain_callables_default_excluded()),
    ('nonmember_const_retained_ok', check_nonmember_const_retained_not_member()),
    ('nonmember_lookup_valueerror_ok', check_nonmember_value_lookup_valueerror()),
    ('nonmember_unwrapped_dict_ok', check_nonmember_unwrapped_in_dict()),
    ('nonmember_fn_binding_ok', check_nonmember_fn_binding_quirk()),
    ('member_callable_forced_ok', check_member_callable_forced()),
    ('member_duplicate_alias_ok', check_member_duplicate_alias()),
    ('ignore_deletes_attrs_ok', check_ignore_deletes_attrs()),
]

assert len(results) == 10
assert len({k for k, _ in results}) == 10
assert all(v is True for _, v in results), [k for k, v in results if v is not True]
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
exports_shapes_ok=true
plain_value_member_lookup_ok=true
plain_callables_excluded_ok=true
nonmember_const_retained_ok=true
nonmember_lookup_valueerror_ok=true
nonmember_unwrapped_dict_ok=true
nonmember_fn_binding_ok=true
member_callable_forced_ok=true
member_duplicate_alias_ok=true
ignore_deletes_attrs_ok=true
```

![nonmember、member 与 _ignore_：枚举类体收集规则实测 终端实测输出截图](/images/python-enum-nonmember-member-ignore-rules-output.png)

basic 脚本的 10 行输出全部是在完成硬断言后打印的布尔标记，第一行 `exports_shapes_ok=true` 纠正了一个广泛流传的说法：在 Python 3.13.10 中，`enum.nonmember` 和 `enum.member` 两个名字本身都是类，`type(enum.nonmember).__name__` 与 `type(enum.member).__name__` 都精确等于 `type`，两者都可调用。区别只在于调用后产出的包装实例类型分别是 `nonmember` 与 `member`，它们各自把传入值保存在 `.value` 属性里，包装实例自身不可调用。紧接着 `plain_value_member_lookup_ok=true` 验证默认收录规则：类 PlainStr 里的 `PORT`（值 8080）与未包装的 `DEFAULT_TAG`（值为字符串 prod）全部成为正式成员，迭代名字列表恰好是这两个键按定义顺序排列；用字符串 prod 调 `PlainStr` 值查找能返回成员实例，且 `type(PlainStr.DEFAULT_TAG).__name__` 精确为枚举类名 PlainStr 而不是 str，说明点号取到的是枚举成员对象，`PlainStr.DEFAULT_TAG.value` 才是原始字符串。

`plain_callables_excluded_ok=true` 则把三类默认可调用对象的「免包装」特性一次讲透：普通实例方法 `def plain_method(self)`、赋值给类属性的 lambda（`lambda a: a + 10` 赋给 `HELPER`）、以及用装饰器声明的 `@staticmethod` 和 `@classmethod`，在 EnumMeta 收集成员时默认就被排除了。FnEnum 的成员字典键只剩 `A`，`FnEnum.A.plain_method()` 返回字符串 method；PlainFn 迭代成员只有 NORMAL，而 `PlainFn.HELPER` 仍是 `callable` 的普通函数属性，类上直接传 7 返回 17；WithStatic 类里静态方法传 3 得 9，类方法无论从成员实例还是类本身调用都得到字符串 WithStatic:2。也就是说，写方法、写 lambda 时根本不用为了「防止变成成员」去包 nonmember，它们本来就不会进成员表。

第 4 至第 6 行展示 nonmember 的完整闭环。`nonmember_const_retained_ok=true` 确认 Cfg 类中只有 PORT 是成员，而包过 nonmember 的字符串、元组、整数不仅没进 `__members__`，反而以普通属性身份保留在类上：`Cfg.DEFAULT_TAG` 是类型为 str 的 'prod'，元组属性原样返回 `(1, 2)`，通过成员实例 `Cfg.PORT.helper_const` 读到的也是同一个整数 100。`nonmember_lookup_valueerror_ok=true` 证明反向查找被切断：拿 'prod' 去调 `Cfg('prod')` 抛出 ValueError，因为值查找只检索正式成员的值映射；与此同时 `Cfg(8080)` 依然正常返回 PORT 成员。`nonmember_unwrapped_dict_ok=true` 进一步看类原始字典 `__dict__`，这三个键存放的分别是原生 str、tuple、int 对象，`isinstance(..., enum.nonmember)` 为 False——nonmember 只是类构建阶段的临时标记，EnumMeta 建完类就已经把包装拆干净、把原值放回命名空间了。

最后 4 行聚焦 callable 边界与 `_ignore_`。`nonmember_fn_binding_ok=true` 实测装饰写法 `@enum.nonmember def twice(x)`：解开包装后它仍是普通 Python 函数，类上 `type(WithFn.twice).__name__` 为 function，调用 `WithFn.twice(4)` 得 8；但从成员实例读 `WithFn.M.twice` 时类型变成 method，调用 `WithFn.M.twice(4)` 抛 TypeError，原因是函数描述符自动把 M 实例塞到第一个位置形参 x 上，再加实参 4 变成两个实参。`member_callable_forced_ok=true` 展示相反方向：`enum.member(lambda a: a + 10)` 把 lambda 收为正式成员 HELPER（迭代列表为 NORMAL 与 HELPER 两项），`.value` 类型是 function 且 `.value(5)` 算出 15，而 `callable(ForceFn.HELPER)` 是 False，说明枚举成员实例本身不直接可调用，必须用 `.value` 调函数；用同一函数对象做值查找也能找回该成员。`member_duplicate_alias_ok=true` 证明 member 不豁免别名规则：与 A 同值的 B 在 `Tup.B is Tup.A` 下为 True，迭代名单只有 A，`Tup.B.name` 返回主成员名 A，但 `__members__` 键列表包含 A 与 B 两个键且指向同一对象。最后 `ignore_deletes_attrs_ok=true` 一锤定音：列入 `_ignore_` 的两个名字连值都不留，`hasattr` 全为 False，`_ignore_` 本身也不存在，访问 `Ign.skip_me` 精确抛 AttributeError，与 nonmember 的「留值删资格」形成鲜明对照。

## 常见报错与排查对照

把上面这些机制落到日常排错中，枚举类体最常见的问题集中在四类：常量意外进成员列表或漏进列表、值查找报 ValueError、nonmember 或 lambda 函数在实例上调用报参数个数不符、以及属性在类构建后神秘消失。下表按「现象 / 报错信息、常见原因、处理方法」整理这些高频故障，括号里的异常类型和关键文本都来自本机 Python 3.13.10 的真实运行结果，方便你对照堆栈直接定位是成员资格问题还是属性解析问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 普通类常量意外进入成员迭代列表并污染结果 | 普通非可调用值默认被 EnumMeta 收为成员，常量名大写也不例外 | 给纯配置常量套上 `enum.nonmember(...)`，只保留类属性而不进成员表 |
| 用 nonmember 的值调 `Cls(v)` 抛 `ValueError` | nonmember 属性的值没有登记进成员值表，枚举按值构造只查正式成员 | 确认该值是否应作为成员；只读配置请直接访问 `Cls.属性名` 而不是值查找 |
| 实例调用 nonmember 函数报 `TypeError` 多参 | 解开包装后是普通函数，实例访问触发描述符绑定自动传入 self 实参 | 写成带 `self` 形参的普通方法，或加 `@staticmethod`，去掉多余的 nonmember 包装 |
| 把 `enum.member(lambda)` 成员当函数直接调用报不可调用 | 枚举成员实例本身没有实现 `__call__`，函数存在成员的 `.value` 里 | 改用 `成员.value(实参)` 调用底层函数对象，不要直接对成员实例加括号 |
| `hasattr(Cls, 名字)` 为 False 访问抛 `AttributeError` | 该名字被写进了 `_ignore_` 列表，类构建完成后连同 `_ignore_` 一起删除 | 若需保留属性读取改用 `enum.nonmember`；`_ignore_` 仅用于彻底清场 |
| 临时 sunder 风格常量抛 `ValueError` 保留名 | 类体里写了首尾都是单下划线的 `_sunder_` 形态名字，被枚举协议保留 | 改用普通小写下划线标识符，单前导下划线 `_name` 默认仍会成为成员 |
| 别名 `.name` 显示成另一个名字与键名不符 | 两个键的值相等触发枚举别名合并，别名指向同一个规范主成员实例 | 用 `is` 或 `__members__` 查所有键；需要独立成员时改为不相等的值 |

## 包装器解包机制、名字分类与成员值相等性深挖

进阶脚本把视角推进到 EnumMeta 类构建流水线的内部约定：先直接实例化 member 与 nonmember 两个包装类观察它们的 `.value` 载体，再系统测试 sunder、dunder、私有双下划线与单下划线名字的处置差异。

后半部分重点回答工程上极易混淆的三个问题：nonmember 的值恰好等于某成员值时会不会变成别名；`_ignore_` 列出从未定义过的名字或写成元组时是否报错；以及 `enum.member` 收进两个函数体完全相同的 lambda 与两个值相等的元组时，为什么一个生成两个成员、另一个却合并成别名。

```python
import enum


def check_wrapper_instances_and_unwrap():
    payload = lambda a: a + 10
    m_wrap = enum.member(payload)
    nm_wrap = enum.nonmember('raw_s')
    return (
        type(m_wrap) is enum.member
        and isinstance(m_wrap, enum.member)
        and m_wrap.value is payload
        and not callable(m_wrap)
        and type(nm_wrap) is enum.nonmember
        and isinstance(nm_wrap, enum.nonmember)
        and nm_wrap.value == 'raw_s'
        and not callable(nm_wrap)
        and type(m_wrap).__name__ == 'member'
        and type(nm_wrap).__name__ == 'nonmember'
    )


def check_name_kinds_sunder_dunder_single():
    class NameSample(enum.Enum):
        _single_under = 5
        __dunder__ = 6
        __mangled = 7
        OK = 8

    err_type = ''
    err_prefix = False
    try:
        class BadSunder(enum.Enum):
            _sunder_x_ = 10
            OK = 1
    except ValueError as e:
        err_type = type(e).__name__
        err_prefix = str(e).startswith('_sunder_ names')

    return (
        [m.name for m in NameSample] == ['_single_under', 'OK']
        and hasattr(NameSample, '_single_under')
        and NameSample._single_under.value == 5
        and hasattr(NameSample, '__dunder__')
        and '__dunder__' in NameSample.__dict__
        and type(NameSample.__dict__['__dunder__']).__name__ == 'int'
        and NameSample.__dict__['__dunder__'] == 6
        and not hasattr(NameSample, '__mangled')
        and NameSample.__dict__['_NameSample__mangled'] == 7
        and '_NameSample__mangled' not in NameSample.__members__
        and err_type == 'ValueError'
        and err_prefix
    )


def check_ignore_undefined_names_and_tuple():
    class IgnTuple(enum.Enum):
        _ignore_ = ('tmp_a', 'tmp_b')
        tmp_a = 1
        tmp_b = 2
        KEEP = 3

    class IgnMissing(enum.Enum):
        _ignore_ = ['not_defined_name']
        A = 1

    return (
        list(IgnTuple.__members__.keys()) == ['KEEP']
        and not hasattr(IgnTuple, 'tmp_a')
        and not hasattr(IgnTuple, 'tmp_b')
        and not hasattr(IgnTuple, '_ignore_')
        and list(IgnMissing.__members__.keys()) == ['A']
        and not hasattr(IgnMissing, 'not_defined_name')
        and not hasattr(IgnMissing, '_ignore_')
    )


def check_nonmember_same_value_not_alias():
    class MixVal(enum.Enum):
        A = 1
        B = enum.nonmember(1)
        C = 2

    class PlainAlias(enum.Enum):
        A = 1
        B = 1

    return (
        [m.name for m in MixVal] == ['A', 'C']
        and list(MixVal.__members__.keys()) == ['A', 'C']
        and MixVal.B == 1
        and type(MixVal.B).__name__ == 'int'
        and MixVal(1) is MixVal.A
        and 'B' not in MixVal.__members__
        and list(PlainAlias.__members__.keys()) == ['A', 'B']
        and PlainAlias.B is PlainAlias.A
        and PlainAlias.B.name == 'A'
    )


def check_nonmember_vs_ignore_side_by_side():
    class KeepSide(enum.Enum):
        REAL = 1
        EXTRA = enum.nonmember('cfg_only')

    class DropSide(enum.Enum):
        _ignore_ = ['EXTRA']
        EXTRA = 'cfg_only'
        REAL = 1

    err_keep = ''
    err_drop = ''
    try:
        KeepSide('cfg_only')
    except ValueError as e:
        err_keep = type(e).__name__
    try:
        DropSide('cfg_only')
    except ValueError as e:
        err_drop = type(e).__name__
    return (
        list(KeepSide.__members__.keys()) == ['REAL']
        and list(DropSide.__members__.keys()) == ['REAL']
        and hasattr(KeepSide, 'EXTRA')
        and KeepSide.EXTRA == 'cfg_only'
        and KeepSide.REAL.EXTRA == 'cfg_only'
        and not hasattr(DropSide, 'EXTRA')
        and err_keep == 'ValueError'
        and err_drop == 'ValueError'
    )


def check_lambda_value_identity_vs_tuple_equality():
    class TwoLam(enum.Enum):
        F1 = enum.member(lambda a: a + 10)
        F2 = enum.member(lambda a: a + 10)

    class TwoTup(enum.Enum):
        T1 = enum.member((1, 2))
        T2 = enum.member((1, 2))

    return (
        [m.name for m in TwoLam] == ['F1', 'F2']
        and TwoLam.F1 is not TwoLam.F2
        and TwoLam.F1.value is not TwoLam.F2.value
        and TwoLam.F1.value(3) == 13
        and TwoLam.F2.value(3) == 13
        and [m.name for m in TwoTup] == ['T1']
        and TwoTup.T2 is TwoTup.T1
        and TwoTup.T2.name == 'T1'
    )


def check_unhashable_values_and_nonmember_map():
    class Unhash(enum.Enum):
        LST = [1, 2]
        MAP = {'a': 1}
        NM_MAP = enum.nonmember({'b': 2})

    return (
        [m.name for m in Unhash] == ['LST', 'MAP']
        and Unhash.NM_MAP == {'b': 2}
        and type(Unhash.NM_MAP).__name__ == 'dict'
        and Unhash([1, 2]) is Unhash.LST
        and Unhash({'a': 1}) is Unhash.MAP
    )


def check_plain_lambda_descriptor_binding():
    class PlainL(enum.Enum):
        A = 1
        FN = lambda x: x + 1

    err_inst = ''
    try:
        PlainL.A.FN(4)
    except TypeError as e:
        err_inst = type(e).__name__
    return (
        [m.name for m in PlainL] == ['A']
        and PlainL.FN(4) == 5
        and type(PlainL.FN).__name__ == 'function'
        and type(PlainL.A.FN).__name__ == 'method'
        and err_inst == 'TypeError'
    )


def check_composite_four_name_views():
    class Inventory(enum.Enum):
        _ignore_ = ['TMP']
        A = (1, 2)
        ALIAS_A = enum.member((1, 2))
        CFG = enum.nonmember('prod')
        TMP = 99

        def helper(self):
            return 'h'

    view_iter = [m.name for m in Inventory]
    view_members_dict = list(Inventory.__members__.keys())
    own_data_names = sorted(
        k for k in Inventory.__dict__
        if k in ('A', 'ALIAS_A', 'CFG', 'TMP', 'helper', '_ignore_')
    )
    return (
        view_iter == ['A']
        and view_members_dict == ['A', 'ALIAS_A']
        and own_data_names == ['A', 'ALIAS_A', 'CFG', 'helper']
        and type(Inventory.__dict__['A']).__name__ == 'Inventory'
        and type(Inventory.__dict__['CFG']).__name__ == 'str'
        and Inventory.ALIAS_A is Inventory.A
        and Inventory.ALIAS_A.name == 'A'
        and Inventory.CFG == 'prod'
        and not hasattr(Inventory, 'TMP')
        and Inventory.A.helper() == 'h'
    )


def check_member_callable_lookup_and_plain_method():
    def scale(x):
        return x * 4

    class Calc(enum.Enum):
        R = 2
        SCALER = enum.member(scale)
        BASE = 10

        def describe(self):
            return self.name

    return (
        Calc.SCALER.value is scale
        and Calc(Calc.SCALER.value) is Calc.SCALER
        and Calc.SCALER.value(5) == 20
        and Calc.BASE.describe() == 'BASE'
        and Calc.SCALER.describe() == 'SCALER'
        and list(Calc.__members__.keys()) == ['R', 'SCALER', 'BASE']
    )


results = [
    ('wrapper_instances_unwrap_meta', check_wrapper_instances_and_unwrap()),
    ('name_kinds_sunder_dunder_ok', check_name_kinds_sunder_dunder_single()),
    ('ignore_undefined_and_tuple_ok', check_ignore_undefined_names_and_tuple()),
    ('nonmember_same_val_not_alias_ok', check_nonmember_same_value_not_alias()),
    ('nonmember_vs_ignore_side_ok', check_nonmember_vs_ignore_side_by_side()),
    ('lambda_identity_vs_tuple_alias_ok', check_lambda_value_identity_vs_tuple_equality()),
    ('unhashable_and_nonmember_map_ok', check_unhashable_values_and_nonmember_map()),
    ('plain_lambda_binding_quirk_ok', check_plain_lambda_descriptor_binding()),
    ('composite_four_name_views_ok', check_composite_four_name_views()),
    ('member_callable_lookup_ok', check_member_callable_lookup_and_plain_method()),
]

assert len(results) == 10
assert len({k for k, _ in results}) == 10
assert all(v is True for _, v in results), [k for k, v in results if v is not True]
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
wrapper_instances_unwrap_meta=true
name_kinds_sunder_dunder_ok=true
ignore_undefined_and_tuple_ok=true
nonmember_same_val_not_alias_ok=true
nonmember_vs_ignore_side_ok=true
lambda_identity_vs_tuple_alias_ok=true
unhashable_and_nonmember_map_ok=true
plain_lambda_binding_quirk_ok=true
composite_four_name_views_ok=true
member_callable_lookup_ok=true
```

第 1 至第 3 行从包装器实体与名字规则切入。`wrapper_instances_unwrap_meta=true` 实测直接调用 `enum.member(fn)` 与 `enum.nonmember('raw_s')`：返回对象各自的 `type(...)` 严格等于 `enum.member` 与 `enum.nonmember` 类本身，它们的 `.value` 属性精确持有传入的原函数对象（用 `is` 验证）和原字符串，而且两个包装实例自身的 `callable(...)` 都是 False。这说明 nonmember 和 member 的设计对称的标记盒子，决定成员去留的是元类读标记的规则，与两者都是类并不矛盾。`name_kinds_sunder_dunder_ok=true` 揭示了命名形态的关键差别：类里给 `_single_under` 赋值为 5 这种只带单个前导下划线、结尾没有下划线的名字，实测照样成为正式成员，迭代结果含 `_single_under`；写 `__dunder__` 这种双下划线包围的 dunder 名不成成员，但原样保留在类 `__dict__` 中（hasattr 为 True，值仍是普通整数 6）；写 `__mangled` 这种只在开头双下划线的私有名会被 Python 编译器名称改写为 `_NameSample__mangled` 键存进 `__dict__`，同样不成成员，类外 `hasattr(Cls, '__mangled')` 为 False；而写成 `_sunder_x_` 这种首尾各一个下划线的 sunder 名，类创建当场抛 ValueError，错误消息以 `_sunder_ names` 开头，因为这套命名被预留给枚举内部协议属性。`ignore_undefined_and_tuple_ok=true` 补充 `_ignore_` 的两个容错特性：`_ignore_` 写成元组 `('tmp_a', 'tmp_b')` 一样生效并全部删除；列表里写了一个类体根本没定义过的名字 `not_defined_name` 也不会报 NameError，类正常创建，最后该名字与 `_ignore_` 都干干净净不存在。

第 4 至第 6 行把值相等时的别名边界、保留与删除取舍以及 lambda 相等规则放在对照中考察。`nonmember_same_val_not_alias_ok=true` 构造了 A 等于 1、B 为 `enum.nonmember(1)`、C 等于 2 的枚举：成员只有 A 和 C，`MixVal.B` 是普通整数 1，类型为 int，`'B' not in MixVal.__members__` 成立，而 `MixVal(1)` 仍返回规范主成员 A。对照组里同样写普通赋值 `B` 等于 1 的 PlainAlias 类则把 B 收成了 A 的别名，`__members__` 键变成 A、B 两个。也就是说，nonmember 不仅防止新增成员，还防止「值相同被合并成别名」，这对存放「恰好等于某成员值的默认配置」特别重要。`nonmember_vs_ignore_side_ok=true` 把两种工具放在相同初始值上做并排实验：KeepSide 用 nonmember 包 `'cfg_only'`，DropSide 把同名属性交给 `_ignore_`，两者的成员字典都只剩 REAL，拿 `'cfg_only'` 对两个类做值查找都抛 ValueError；区别纯粹在于事后属性还在不在：KeepSide 的 `EXTRA` 在类上和成员实例上都能读到 `'cfg_only'`，而 DropSide 上 `hasattr` 直接为 False。理解了这一点，选工具就只剩一个判断标准——外部或实例代码以后还要不要读这个值。`lambda_identity_vs_tuple_alias_ok=true` 解释了函数成员很少触发别名的数学原因：TwoLam 里写两个源码完全相同的 `lambda a: a + 10`，结果生成 F1、F2 两个不同成员（`F1 is F2` 为 False，两个 `.value` 函数对象也不是同一个对象，调用各自 `.value(3)` 都得 13），因为 Python 函数对象的相等性按对象身份判断；而 TwoTup 里两个值相等的元组 `(1, 2)` 按值相等判断，因此 T2 被合并为 T1 的别名，`TwoTup.T2.name` 返回主名 T1。

第 7 与第 8 行覆盖不可哈希值与 lambda 描述符绑定同源性。`unhashable_and_nonmember_map_ok=true` 验证列表 `[1, 2]` 和字典 `{'a': 1}` 这类不可哈希对象默认也能成为枚举成员，按值查找 `Unhash([1, 2])` 和 `Unhash({'a': 1})` 能正确命中成员（枚举内部对不可哈希值会退回线性比对），而 nonmember 包的字典 `NM_MAP` 只是普通 dict 属性，不进成员表。`plain_lambda_binding_quirk_ok=true` 证明实例绑定怪癖并非 nonmember 独有：PlainL 里完全没包 nonmember 的普通 lambda 属性 `FN`，在类上 `PlainL.FN(4)` 返回 5、类型为 function，到了成员实例上 `PlainL.A.FN` 的类型同样是 method，调用 `PlainL.A.FN(4)` 同样抛 TypeError。这坐实了结论：非 staticmethod 的普通函数属性都会走 Python 描述符绑定，`nonmember` 对此既不放大也不阻止。

最后两行（第 9 与第 10 行）对齐四套命名视图并验证函数成员的值查找与方法共存。`composite_four_name_views_ok=true` 用一个混放了 `_ignore_`、普通成员、member 别名和 nonmember 常量的 Inventory 类，把开发者最常混用的四套名字视图一次对齐：第一是迭代视图 `[m.name for m in Inventory]`，只产出规范成员 A；第二是 `__members__` 字典键视图，产出 `A` 和别名 `ALIAS_A` 两个键；第三是原始类字典 `__dict__` 的自有键视图，里面能同时找到 A、ALIAS_A、CFG、helper 四个名字却找不到 TMP 和 `_ignore_`，而且 `Inventory.__dict__['A']` 存放的对象类型名就是 Inventory（枚举成员实例本身直接存在类字典里），`Inventory.__dict__['CFG']` 存放的则是类型为 str 的原值；第四是 `hasattr` 属性访问视图，它会沿描述符和元类属性解析走。最后一行 `member_callable_lookup_ok=true` 补充工程可用性闭环：`Calc.SCALER.value is scale` 为 True 说明 member 解包后把原函数对象原封不动放进成员 `.value`，用该函数对象做值查找能取回 SCALER 成员本身；同时枚举里普通 `def describe(self)` 方法对所有正式成员（无论其 `.value` 是整数还是函数）都能正常绑定调用，`Calc.BASE.describe()` 返回 BASE，`Calc.SCALER.describe()` 返回 SCALER，证明「函数成员」与「挂在类上的辅助方法」完全可以互不干扰地共存。

## 注意事项与适用边界

- 普通 `def` 方法、`@staticmethod` 或 `@classmethod` 默认就不收为成员，不必包 `nonmember`，否则解包成普通 function 后仍会在实例上触发方法绑定。
- 用 `enum.member` 收函数成员后，调用入口永远是成员的 `.value` 属性；直接对成员实例加括号会失败，因为枚举成员实例默认不可调用，这一点在动态策略表重构时最容易漏改。
- 构建完成后 nonmember 包装已被拆掉，运行期用 `isinstance` 反查不出谁当年包过 nonmember，区分成员与非成员请查公开映射 `__members__` 键集合。
- 写入 `_ignore_` 的常量连类属性也会一起删除；若运行期代码仍用 `getattr` 读它，应改用 `nonmember` 或直接放到模块级常量。

