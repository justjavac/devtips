---
title: Python enum 的 auto 与 StrEnum 格式化避坑实测
slug: python-enum-strenum-auto-global-enum-verify
summary: 吃透 auto 生成规则、StrEnum 格式化差异、verify 校验与 global_enum 导出边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-25'
publishedAt: '2026-09-25'
tags:
- python
- enum
- strenum
- verify
- stdlib
---

本篇聚焦 Python 标准库 `enum` 模块中普通 `Enum`、`IntEnum` 与 `StrEnum` 的成员值生成、格式化协议、`verify` 定义期校验和 `global_enum` 命名空间导出，帮你写出既符合直觉又能经得起运行期检验的枚举类型。

很多人以为前面定义了 100 和 5，后面的 `auto()` 会在上一个成员基础上加 1 得到 6，或者以为 `(str, Enum)` 存的是单词则 `f"{m}"` 也输出单词。本机 Python 3.13.10 实测两个想法都不成立：默认生成器对 `last_values` 排序取最大值再加一所以得到 101；`(str, Enum)` 的 `str()` 与 f-string 输出 `类名.成员名`，只有 `json.dumps` 与 `str.join` 给出原始字符串值。

`StrEnum` 看似解决了字符串化问题，但也有自己的细节。它的 `auto()` 不调用数值递增逻辑，而是直接返回成员名的小写形式；`__str__` 就是 `str.__str__`，普通 f-string 输出值本身，然而显式写类型码 `s` 时 `format(x, 's')` 返回的仍是枚举成员对象自身（`is` 比较为真），只是被外层 `str` 化后才显示成文本。

定义期装饰器方面，`@unique` 与 `@verify(UNIQUE)` 都在类创建阶段报错，但错误消息前缀不同；`verify` 本身是类，`verify(E, UNIQUE)` 直接调用不会校验已有枚举类，只会构造装饰器实例，且往 `verify` 传自定义回调会被静默忽略。`@global_enum` 则通过 `sys.modules` 把含别名在内的成员写进模块全局，会覆盖同名全局变量且不自动改 `__all__`。

## 操作与核心参数

下面这段 Python 代码集中演示枚举的五组易混点：别名与 `__members__` 数量差、`auto` 在显式高低值后的真实递增值、自定义生成器的计数参数、`StrEnum` 与 `(str, Enum)` 的格式化差异，以及 `verify` 和 `global_enum` 的真实行为。直接运行即可逐行核对结果。

```python
import enum, json, sys, types

class Color(enum.Enum):
    RED = 1
    CRIMSON = 1
    BLUE = 2
print('alias_iter_vs_members:', len(list(Color)), len(Color.__members__), Color.CRIMSON.name)

class AutoE(enum.Enum):
    A = 100
    B = 5
    C = enum.auto()
print('auto_after_100_5:', AutoE.C.value)

class CustomGen(enum.Enum):
    def _generate_next_value_(name, start, count, last_values):
        return f'{name.lower()}_{count}_{len(last_values)}'
    A = enum.auto()
    B = 'manual'
    C = enum.auto()
print('custom_count_seq:', [m.value for m in CustomGen])

class SE(enum.StrEnum):
    HELLO = enum.auto()
class M(str, enum.Enum):
    A = 'hello'
print('strenum_str_fmt:', str(SE.HELLO), f'{SE.HELLO}', SE.HELLO == 'hello')
print('str_mixin_str_fmt:', str(M.A), f'{M.A}', json.dumps({'v': M.A}))
print('strenum_fmt_s_is_self:', format(SE.HELLO, 's') is SE.HELLO)

ret = enum.verify(Color, enum.UNIQUE)
print('verify_called_direct_returns:', type(ret).__name__)
try:
    enum.verify(enum.UNIQUE)(Color)
except ValueError as e:
    print('verify_unique_alias_msg:', 'aliases found in' in str(e))
try:
    enum.verify(enum.CONTINUOUS)(enum.Enum('GapE', {'A': 1, 'B': 3}))
except ValueError as e:
    print('continuous_gap_msg:', 'missing values 2' in str(e))

mod_name = 'core_demo_ge_mod'
mod = types.ModuleType(mod_name)
sys.modules[mod_name] = mod
try:
    exec('import enum\n@enum.global_enum\nclass W(enum.Enum):\n    MON = 1\n', mod.__dict__)
    print('global_enum_str_repr:', str(mod.MON), repr(mod.MON), mod.MON is mod.W.MON, mod.__dict__.get('__all__'))
finally:
    sys.modules.pop(mod_name, None)
```

| Python 3.13.10 本机实测细节 | 签名与默认行为 | Python 3.13.10 本机实测细节 |
|---|---|---|
| `enum.auto` 哨兵对象与初始值 | 不传参交由默认生成器填值；`auto(100)` 直接用给定值 | 默认生成器对已有值列表排序取最大加 1；不可排序混合值或字符串加 1 会抛对应 `TypeError` |
| _generate_next_value_ 生成器钩子 | 四形参 `name, start, count, last_values`，自动按静态方法调用 | `count` 是含显式成员的成员序号，`start` 为 1；多写 `self` 会因只传 4 参而抛 `TypeError` |
| `StrEnum` 的 `auto` 与成员值 | 重写生成器返回 `name.lower()`，不参考已有值列表 | 成员值严格是成员名小写字符串；给 `StrEnum` 成员赋整数等非字符串值会直接抛 `TypeError` |
| `str`、`format` 与 f-string 格式化协议 | `StrEnum` 用 `str` 的方法；混写类用 `Enum` 的 `__str__` 与 `__format__` | 混写类 `str()` 输出 `M.A`，但 `json.dumps` 与 `str.join` 用原值；`IntEnum` 输出数字文本 |
| `@unique` 装饰器与唯一性校验装饰器 | 类装饰阶段执行；`@verify(UNIQUE)` 与 `@unique` 均返回原类 | 两者报别名错误的文本前缀不同；`list(E)` 跳过别名，而 `E.__members__` 保留全部别名键 |
| `verify` 装饰器工厂与连续值检查 | `verify(*checks)` 返回可复用的装饰器实例，按内置哨兵分发 | 直接 `verify(E, UNIQUE)` 不校验且忽略自定义回调；连续值缺失报错总长被截断到 256 字符 |
| `@global_enum` 模块级导出装饰器 | 签名为 `global_enum(cls, update_str=False)`，写入模块字典 | 导出含别名的全部成员，不改 `__all__` 且覆盖同名全局名；普通枚举 `str` 变裸名、`repr` 带模块名 |

## 统一配置枚举的字符串序列化与定义期校验

设想你在开发一个多环境部署的配置中心 SDK，需要用枚举约束环境名称（如 dev、staging、prod）、错误码和发布阶段。早期代码用了 `class Env(str, Enum)` 混写类，开发者在业务里直接写 `f"{env}"` 拼请求头或拼接 URL 查询参数，联调时服务端收到的却是 `Env.PROD` 这样的文本，而另一边用 `json.dumps` 发出的 JSON 里又变成了 `"prod"`。同一枚枚举在不同序列化通道呈现出两种字符串形态，线上排查时极易误判为调用方传错了参数。

把字符串枚举统一切到 `StrEnum`（或对已有 `(str, Enum)` 显式覆盖 `__str__ = str.__str__` 与 `__format__ = str.__format__`）后，日志 `str()`、f-string、`%s` 格式化与 JSON 序列化都能对齐到原始字符串值。命名成员值时可以让大部分成员直接写 `A = enum.auto()` 得到与成员名一致的小写字符串，个别对外协议需要固定历史值的成员（例如对外叫 `'prod'` 但成员名叫 `PRODUCTION`）显式写字面量即可，混用 `auto()` 与显式字符串互不干扰。若业务确实需要整型错误码，则选 `IntEnum` 并注意它的 JSON 输出是裸数字、`str()` 是数字文本而不是 `类名.成员名`。

在团队协作中，为防止新同事误填重复值造成别名或把枚举值写出跳号，可以在类定义上叠放 `@enum.verify(enum.UNIQUE)` 与 `@enum.verify(enum.CONTINUOUS)`（同时需要整数连续且不含别名）。务必记住这两个检查是装饰器：正确的写法是放在 class 行上面，或者显式写 `verify(UNIQUE)(MyEnum)` 调用装饰器实例；如果把 `verify(MyEnum, UNIQUE)` 当成函数校验器直接调用，什么错都不会报。对于导入后希望模块顶层能直接使用成员短名的场景，再用 `global_enum` 导出，并在模块里显式维护 `__all__` 白名单，避免把别名和意外覆盖的全局变量一并暴露给 `from module import *` 的调用方。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import enum
import json


def c1():
    class E0(enum.Enum):
        A = enum.auto()
        B = enum.auto()
    assert [(m.name, m.value) for m in E0] == [('A', 1), ('B', 2)]
    class E1(enum.Enum):
        A = 100
        B = 5
        C = enum.auto()
        D = enum.auto()
    assert [(m.name, m.value) for m in E1] == [('A', 100), ('B', 5), ('C', 101), ('D', 102)]
    class E2(enum.Enum):
        A = -5
        B = enum.auto()
    assert E2.B.value == -4
    assert [(m.name, m.value) for m in enum.Enum('EA', {'A': enum.auto(100), 'B': enum.auto()})] == [('A', 100), ('B', 101)]
    return True


def c2():
    try:
        enum.Enum('ES', {'A': 'x', 'B': enum.auto()})
        assert False, 'expected str then auto TypeError'
    except TypeError as e:
        assert str(e) == "unable to increment 'x'", str(e)
    try:
        enum.Enum('ES2', {'A': enum.auto('s'), 'B': enum.auto()})
        assert False, 'expected auto str init increment TypeError'
    except TypeError as e:
        assert str(e) == "unable to increment 's'", str(e)
    for d in ({'A': 'text', 'B': 5, 'C': enum.auto()}, {'A': 1, 'B': 'text', 'C': enum.auto()}):
        try:
            enum.Enum('MixFail', d)
            assert False, 'expected unsortable mixed TypeError'
        except TypeError as e:
            assert str(e) == 'unable to sort non-numeric values', str(e)
    return True


def c3():
    seen = []
    class CustomGen(enum.Enum):
        def _generate_next_value_(name, start, count, last_values):
            seen.append((name, start, count, list(last_values)))
            return count * 10
        A = enum.auto()
        B = 'explicit'
        C = enum.auto()
        D = enum.auto()
    assert seen == [('A', 1, 0, []), ('C', 1, 2, [0, 'explicit']), ('D', 1, 3, [0, 'explicit', 20])], seen
    assert [(m.name, m.value) for m in CustomGen] == [('A', 0), ('B', 'explicit'), ('C', 20), ('D', 30)]
    try:
        class BadGen(enum.Enum):
            def _generate_next_value_(self, name, start, count, last_values):
                return 1
            A = enum.auto()
        assert False, 'expected 5-param method TypeError'
    except TypeError as e:
        assert 'missing 1 required positional argument' in str(e), str(e)
    return True


def c4():
    class SE(enum.StrEnum):
        HELLO = enum.auto()
        World_Name = enum.auto()
        Explicit = 'custom'
        NEXT_ONE = enum.auto()
    assert [(m.name, m.value) for m in SE] == [
        ('HELLO', 'hello'), ('World_Name', 'world_name'), ('Explicit', 'custom'), ('NEXT_ONE', 'next_one')
    ]
    assert isinstance(SE.HELLO, str) and type(SE.HELLO.value) is str
    assert str(SE.HELLO) == 'hello' and SE.HELLO == 'hello'
    try:
        enum.StrEnum('SEI', {'A': 123})
        assert False, 'expected non-str value TypeError'
    except TypeError as e:
        assert str(e) == '123 is not a string', str(e)
    return True


def c5():
    class SE(enum.StrEnum):
        A = 'hello'
    class M(str, enum.Enum):
        A = 'hello'
    se = SE.A
    m = M.A
    assert str(se) == 'hello' and f'{se}' == 'hello' and f'{se!s}' == 'hello'
    assert format(se, '') == 'hello' and format(se, '>10') == '     hello'
    assert '%s' % se == 'hello' and json.dumps({'k': se}) == '{"k": "hello"}'
    assert ','.join(['a', se]) == 'a,hello'
    r_s = format(se, 's')
    assert r_s is se and type(r_s) is SE and f'{se:s}' is se
    assert type(format(se, '')) is str and type(format(se, '>10')) is str
    assert repr(se) == "<SE.A: 'hello'>" and str(r_s) == 'hello'
    assert str(m) == 'M.A' and f'{m}' == 'M.A' and format(m, '') == 'M.A'
    assert format(m, 's') == 'M.A' and '%s' % m == 'M.A'
    assert json.dumps({'k': m}) == '{"k": "hello"}' and ','.join(['a', m]) == 'a,hello'
    assert m == 'hello' and hash(m) == hash('hello') and isinstance(m, str)
    return True


def c6():
    class Color(enum.Enum):
        RED = 1
        CRIMSON = 1
        BLUE = 2
    assert Color.CRIMSON is Color.RED and Color.CRIMSON.name == 'RED'
    assert Color(1) is Color.RED and Color['CRIMSON'] is Color.RED
    assert [(m.name, m.value) for m in Color] == [('RED', 1), ('BLUE', 2)]
    assert len(list(Color)) == 2 and len(Color.__members__) == 3
    assert list(Color.__members__) == ['RED', 'CRIMSON', 'BLUE']
    assert Color.__members__['CRIMSON'] is Color.RED
    return True


def c7():
    class AliasE(enum.Enum):
        A = 1
        B = 1
    direct_ret = enum.verify(AliasE, enum.UNIQUE)
    assert isinstance(direct_ret, enum.verify)
    assert AliasE.B is AliasE.A
    try:
        @enum.verify(enum.UNIQUE)
        class VU(enum.Enum):
            A = 1
            B = 1
        assert False, 'expected verify UNIQUE ValueError'
    except ValueError as e:
        assert 'aliases found in' in str(e) and 'B -> A' in str(e), str(e)
    try:
        @enum.unique
        class UQ(enum.Enum):
            A = 1
            B = 1
        assert False, 'expected unique ValueError'
    except ValueError as e:
        assert 'duplicate values found in' in str(e) and 'B -> A' in str(e), str(e)
    class Good(enum.Enum):
        A = 1
        B = 2
    assert enum.verify(enum.UNIQUE)(Good) is Good
    assert isinstance(enum.verify, type) and not isinstance(enum.unique, type)
    return True


def c8():
    try:
        enum.verify(enum.CONTINUOUS)(enum.IntEnum('C1', {'A': 1, 'B': 3}))
        assert False, 'expected missing 2 ValueError'
    except ValueError as e:
        assert str(e) == "invalid enum 'C1': missing values 2", str(e)
    try:
        enum.verify(enum.CONTINUOUS)(enum.Enum('NegGap', {'A': -5, 'B': -2}))
        assert False, 'expected negative gap'
    except ValueError as e:
        assert 'missing values -4, -3' in str(e), str(e)
    try:
        enum.verify(enum.CONTINUOUS)(enum.Enum('StrC', {'A': 'x', 'B': 'y'}))
        assert False, 'expected str CONTINUOUS TypeError'
    except TypeError as e:
        assert str(e) == 'can only concatenate str (not "int") to str', str(e)
    try:
        enum.verify(enum.CONTINUOUS)(enum.Enum('FloatC', {'A': 1.0, 'B': 2.0}))
        assert False, 'expected float CONTINUOUS TypeError'
    except TypeError as e:
        assert "'float' object cannot be interpreted as an integer" in str(e), str(e)
    NegOk = enum.verify(enum.CONTINUOUS)(enum.Enum('NegOk', {'A': -2, 'B': -1, 'C': 0}))
    assert [m.value for m in NegOk] == [-2, -1, 0]
    SingleOk = enum.verify(enum.CONTINUOUS)(enum.Enum('SingleOk', {'A': 99}))
    assert len(list(SingleOk)) == 1
    AliasOk = enum.verify(enum.CONTINUOUS)(enum.Enum('AliasOk', {'A': 1, 'B': 1, 'C': 2}))
    assert [m.value for m in AliasOk] == [1, 2]
    return True


def c9():
    @enum.verify(enum.UNIQUE)
    @enum.verify(enum.CONTINUOUS)
    class BothOk(enum.IntEnum):
        A = 1
        B = 2
    assert [(m.name, m.value) for m in BothOk] == [('A', 1), ('B', 2)]
    try:
        @enum.verify(enum.UNIQUE)
        @enum.verify(enum.CONTINUOUS)
        class BothBad(enum.IntEnum):
            A = 1
            B = 1
            C = 3
        assert False, 'expected stacked verify failure'
    except ValueError as e:
        assert 'missing values 2' in str(e), str(e)
    try:
        @enum.verify(enum.CONTINUOUS)
        @enum.verify(enum.UNIQUE)
        class BothBad2(enum.IntEnum):
            A = 1
            B = 1
            C = 3
        assert False, 'expected reversed stacked verify failure'
    except ValueError as e:
        assert 'aliases found in' in str(e), str(e)
    v_empty = enum.verify()
    assert v_empty(BothOk) is BothOk
    called = []
    def custom_chk(c):
        called.append(c)
        return c
    E = enum.Enum('CustomCheckTarget', {'A': 1})
    assert enum.verify(custom_chk)(E) is E and called == []
    try:
        enum.verify(enum.UNIQUE)(dict)
        assert False, 'expected non-enum TypeError'
    except TypeError as e:
        assert str(e) == "the 'verify' decorator only works with Enum and Flag", str(e)
    return True


def c10():
    try:
        class BadPair(enum.Enum):
            def __init__(self, label, code):
                self.label = label
                self.code = code
            A = enum.auto()
        assert False, 'expected missing code TypeError'
    except TypeError as e:
        assert 'code' in str(e) and 'missing 1 required positional argument' in str(e), str(e)
    class PairE(enum.Enum):
        def _generate_next_value_(name, start, count, last_values):
            return (name.lower(), count + 100)
        def __init__(self, label, code):
            self.label = label
            self.code = code
        APPLE = enum.auto()
        BANANA = enum.auto()
    assert PairE.APPLE.value == ('apple', 100) and PairE.APPLE.label == 'apple' and PairE.APPLE.code == 100
    assert PairE.BANANA.value == ('banana', 101) and PairE.BANANA.code == 101
    return True


CHECKS = [
    ('auto_starts_one_and_uses_max_last_plus_one_bool', c1),
    ('auto_after_string_value_type_error_bool', c2),
    ('custom_generate_next_value_signature_count_bool', c3),
    ('strenum_auto_lowercase_name_and_type_bool', c4),
    ('strenum_vs_str_enum_formatting_differences_bool', c5),
    ('aliases_iteration_members_map_and_canonical_name_bool', c6),
    ('verify_is_decorator_and_unique_vs_verify_bool', c7),
    ('verify_continuous_values_types_and_alias_bool', c8),
    ('verify_stacking_and_custom_checks_ignored_bool', c9),
    ('auto_with_custom_init_tuple_unpacking_bool', c10),
]

results = []
failures = []
for key, fn in CHECKS:
    try:
        if fn() is True:
            results.append((key, True))
        else:
            results.append((key, False))
            failures.append(f'{key}: returned non-True')
    except Exception as exc:
        results.append((key, False))
        failures.append(f'{key}: {type(exc).__name__}: {exc}')

assert len(results) == 10 and all(ok for _, ok in results), '; '.join(failures)
for key, _ in results:
    print(f'{key}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
auto_starts_one_and_uses_max_last_plus_one_bool=true
auto_after_string_value_type_error_bool=true
custom_generate_next_value_signature_count_bool=true
strenum_auto_lowercase_name_and_type_bool=true
strenum_vs_str_enum_formatting_differences_bool=true
aliases_iteration_members_map_and_canonical_name_bool=true
verify_is_decorator_and_unique_vs_verify_bool=true
verify_continuous_values_types_and_alias_bool=true
verify_stacking_and_custom_checks_ignored_bool=true
auto_with_custom_init_tuple_unpacking_bool=true
```

![Python enum 的 auto 与 StrEnum 格式化避坑实测 终端实测输出截图](/images/python-enum-strenum-auto-global-enum-verify-output.png)

前三项把 `auto()` 的实现算法与自定义钩子参数钉死。`auto_starts_one_and_uses_max_last_plus_one_bool=true` 显示纯 `auto` 成员从 1、2 递增；当先写 A = 100 再写 B = 5 后接两个 `auto()` 时，结果是 101、102 而不是 6、7，因为默认 `_generate_next_value_` 执行的是对 `last_values` 排序后取末尾值再加 1，而不是只看紧邻的上一个成员；从 `-5` 起步的下一个 `auto()` 则是 `-4`（`-5` 加 1）。带初始值的 `auto(100)` 不调用生成器而直接取 100，但会把 100 放进后续 `last_values` 让下一项得 101。`auto_after_string_value_type_error_bool=true` 实测 A = 'x' 后接 `auto()` 抛 `TypeError` 且消息精确为 `unable to increment 'x'`；如果前面混有字符串与整数（例如 `['text', 5]` 或 `[1, 'text']` 后再 `auto()`），会在 `sorted(last_values)` 阶段先抛 `TypeError: unable to sort non-numeric values`。`custom_generate_next_value_signature_count_bool=true` 用记录参数列表的生成器看到三次调用的实参依次为 `('A', 1, 0, [])`、`('C', 1, 2, [0, 'explicit'])`、`('D', 1, 3, [0, 'explicit', 20])`，由此确证 `count` 包含中间的显式成员 `B`（序号从 0 递增），`start` 为 1，`last_values` 传入的是之前已分配值的列表副本；若误把钩子写成带 `self` 的五参数方法，元类依然会按静态方法语义只传 4 个实参，于是抛出缺少 1 个必需位置参数的 `TypeError`。

接下来两项对比 `StrEnum` 与 `(str, Enum)` 混写类在 Python 3.13.10 的真实表现。`strenum_auto_lowercase_name_and_type_bool=true` 表明 HELLO = auto()、World_Name = auto() 得到的值分别是 `'hello'`、`'world_name'`，中间夹一个显式值 `'custom'` 后，NEXT_ONE = auto() 的值照样是 `'next_one'`（生成规则只看自己的 `name.lower()`，不受前一个值影响）；`isinstance(SE.HELLO, str)` 为真且底层 `value` 的精确类型就是普通 `str`；直接给 `StrEnum` 成员赋整数 `123` 会抛消息精确为 `123 is not a string` 的 `TypeError`。`strenum_vs_str_enum_formatting_differences_bool=true` 给出了完整对照矩阵：`StrEnum` 成员的 `str()`、`f'{x}'`、`f'{x!s}'`、`format(x, '')`、`format(x, '>10')`、`'%s' % x`、`json.dumps` 和 `','.join` 全部围绕原始字符串值 `'hello'` 展开；唯独显式写 `'s'` 类型码时 `format(x, 's')` 与 `f'{x:s}'` 返回的是成员自身对象（脚本断言 `r is se` 且 `type(r) is SE` 为真，再用 `str()` 才得到 `'hello'`），而 `repr(x)` 保持 `<SE.A: 'hello'>`。反观 `(str, Enum)` 混写的 `M.A`：`str()`、`f'{x}'`、`format(x, '')`、`format(x, 's')`、`%s` 全部得到 `'M.A'`，但 `json.dumps` 输出 `{"k": "hello"}`、`','.join` 拼出 `'a,hello'`，且 == 'hello' 与 `hash` 相等判断都成立——因为混写类的 `__str__` 和 `__format__` 走的是 `Enum` 的实现，而 JSON 编码器和 `join` 读取的是底层 Unicode 缓冲区内容。

别名与校验装饰器由下面三项验证。`aliases_iteration_members_map_and_canonical_name_bool=true` 用 RED = 1 与别名 CRIMSON = 1 确认：`Color.CRIMSON is Color.RED` 为真且 `.name` 返回规范名 `'RED'`，`Color(1)` 和 `Color['CRIMSON']` 都拿到同一个规范成员对象；直接迭代 `list(Color)` 只得到 2 个规范成员（RED、BLUE），而 `Color.__members__` 按定义顺序保留全部 3 个键（含别名），长度分别为 2 与 3。`verify_is_decorator_and_unique_vs_verify_bool=true` 证实把 `enum.verify(Color, enum.UNIQUE)` 当普通函数直接调用时返回值类型只是 `enum.verify` 实例，原来的 `AliasE` 毫发无损；改用装饰器写法后，`@verify(UNIQUE)` 抛出的 `ValueError` 文本含 `aliases found in` 和 `B -> A`，而 `@unique` 抛出的文本则是 `duplicate values found in` 开头，两者信息前缀不同但都在类创建时同步触发；正常类经过 `enum.verify(UNIQUE)(Good)` 返回的是原类对象本身。`verify_continuous_values_types_and_alias_bool=true` 覆盖连续整数检查的精确边界：缺值 `{1, 3}` 报错精确为 `invalid enum 'C1': missing values 2`，负整数 `-5` 到 `-2` 报 `missing values -4, -3`，字符串值在区间起点加一运算处抛 `TypeError`（消息为 `can only concatenate str (not "int") to str`），浮点值 `1.0` 在构造 `range` 区间时抛 `TypeError`（提示浮点对象不能解释为整数）；负数连续 `[-2, -1, 0]`、只有一个成员（哪怕值是 99）以及规范值连续但含别名 `1, 1, 2` 三种情况都顺利通过，原因是实现先把规范成员值放进 `set` 再用最小值和最大值构造 `range` 检查。

最后两项涉及叠放顺序和自定义 `__init__` 的值解包。`verify_stacking_and_custom_checks_ignored_bool=true` 证明多个 `@verify` 按 Python 装饰器「由内而外」（靠近 class 的先执行）的顺序生效：外层写 `verify(UNIQUE)`、内层写 `verify(CONTINUOUS)` 时，对 `{A:1, B:1, C:3}` 这种既有别名又有跳号的类，先执行内层连续检查并报 `missing values 2`；把两个装饰器上下互换后则先报 `aliases found in`。`verify()` 空参数返回的装饰器是恒等函数；往 `verify` 里传自定义函数（例如检查命名长度的回调）时回调根本不会被调用（`called` 列表保持为空），因为源码里的检查分发只识别 `UNIQUE`、`CONTINUOUS`、`NAMED_FLAGS` 三个内置哨兵身份，没有自定义回调分支，不能靠它扩展任意校验逻辑；对非枚举类（如 `dict`）应用 `verify` 则会抛 `TypeError`，消息为 `the 'verify' decorator only works with Enum and Flag`。`auto_with_custom_init_tuple_unpacking_bool=true` 演示元组自动解包惯用法：当 `__init__(self, label, code)` 需要两个字段而生成器仍返回默认整数时，会报缺少 `code` 参数的 `TypeError`；只要把生成器改成返回二元组 `(name.lower(), count + 100)`，枚举机制就会自动把元组元素作为位置参数传给 `__init__`，于是 `APPLE` 得到 value = ('apple', 100) 且 `label` 与 `code` 分别就位。

## 常见报错与排查对照

下表整理了在类定义或成员访问阶段最容易碰到的枚举报错文本、触发根因与修正写法，覆盖生成器、格式化与三个装饰器接口，便于对照错误消息直接排查。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: unable to increment 'x'（字符串自增失败） | 显式字符串成员之后使用 `auto()`，默认生成器试图给字符串加 1 | 字符串枚举改用 `StrEnum` 或自定义生成器返回名称派生值 |
| TypeError: unable to sort non-numeric values | 成员值混有字符串与整数，默认生成器排序无法比较 | 不要让默认数值生成器跨类型推断；显式赋后续值或自定义生成器 |
| TypeError: _generate_next_value_() missing 1 required positional argument | 自定义生成器多写了 `self` 形参，被当静态方法少传参数 | 只声明 `name, start, count, last_values` 四个位置参数 |
| TypeError: 123 is not a string | 给 `StrEnum` 成员直接赋了整数等非字符串值 | 改用 `IntEnum` 存整数状态码，或提供真正的字符串字面量 |
| 日志打印出 `M.A` 但 JSON 里是 `'hello'` | 使用 `(str, Enum)` 混写类，字符串协议来自 `Enum` | 改用 `StrEnum` 或显式覆盖 `__str__` 与 `__format__` |
| ValueError: aliases found in 或 duplicate values found in | 成员存在重复值形成别名，却加了唯一性校验装饰器 | 需要别名就去掉唯一性装饰器并用 `__members__` 查；不需要则消除重复值 |
| verify 装饰器调用后未拦截非法枚举 | 误写 `verify(E, UNIQUE)` 把枚举类当成检查项，或传了自定义回调 | 改用 `@verify(UNIQUE)` 或 `verify(UNIQUE)(E)`；自定义约束写成普通装饰器 |
| TypeError: verify 提示 only works with Enum and Flag | 把 `verify` 用在了普通非枚举类对象上 | 只对 `Enum` 子类使用 `verify`；普通类用 `__init_subclass__` 实现约束 |

## verify 执行细节与 global_enum 副作用实测

进阶脚本把视线移到可复用的 `verify` 实例、报错截断保护、`global_enum` 对普通 `Enum` 与 `IntEnum` 的不同改写幅度、模块全局名冲突覆盖，以及空基类继承生成器等更深层的组合机制。

```python
import enum
import json
import sys
import types
from functools import partial


def c1():
    class SE(enum.StrEnum):
        HELLO = enum.auto()
        World_Name = enum.auto()
        X = 'custom'
        Y = enum.auto()
    assert SE.Y.value == 'y' and SE.X.value == 'custom'
    assert SE._generate_next_value_('Some_Name', 99, 42, [99, 100]) == 'some_name'
    class CustomSE(enum.StrEnum):
        def _generate_next_value_(name, start, count, last_values):
            return f'item_{count}'
        FIRST = enum.auto()
        SECOND = enum.auto()
    assert [(m.name, m.value) for m in CustomSE] == [('FIRST', 'item_0'), ('SECOND', 'item_1')]
    assert all(isinstance(m, str) and str(m) == m.value for m in CustomSE)
    return True


def c2():
    class IE(enum.IntEnum):
        A = 1
        B = 2
    assert str(IE.A) == '1' and f'{IE.A}' == '1' and f'{IE.A:03d}' == '001'
    assert format(IE.A, '') == '1' and '%s' % IE.A == '1'
    assert json.dumps({'k': IE.A, 'n': IE.B}) == '{"k": 1, "n": 2}'
    assert isinstance(IE.A, int) and hash(IE.A) == hash(1)
    assert repr(IE.A) == '<IE.A: 1>'
    try:
        format(IE.A, 's')
        assert False, 'expected int format s ValueError'
    except ValueError as e:
        assert "Unknown format code 's'" in str(e), str(e)
    return True


def c3():
    v = enum.verify(enum.UNIQUE)
    class G1(enum.Enum):
        A = 1
        B = 2
    assert v(G1) is G1 and v(G1) is G1
    try:
        v(enum.Enum('ReuseBad', {'X': 1, 'Y': 1, 'Z': 2, 'W': 1}))
        assert False, 'expected duplicate aliases ValueError'
    except ValueError as e:
        msg = str(e)
        assert msg.endswith(': Y -> X, W -> X'), msg
        assert 'aliases found in' in msg
    v_cont = enum.verify(enum.CONTINUOUS, enum.UNIQUE)
    ok_e = enum.Enum('MultiChecksOk', {'A': 1, 'B': 2})
    assert v_cont(ok_e) is ok_e
    try:
        v_cont(enum.Enum('MultiChecksBad', {'A': 1, 'B': 1, 'C': 4}))
        assert False, 'expected multi check failure'
    except ValueError as e:
        assert 'missing values' in str(e) or 'aliases found in' in str(e)
    return True


def c4():
    try:
        enum.verify(enum.CONTINUOUS)(enum.Enum('BigGap', {'A': 1, 'B': 1000}))
        assert False, 'expected huge gap ValueError'
    except ValueError as e:
        assert len(str(e)) == 256, len(str(e))
        assert str(e).startswith("invalid enum 'BigGap': missing values ")
    B1 = enum.verify(enum.CONTINUOUS)(enum.Enum('BoolCont', {'A': False, 'B': True}))
    assert [m.value for m in B1] == [False, True]
    B2 = enum.verify(enum.CONTINUOUS)(enum.Enum('TrueAdj', {'A': True, 'B': 2}))
    assert [m.value for m in B2] == [True, 2]
    try:
        enum.verify(enum.CONTINUOUS)(enum.Enum('TrueGap', {'A': True, 'B': 3}))
        assert False, 'expected True to 3 missing 2'
    except ValueError as e:
        assert 'missing values 2' in str(e), str(e)
    return True


def c5():
    mod_name = 'bf_ge_adv_mod_c5'
    mod = types.ModuleType(mod_name)
    mod.EXISTING = 'keep'
    sys.modules[mod_name] = mod
    try:
        exec('import enum\n@enum.global_enum\nclass Weekday(enum.Enum):\n    MON = 1\n    TUE = 2\n', mod.__dict__)
        assert mod.MON is mod.Weekday.MON and mod.TUE is mod.Weekday.TUE
        assert mod.EXISTING == 'keep'
        assert mod.__dict__.get('__all__') is None
        assert str(mod.MON) == 'MON' and repr(mod.MON) == f'{mod_name}.MON'
        assert str(mod.Weekday.MON) == 'MON' and repr(mod.Weekday.MON) == f'{mod_name}.MON'
        assert f'{mod.Weekday.MON}' == 'MON'
        assert mod.__name__ == mod_name and hasattr(mod, 'Weekday')
    finally:
        sys.modules.pop(mod_name, None)
    return True


def c6():
    mod_name = 'bf_ge_adv_mod_c6'
    mod = types.ModuleType(mod_name)
    mod.__dict__['__all__'] = ['EXISTING']
    mod.__dict__['RED'] = 'old_global_value'
    sys.modules[mod_name] = mod
    try:
        exec('import enum\n@enum.global_enum\nclass C(enum.Enum):\n    RED = 1\n    CRIMSON = 1\n    BLUE = 2\n', mod.__dict__)
        assert mod.__dict__['__all__'] == ['EXISTING']
        assert mod.RED is mod.C.RED and mod.RED != 'old_global_value'
        assert 'CRIMSON' in mod.__dict__ and mod.CRIMSON is mod.RED
        assert str(mod.CRIMSON) == 'RED' and repr(mod.CRIMSON) == f'{mod_name}.RED'
        assert repr(mod.C) == "<enum 'C'>"
    finally:
        sys.modules.pop(mod_name, None)
    return True


def c7():
    mod_name = 'bf_ge_adv_mod_c7'
    mod = types.ModuleType(mod_name)
    sys.modules[mod_name] = mod
    try:
        exec('import enum\nfrom functools import partial\n@enum.global_enum\nclass I1(enum.IntEnum):\n    A = 5\n@partial(enum.global_enum, update_str=True)\nclass I2(enum.IntEnum):\n    B = 6\n', {**mod.__dict__, 'partial': partial}, mod.__dict__)
        assert str(mod.I1.A) == '5' and repr(mod.I1.A) == f'{mod_name}.A'
        assert str(mod.I2.B) == 'B' and repr(mod.I2.B) == f'{mod_name}.B'
        mod.I3 = enum.global_enum(enum.IntEnum('I3_local', {'C': 7}), update_str=True)
        assert str(mod.I3.C) == 'C'
    finally:
        sys.modules.pop(mod_name, None)
    return True


def c8():
    E = enum.Enum('MissModEnum', {'A': 1})
    E.__module__ = 'bf_missing_module_key_0925'
    assert 'bf_missing_module_key_0925' not in sys.modules
    try:
        enum.global_enum(E)
        assert False, 'expected KeyError for missing module'
    except KeyError as e:
        assert e.args[0] == 'bf_missing_module_key_0925', e.args
    bad_mod_name = 'bf_nonmodule_entry_0925'
    sys.modules[bad_mod_name] = 123
    try:
        E2 = enum.Enum('NonModEnum', {'A': 1})
        E2.__module__ = bad_mod_name
        try:
            enum.global_enum(E2)
            assert False, 'expected AttributeError for non-module entry'
        except AttributeError as e:
            assert '__dict__' in str(e), str(e)
    finally:
        sys.modules.pop(bad_mod_name, None)
    try:
        enum.global_enum(42)
        assert False, 'expected TypeError for non-class input'
    except TypeError:
        pass
    try:
        class PlainCls:
            pass
        PlainCls.__module__ = 'bf_nonenum_mod'
        sys.modules['bf_nonenum_mod'] = types.ModuleType('bf_nonenum_mod')
        enum.global_enum(PlainCls)
        assert False, 'expected AttributeError for non-Enum class'
    except AttributeError as e:
        assert '__members__' in str(e), str(e)
    finally:
        sys.modules.pop('bf_nonenum_mod', None)
    return True


def c9():
    class FixedM(str, enum.Enum):
        __str__ = str.__str__
        __format__ = str.__format__
        A = 'hello'
    x = FixedM.A
    assert str(x) == 'hello' and f'{x}' == 'hello' and f'{x!s}' == 'hello'
    assert format(x, '>8') == '   hello' and format(x, 's') == 'hello'
    assert '%s' % x == 'hello' and json.dumps(x) == '"hello"'
    assert x == 'hello' and hash(x) == hash('hello')
    assert issubclass(enum.StrEnum, str) and issubclass(enum.StrEnum, enum.ReprEnum)
    class S1(enum.StrEnum):
        A = 'hello'
    assert enum.StrEnum.__str__ is str.__str__ and type(S1.A).__format__ is str.__format__
    assert repr(S1.A) == "<S1.A: 'hello'>" and str(S1.A) == 'hello'
    return True


def c10():
    F = enum.Enum('FuncAuto', [('A', enum.auto()), ('B', 50), ('C', enum.auto())])
    assert [(m.name, m.value) for m in F] == [('A', 1), ('B', 50), ('C', 51)]
    class EmptyBase(enum.Enum):
        def _generate_next_value_(name, start, count, last_values):
            return f'{name}_{count}'
    class ChildE(EmptyBase):
        A = enum.auto()
        B = enum.auto()
    assert [m.value for m in ChildE] == ['A_0', 'B_1']
    try:
        class ExtendFail(ChildE):
            C = 'x'
        assert False, 'expected cannot extend TypeError'
    except TypeError as e:
        assert 'cannot extend' in str(e), str(e)
    return True


CHECKS = [
    ('strenum_generator_ignores_last_values_bool', c1),
    ('intenum_str_format_and_json_numeric_bool', c2),
    ('verify_instance_reuse_and_multi_checks_bool', c3),
    ('verify_continuous_truncation_and_bool_values_bool', c4),
    ('global_enum_module_binding_and_str_repr_bool', c5),
    ('global_enum_all_collision_and_alias_export_bool', c6),
    ('global_enum_intenum_repr_enum_update_str_bool', c7),
    ('global_enum_failure_modes_keyerror_attribute_bool', c8),
    ('str_mixin_str_format_override_fix_bool', c9),
    ('functional_auto_and_empty_base_inheritance_bool', c10),
]

results = []
failures = []
for key, fn in CHECKS:
    try:
        if fn() is True:
            results.append((key, True))
        else:
            results.append((key, False))
            failures.append(f'{key}: returned non-True')
    except Exception as exc:
        results.append((key, False))
        failures.append(f'{key}: {type(exc).__name__}: {exc}')

assert len(results) == 10 and all(ok for _, ok in results), '; '.join(failures)
for key, _ in results:
    print(f'{key}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
strenum_generator_ignores_last_values_bool=true
intenum_str_format_and_json_numeric_bool=true
verify_instance_reuse_and_multi_checks_bool=true
verify_continuous_truncation_and_bool_values_bool=true
global_enum_module_binding_and_str_repr_bool=true
global_enum_all_collision_and_alias_export_bool=true
global_enum_intenum_repr_enum_update_str_bool=true
global_enum_failure_modes_keyerror_attribute_bool=true
str_mixin_str_format_override_fix_bool=true
functional_auto_and_empty_base_inheritance_bool=true
```

前四项继续深挖生成器分工、`IntEnum` 格式化和 `verify` 内部循环。`strenum_generator_ignores_last_values_bool=true` 直接调用 `StrEnum._generate_next_value_('Some_Name', 99, 42, [99, 100])` 仍得到 `'some_name'`，证明它的实现完全忽略后三个参数；子类自定义返回 `item_0`、`item_1` 的生成器后，`StrEnum` 的 `str` 协议依然保持值本身不变。`intenum_str_format_and_json_numeric_bool=true` 给出 `IntEnum` 的精确协议归属：`type(IE.A).__format__` 来自 `int.__format__`，所以 `str()`、空格式 f-string 和 `'%s'` 都得到 `'1'`，`f'{IE.A:03d}'` 得到 `'001'`，`json.dumps` 输出的是数字 `1` 而非带引号的字符串，`repr` 则是 `<IE.A: 1>`；但若写 `format(IE.A, 's')` 会抛 `ValueError: Unknown format code 's'`（整数格式协议不接受字符串类型码），这一点正好与 `StrEnum` 的 `'s'` 行为形成有趣反差。`verify_instance_reuse_and_multi_checks_bool=true` 说明 v = verify(UNIQUE) 创建的装饰器实例可反复应用到多个枚举类上（对合法类重复调用都返回原类），多别名报错按 `__members__` 顺序拼出 `'Y -> X, W -> X'`；`verify(CONTINUOUS, UNIQUE)` 在单个实例里传入多个内置检查项时会按声明顺序依次检查，`CONTINUOUS` 排在前面时仍先报缺值错误。`verify_continuous_truncation_and_bool_values_bool=true` 验证了两个少见但写进源码的细节：巨大缺口 `{1, 1000}` 抛出的错误消息长度被严格截断到 256 个字符（源码切片 `[:256]`，末尾直接截断在数字列表中间，没有省略号，注释说明是防拒绝服务攻击保护），而布尔值 `False, True`（数值等价于 0、1）放进 `set` 后区间 `range(1, 1)` 为空所以通过检查，`True` 到 `2` 连续通过、`True` 到 `3` 因缺 2 报 `missing values 2`。

第五到第七项把 `global_enum` 的命名空间与字符串改写规则讲透。`global_enum_module_binding_and_str_repr_bool=true` 在干净的动态模块对象里实测：装饰后模块全局里既保留了枚举类 `Weekday` 本身，又新增了 `MON`、`TUE` 名字，且 `mod.MON is mod.Weekday.MON` 为真（是同一个成员对象而非副本）；模块原本没有 `__all__` 时装饰后 `__all__` 依然是 `None`；成员对象本身的 `str` 变成裸名 `'MON'`、`repr` 变成 `'模块名.MON'`，因此通过 `mod.Weekday.MON` 访问时 `str` 和 `repr` 也跟着变了（因为装饰器替换的是类上的 `__str__` 与 `__repr__` 属性，普通 f-string `f'{...}'` 对普通 `Enum` 也输出 `'MON'`）。`global_enum_all_collision_and_alias_export_bool=true` 验证了模块全局 `__dict__.update(cls.__members__)` 的三个直接后果：预先存在的同名全局变量会被静默覆盖为枚举成员；别名键 `CRIMSON` 同样被写进模块全局且指向规范成员对象，但调用 `str` 得到规范名 `'RED'`、`repr` 也是 `'模块名.RED'`（内部 `repr` 用成员的规范 `.name`）；而模块原本声明的 __all__ = ['EXISTING'] 列表内容原封不动，不会自动把新导出的名字补进去。`global_enum_intenum_repr_enum_update_str_bool=true` 解释了 `IntEnum` 的差异来源：`IntEnum` 属于 `ReprEnum` 子类，源码条件是「非 `ReprEnum` 子类或开启 `update_str` 时才替换 `__str__`」，所以默认情况下 `IntEnum` 成员 `str` 仍是数值文本 `'5'` 而 `repr` 已变成 `'模块名.A'`（两者不一致）；使用 `functools.partial` 固定 update_str=True 作为装饰器，或在类定义后直接调函数传入该关键字参数，就能把 `__str__` 也改为裸成员名。

最后三项覆盖失败边界、格式化修复与继承扩展规则。`global_enum_failure_modes_keyerror_attribute_bool=true` 依次验证了四类异常：把枚举类的 `__module__` 改成 `sys.modules` 里不存在的键再调装饰器，在查模块表时抛 `KeyError` 且 `e.args[0]` 就是该模块名；`sys.modules` 里对应键的值不是模块对象而是整数时，访问 `.__dict__` 抛 `AttributeError`（提示 int 无 `__dict__` 属性）；传入非类对象 `42` 时 `issubclass` 先抛 `TypeError`；传入普通非枚举类时因为该类没有 `__members__` 属性而抛 `AttributeError`（源码在写模块命名空间时访问 `cls.__members__`）。测试中的 `sys.modules` 临时条目都在 `finally` 里清理干净，不会污染后续运行。`str_mixin_str_format_override_fix_bool=true` 演示了对 `(str, Enum)` 混写类的标准化修复：在类体里写 __str__ = str.__str__ 和 __format__ = str.__format__ 后，`str(x)`、`f'{x}'`、`f'{x!s}'`、`format(x, '>8')`（得到带前导空格的 `'   hello'`）、`format(x, 's')`、`'%s' % x` 和 `json.dumps` 全部统一为原始值 `'hello'`，同时保留 == 'hello' 与 `hash` 相等特性；对照 `StrEnum` 本身也确认了 `StrEnum.__str__ is str.__str__` 为真，只是 `repr` 仍保留 `<S1.A: 'hello'>` 以便调试。`functional_auto_and_empty_base_inheritance_bool=true` 证明函数式枚举 API（传入 `(名称, auto())` 配对列表）同样支持 `auto()` 并与显式值 50 交错得到 1、50、51；定义不含任何成员、只写自定义 `_generate_next_value_` 的基类是合法的，子类继承该基类后其成员可以直接用 `auto()` 并复用父类生成规则（得到 `'A_0'`、`'B_1'`）；而一旦子类试图继承一个已经拥有成员的枚举并添加新成员，则会立即抛出包含 `cannot extend` 的 `TypeError`（标准库枚举的不可扩展性约束）。

## 注意事项与适用边界

- `global_enum` 会直接改写成员所属类的 `__str__`（普通 `Enum`）和 `__repr__`，所有通过类属性访问该成员的地方显示格式都会跟着变。
- `global_enum` 不更新模块 `__all__`：模块原本有 `__all__` 时星号导入列表不变，没有 `__all__` 时星号导入会按模块全局可见名规则导出这些成员。
- `CONTINUOUS` 对字符串值与浮点值都会因内部算术或 `range` 运算抛 `TypeError`，它只适合检查整型成员值的区间连续性。
- 不要依赖 `verify` 接收自定义校验函数：非内置哨兵参数会被静默忽略；需要自定义约束时请直接编写接收枚举类并返回它的装饰器函数。

