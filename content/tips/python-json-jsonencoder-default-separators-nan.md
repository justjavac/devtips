---
title: JSONEncoder 定制编码：default 与分隔符优先级实测
slug: python-json-jsonencoder-default-separators-nan
summary: 掌握 JSONEncoder 的 cls、default、分隔符优先级与排序键规则，避开编码期隐性异常。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-25'
publishedAt: '2026-09-25'
tags:
- python
- json
- jsonencoder
- serialization
- stdlib
---

本篇聚焦 Python 标准库编码器 `json.JSONEncoder` 与 `json.dumps` 的编码侧参数、继承定制和增量输出机制，帮助你在给业务对象、字典键和浮点特殊值做序列化时准确预判输出格式与异常类型。

很多开发者只在遇到 `TypeError` 时随手写一个 `default` 函数把对象转成字典，却忽略了编码器内部的几条执行顺序规则。`default` 只管值不管键，它返回的新对象如果仍不可序列化会被再次送进 `default`，一旦每次返回不同的新实例就会一路递归到 `RecursionError`；而排序键开关的排序动作发生在键被转成字符串之前，混合字符串与整数键会直接抛比较异常，纯整数键则按数值大小排完序再转成 1、2、10 对应的字符串键。

参数优先级是第二个高频踩坑点。在 `JSONEncoder.__init__` 源码里，只要显式传了 `separators` 就会同时覆盖项分隔符和键分隔符两个实例属性；若不传 `separators` 而传了非 `None` 的 `indent`，项分隔符会被重置为逗号而键分隔符保持冒号加空格。这意味着子类里写死的类属性 `item_separator` 只在默认分隔符且 `indent` 为空时原样生效，一旦启用缩进，子类自定义的项分隔符就会被悄悄改掉。

本篇所有结论都在本机 Windows 环境的 Python 3.13.10 上实际运行验证。你会看到 `indent` 为负数、零、负整数或字符串时的真实输出，`skipkeys` 与键排序叠加时的比较报错，非标准浮点值在键与值两个位置的不同待遇，关闭循环检查后自引用列表引发的 `RecursionError`，以及 `encode`、`iterencode` 和 `json.dump` 在异常抛出时机与流式写出上的本质区别。

## 操作与核心参数

下面这段 Python 代码直接演示编码侧最常用的几组参数与子类定制：自定义 `cls` 子类接收额外构造参数、紧凑与缩进分隔符的组合差异、`int` 键在 `sort_keys` 下的排序顺序、`skipkeys` 与 `allow_nan` 的报错边界以及 `iterencode` 拼接一致性。运行后观察各行的精确字符串与报错信息，无需创建任何临时文件。

```python
import json
from dataclasses import dataclass

@dataclass
class Point:
    x: int
    y: int

class PointEncoder(json.JSONEncoder):
    def __init__(self, *args, tag='pt', **kwargs):
        super().__init__(*args, **kwargs)
        self.tag = tag

    def default(self, o):
        if isinstance(o, Point):
            return [self.tag, o.x, o.y]
        return super().default(o)

print('cls_custom_kw:', json.dumps(Point(3, 4), cls=PointEncoder, tag='XY'))
print('compact_sep:', json.dumps({'a': 1, 'b': [1, 2]}, separators=(',', ':')))
print('indent2_default:', ascii(json.dumps({'a': 1, 'b': 2}, indent=2)))
print('indent2_compact:', ascii(json.dumps({'a': 1, 'b': 2}, indent=2, separators=(',', ':'))))
print('sort_int_keys:', json.dumps({1: 'a', 10: 'b', 2: 'c'}, sort_keys=True))
print('skipkeys_tuple:', json.dumps({(1, 2): 'drop', 'keep': 7}, skipkeys=True))

try:
    json.dumps({'k': object()}, skipkeys=True)
except TypeError as e:
    print('skipkeys_value_err:', str(e))

try:
    json.dumps(float('nan'), allow_nan=False)
except ValueError as e:
    print('allow_nan_err:', str(e))

emoji = chr(0x1F600)
print('emoji_ascii_inner_len:', len(json.dumps(emoji)) - 2)
print('emoji_raw_inner_len:', len(json.dumps(emoji, ensure_ascii=False)) - 2)
enc = json.JSONEncoder(indent=2)
parts = list(enc.iterencode({'n': [1, 2, 3]}))
print('iterencode_join_ok:', ''.join(parts) == enc.encode({'n': [1, 2, 3]}))
```

| 本机实测行为与边界 | 默认值与语法角色 | 本机实测行为与边界 |
|---|---|---|
| `cls` 与自定义 `__init__` | 默认 `cls=None` 用内置 `JSONEncoder`；可传子类或工厂 callable | `dumps` 把全部关键字参数（含扩展键）传给 `cls(**kw).encode(obj)`；未声明扩展键的类会抛 `TypeError` |
| `default` 回调参数或 `default` 方法 | 默认抛 `TypeError`；约定返回一个可 JSON 序列化的替代对象 | 只管字典值不管键；返回的新对象若仍不可序列化会再次触发 `default`，自返回触发循环检测 |
| `separators` 二元分隔符元组 | 默认在 `indent` 为空时为 `(', ', ': ')`，有缩进时为 `(',', ': ')` | 显式传入同时覆盖两个分隔符属性；长度不是 2 的元组在构造时抛 `ValueError` 解包错误 |
| 类属性 `item_separator` 与 `key_separator` | 类级默认属性；对应的还有键分隔符，无内置缩进属性 | 子类可改写作默认值；但未传 `separators` 而传了 `indent` 时项分隔符被重置为逗号 |
| `indent` 缩进级别参数或缩进字符串 | 默认 `None` 单行输出；接受 `int` 或 `str` | `0` 与负数都换行但零空格缩进；字符串按嵌套深度重复拼接；传浮点 `1.5` 抛 `TypeError` |
| `skipkeys` 与 `sort_keys` | 默认都为 `False`；分别控制跳过非基本键与字典键排序 | `skipkeys` 不跳过非法值；混合不可比较键在排序阶段先抛 `TypeError`，先于键跳过逻辑 |
| `allow_nan` 与 `check_circular` | 默认都为 `True`（兼容 JS 特殊浮点 token 并启用环检测） | 严格模式对非有限浮点键与值都抛 `ValueError`；关环检测后自引用容器抛 `RecursionError` |

## 给微服务事件流定制带类型的 JSON 编码器

假设你在维护一个订单事件上报服务：事件负载里既有 `@dataclass` 定义的坐标或金额值对象，也有标签集合 `set`，还有少量的扩展字段字典。团队最初的做法是在业务代码各处手动调用转换函数把对象拍平再交给 `json.dumps`，结果字段口径分散在十几个文件里，新增字段时经常漏改，还有人为了绕过报错把 `default=str` 全局用上，导致数字字段被悄悄变成字符串，下游反序列化后类型全乱。

更稳妥的做法是集中定义一个继承自 `json.JSONEncoder` 的子类：重写 `default(self, o)` 只处理团队明确认识的值对象类型（例如把 `Point` 转成带类型标签的列表或字典、把 `set` 转成排序后的列表以保证跨进程输出稳定），遇到不认识的类型一律调用 `super().default(o)` 抛出标准 `TypeError`，绝不返回兜底字符串。如果需要给不同业务线打不同的标记前缀，在子类 `__init__` 里增加带默认值的关键字参数并通过 `**kwargs` 透传给父类构造器，调用方通过 `dumps` 的 `cls` 与扩展键就能把自定义参数一路传进实例，不必污染模块级全局状态。

上线前还要把编码期的几个边界对齐：若事件字典的键来自外部动态构造且可能混入元组键，优先在业务侧清洗键而不是盲开 `skipkeys`，因为 `skipkeys` 并不会替你跳过值为非法对象的情况，且与键排序开关同用时混合键仍会在排序比较时报错。需要与外部严格 JSON 解析器交互时显式关闭 `allow_nan` 让 `nan` 或 `inf` 在发送前暴露为 `ValueError`。大报文走流式输出时可以直接用 `json.dump` 把多个块写入文件对象，或用 `list(enc.iterencode(obj))` 拿到分块结果后自行组装到网络缓冲区，同时牢记先拿全数据或先本地编码校验，避免网络写了一半才抛错。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import json
from dataclasses import dataclass


@dataclass
class Point:
    x: int
    y: int


def default_point_set(o):
    if isinstance(o, Point):
        return {'x': o.x, 'y': o.y}
    if isinstance(o, set):
        return sorted(o)
    raise TypeError(f'Object of type {type(o).__name__} is not JSON serializable')


class PrefixEncoder(json.JSONEncoder):
    def __init__(self, *args, prefix='P', **kwargs):
        super().__init__(*args, **kwargs)
        self.prefix = prefix

    def default(self, o):
        if isinstance(o, Point):
            return [self.prefix, o.x, o.y]
        return super().default(o)


class SepEncoder(json.JSONEncoder):
    item_separator = '|'
    key_separator = '='


def c1():
    s = json.dumps({'p': Point(1, 2), 'tags': {3, 1, 2}}, default=default_point_set, sort_keys=True)
    assert s == '{"p": {"x": 1, "y": 2}, "tags": [1, 2, 3]}', s
    assert json.loads(s) == {'p': {'x': 1, 'y': 2}, 'tags': [1, 2, 3]}
    return True


def c2():
    try:
        json.dumps(Point(1, 2))
        assert False, 'expected TypeError without default'
    except TypeError as e:
        assert str(e) == 'Object of type Point is not JSON serializable', str(e)
    try:
        json.dumps(Point(1, 2), default=lambda o: o)
        assert False, 'expected circular ValueError'
    except ValueError as e:
        assert str(e) == 'Circular reference detected', str(e)
    try:
        json.dumps(Point(1, 2), default=lambda o: o, check_circular=False)
        assert False, 'expected RecursionError'
    except RecursionError as e:
        assert 'maximum recursion depth exceeded' in str(e), str(e)
    def boom(o):
        raise RuntimeError('custom_boom')
    try:
        json.dumps(Point(1, 2), default=boom)
        assert False, 'expected RuntimeError'
    except RuntimeError as e:
        assert str(e) == 'custom_boom', str(e)
    fixed = object()
    try:
        json.dumps({'k': object()}, default=lambda o: fixed)
        assert False, 'expected fixed object circular'
    except ValueError as e:
        assert str(e) == 'Circular reference detected', str(e)
    return True


def c3():
    s = json.dumps(Point(7, 8), cls=PrefixEncoder, prefix='PT', sort_keys=True)
    assert s == '["PT", 7, 8]', s
    assert json.dumps({'a': 1}, cls=lambda **kw: PrefixEncoder(**kw), prefix='Z') == '{"a": 1}'
    try:
        json.dumps({'a': 1}, cls=json.JSONEncoder, prefix='PT')
        assert False, 'expected unexpected kw TypeError'
    except TypeError as e:
        assert 'prefix' in str(e) and 'unexpected keyword argument' in str(e), str(e)
    try:
        json.dumps({'a': 1}, cls=123)
        assert False, 'expected non-callable cls TypeError'
    except TypeError as e:
        assert "'int' object is not callable" in str(e), str(e)
    return True


def c4():
    assert not hasattr(json.JSONEncoder, 'item_indent')
    s0 = json.dumps({'a': 1, 'b': 2}, cls=SepEncoder)
    assert s0 == '{"a"=1|"b"=2}', s0
    s2 = json.dumps({'a': 1, 'b': 2}, cls=SepEncoder, indent=2)
    assert s2 == '{\n  "a"=1,\n  "b"=2\n}', ascii(s2)
    s3 = json.dumps({'a': 1, 'b': 2}, cls=SepEncoder, separators=(', ', ': '))
    assert s3 == '{"a": 1, "b": 2}', s3
    return True


def c5():
    assert json.dumps({(1, 2): 'a', 'k': 1}, skipkeys=True) == '{"k": 1}'
    assert json.dumps({(1, 2): 'a'}, skipkeys=True) == '{}'
    try:
        json.dumps({(1, 2): 'a'}, skipkeys=False)
        assert False, 'expected tuple key TypeError'
    except TypeError as e:
        assert str(e) == 'keys must be str, int, float, bool or None, not tuple', str(e)
    try:
        json.dumps({'k': object()}, skipkeys=True)
        assert False, 'expected value TypeError despite skipkeys'
    except TypeError as e:
        assert str(e) == 'Object of type object is not JSON serializable', str(e)
    try:
        json.dumps({(1, 2): 'a', 'k': 1}, skipkeys=True, sort_keys=True)
        assert False, 'expected sort TypeError with tuple key'
    except TypeError as e:
        assert "'<' not supported between instances of" in str(e), str(e)
    assert json.dumps({(2,): 'b', (1,): 'a'}, skipkeys=True, sort_keys=True) == '{}'
    return True


def c6():
    assert json.dumps({1: 'a', 10: 'b', 2: 'c'}, sort_keys=True) == '{"1": "a", "2": "c", "10": "b"}'
    assert json.dumps({'1': 'a', '10': 'b', '2': 'c'}, sort_keys=True) == '{"1": "a", "10": "b", "2": "c"}'
    assert json.dumps({1: 'a', 10: 'b', 2: 'c'}, sort_keys=False) == '{"1": "a", "10": "b", "2": "c"}'
    try:
        json.dumps({'1': 'a', 2: 'b'}, sort_keys=True)
        assert False, 'expected mixed key sort TypeError'
    except TypeError as e:
        assert "'<' not supported between instances of" in str(e), str(e)
    dup_s = json.dumps({'1': 'a', 1: 'b'}, sort_keys=False)
    assert dup_s == '{"1": "a", "1": "b"}', dup_s
    assert json.loads(dup_s) == {'1': 'b'}
    return True


def c7():
    assert json.dumps({True: 1, False: 2, None: 3, 2.5: 4, -3: 5}) == '{"true": 1, "false": 2, "null": 3, "2.5": 4, "-3": 5}'
    assert json.dumps({float('nan'): 'n', (1,): 't'}, skipkeys=True) == '{"NaN": "n"}'
    assert json.dumps({float('inf'): 'i'}) == '{"Infinity": "i"}'
    try:
        json.dumps({float('nan'): 'n'}, allow_nan=False)
        assert False, 'expected nan key allow_nan ValueError'
    except ValueError as e:
        assert str(e) == 'Out of range float values are not JSON compliant: nan', str(e)
    return True


def c8():
    obj = {'a': 1, 'b': [1, 2]}
    assert json.dumps(obj, indent=None) == '{"a": 1, "b": [1, 2]}'
    expected_zero = '{\n"a": 1,\n"b": [\n1,\n2\n]\n}'
    assert json.dumps(obj, indent=0) == expected_zero
    assert json.dumps(obj, indent=-1) == expected_zero
    expected_dash = '{\n--"a": 1,\n--"b": [\n----1,\n----2\n--]\n}'
    assert json.dumps(obj, indent='--') == expected_dash
    assert json.dumps(obj, indent=2) == '{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}'
    try:
        json.dumps(obj, indent=1.5)
        assert False, 'expected float indent TypeError'
    except TypeError as e:
        assert "can't multiply sequence by non-int of type 'float'" in str(e), str(e)
    return True


def c9():
    s_ascii = json.dumps('\U0001F600')
    assert s_ascii == '"\\ud83d\\ude00"', ascii(s_ascii)
    assert len(s_ascii) == 14 and all(ord(ch) < 128 for ch in s_ascii)
    s_raw = json.dumps('\U0001F600', ensure_ascii=False)
    assert len(s_raw) == 3 and s_raw == '"' + chr(0x1F600) + '"'
    cn = '\u4e2d\u6587'
    s_cn_a = json.dumps(cn)
    s_cn_b = json.dumps(cn, ensure_ascii=False)
    assert all(ord(ch) < 128 for ch in s_cn_a)
    assert s_cn_b == '"' + cn + '"'
    assert json.loads(s_cn_a) == cn and json.loads(s_cn_b) == cn
    return True


def c10():
    assert json.dumps([float('nan'), float('inf'), float('-inf')]) == '[NaN, Infinity, -Infinity]'
    for val, msg in [(float('nan'), 'nan'), (float('inf'), 'inf'), (float('-inf'), '-inf')]:
        try:
            json.dumps([val], allow_nan=False)
            assert False, 'expected allow_nan ValueError'
        except ValueError as e:
            assert str(e) == f'Out of range float values are not JSON compliant: {msg}', str(e)
    cyc = []
    cyc.append(cyc)
    try:
        json.dumps(cyc)
        assert False, 'expected circular list ValueError'
    except ValueError as e:
        assert str(e) == 'Circular reference detected', str(e)
    try:
        json.dumps(cyc, check_circular=False)
        assert False, 'expected circular list RecursionError'
    except RecursionError as e:
        assert 'maximum recursion depth exceeded' in str(e), str(e)
    return True


CHECKS = [
    ('default_handles_custom_point_and_set_bool', c1),
    ('default_unserializable_circular_and_custom_error_bool', c2),
    ('cls_subclass_init_kwargs_and_factory_callable_bool', c3),
    ('class_separator_attrs_vs_kwargs_priority_bool', c4),
    ('skipkeys_filters_only_keys_before_sort_bool', c5),
    ('sort_keys_orders_typed_keys_before_stringify_bool', c6),
    ('basic_non_string_keys_stringified_bool', c7),
    ('indent_none_zero_negative_str_float_bool', c8),
    ('ensure_ascii_surrogate_pair_and_roundtrip_bool', c9),
    ('allow_nan_false_and_circular_check_flags_bool', c10),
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
default_handles_custom_point_and_set_bool=true
default_unserializable_circular_and_custom_error_bool=true
cls_subclass_init_kwargs_and_factory_callable_bool=true
class_separator_attrs_vs_kwargs_priority_bool=true
skipkeys_filters_only_keys_before_sort_bool=true
sort_keys_orders_typed_keys_before_stringify_bool=true
basic_non_string_keys_stringified_bool=true
indent_none_zero_negative_str_float_bool=true
ensure_ascii_surrogate_pair_and_roundtrip_bool=true
allow_nan_false_and_circular_check_flags_bool=true
```

![JSONEncoder 定制编码：default 与分隔符优先级实测 终端实测输出截图](/images/python-json-jsonencoder-default-separators-nan-output.png)

先看自定义对象与 `cls` 的三项结果。`default_handles_custom_point_and_set_bool=true` 验证了当 `default` 把 `Point(1, 2)` 映射为字典、把 `{3, 1, 2}` 经排序映射为有序列表 `[1, 2, 3]` 时，`json.dumps` 得到精确字符串 `{"p": {"x": 1, "y": 2}, "tags": [1, 2, 3]}`，再次用 `loads` 解析后完全还原结构；`set` 先排序再转列表能避免哈希顺序带来的跨进程抖动。`default_unserializable_circular_and_custom_error_bool=true` 覆盖了多类失败：不提供 `default` 时抛 `TypeError`，消息精确为「Object of type Point is not JSON serializable」；`default` 原样返回入参时因同一对象 id 再次进入递归栈而抛 `ValueError`（消息「Circular reference detected」），关掉 `check_circular` 后同一写法变为 `RecursionError`；返回同一个固定 `object()` 实例也会触发循环 `ValueError`，但若每次返回新建的不同 `object()` 则因 id 不同绕过标记表直至 `RecursionError`。用户回调主动抛出的 `RuntimeError` 不被包装、原样向上传播。`cls_subclass_init_kwargs_and_factory_callable_bool=true` 对应源码里 `dumps` 末尾的 `**kw` 透传逻辑：扩展参数能直达子类 `__init__` 并输出 `["PT", 7, 8]`，而未声明该参数的普通 `JSONEncoder` 会报 `unexpected keyword argument`，`cls` 传工厂 lambda 可行、传整数则报 `'int' object is not callable`。

中间三项聚焦分隔符与键排序优先级。`class_separator_attrs_vs_kwargs_priority_bool=true` 证实基类只有 `item_separator` 与 `key_separator` 而没有 `item_indent` 属性；子类把两者设为竖线和等号后默认参数下输出 {"a"=1|"b"=2}，一旦传入 indent=2，构造函数中的分支把项分隔符改为逗号但保留等号，得到 {"a"=1, 风格的多行文本；显式传 `separators` 则彻底接管两者。`skipkeys_filters_only_keys_before_sort_bool=true` 表明元组键在开启跳过后被丢弃成 `{}`（无其他键时精确为 `'{}'`），但值为 `object()` 时照样抛 `Object of type object is not JSON serializable`；更关键的是 `{(1,2): 'a', 'k': 1}` 在开启键排序时先于键过滤进入比较，直接抛包含「'<' not supported between instances of」的 `TypeError`。`sort_keys_orders_typed_keys_before_stringify_bool=true` 用整数键 1、10、2 证明先按原键类型排序再字符串化：整数键输出顺序为 `"1"`、`"2"`、`"10"`，字符串键则输出字典序的 `"1"`、`"10"`、`"2"`；而字典里同时存在字符串 `'1'` 与整数 `1` 时（Python 字典中二者不相等可共存），默认不排序输出竟产生两个同名 JSON 键 `'{"1": "a", "1": "b"}'`，`loads` 解析回来只剩后一个值，这是一个非常隐蔽的数据丢失陷阱。

第三组三项核对非字符串基本键、缩进与 ASCII 转义。`basic_non_string_keys_stringified_bool=true` 显示布尔与空键分别映射为 `"true"`、`"false"`、`"null"`，`2.5` 与 `-3` 分别变为 `"2.5"`、`"-3"`；`float('nan')` 作为键属于允许的浮点基本类型，所以 skipkeys=True 不会删掉它，而是输出 `"NaN"` 键名，可一旦同时设置 allow_nan=False 又会因为键的浮点格式化同样检查 `allow_nan` 而抛 `ValueError`。`indent_none_zero_negative_str_float_bool=true` 实测 indent=0 与 indent=-1 输出逐字节相同（都是每行换行但无前置空格），因为内部把非字符串 `indent` 统一换算成空格字符串重复对应次数，负数相乘得到空串；indent='--' 在第二层嵌套里产生四个连续横线（深度乘字符串长度），而传入 `1.5` 浮点抛 `TypeError`（提示不能将序列乘以非整数浮点）。`ensure_ascii_surrogate_pair_and_roundtrip_bool=true` 验证 emoji `U+1F600` 在默认 ASCII 模式下输出 12 个内部字符的 UTF-16 代理对转义 `\ud83d\ude00`（含双引号总长 14，且全为 ASCII），关闭 `ensure_ascii` 后 Python 字符串内部字符数就是 1；中文字符串在两种模式下经 `json.loads` 都精确还原为原值。

最后一项 `allow_nan_false_and_circular_check_flags_bool=true` 把跨语言兼容底线测透：默认参数下列表 `[nan, inf, -inf]` 直接编码为非标准 JSON 片段 `[NaN, Infinity, -Infinity]`，许多严格遵循 RFC 8259 的后端解析器（以及浏览器 `JSON.parse` 之外的严格 schema 校验器）会直接拒绝这三个裸标识符；开启 allow_nan=False 后，脚本对三种特殊浮点逐一捕获到 `ValueError`，报错文本末尾分别精确为 `nan`、`inf`、`-inf`（内部用 `repr` 格式化浮点值拼进错误消息），而不是笼统的一句「JSON 不支持」。同一项检查还对自引用列表 `l.append(l)` 做了对照：默认 check_circular=True 立即给出干净的 `ValueError: Circular reference detected`，而显式关闭检查后则深入递归直至触发 `RecursionError`，其消息包含「maximum recursion depth exceeded」。在生产代码里这两个开关都应保持默认开启或仅在明确边界收紧 `allow_nan`，关闭环检测绝不会把环变成合法 JSON，只会把可读的 `ValueError` 换成深层栈溢出错误。

## 常见报错与排查对照

下表汇总了在 Python 3.13.10 上实测出现的编码异常消息、误用原因与可直接套用的处理办法，便于在日志里按报错文本快速定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: Object of type Point is not JSON serializable | 未传 `default` 或 `cls` 子类未覆盖该类型；或 `default` 返回了仍不受支持的类型 | 在 `default` 中返回字典、列表或基本类型；不识别的类型显式抛 `TypeError` 暴露问题 |
| ValueError: Circular reference detected | 容器自引用，或 `default` 返回原对象、返回同一个固定不可序列化实例 | 保持 `check_circular=True`，在 `default` 中返回全新的基本类型结构，切断自引用链 |
| RecursionError: maximum recursion depth exceeded | 设了关闭循环检查且存在环，或 `default` 每次返回新建的不可序列化实例 | 恢复默认循环检查；检查 `default` 的转换分支是否真正能落到可序列化终点 |
| TypeError: keys must be str, int, float, bool or None, not tuple | 字典含元组键且未开启跳过非法键参数 | 序列化前把元组键编码为字符串；`default` 对键无效，不能靠它处理键 |
| TypeError: 混合键比较报 '<' not supported | 键排序开启时遇到字符串与整数或元组混合的原始键 | 排序前统一字典键类型；或关闭键排序（若担心重名键需先自行去重） |
| ValueError: Out of range float values are not JSON compliant | 严格浮点模式下出现 `nan`、`inf`、`-inf`（作值或作键均触发） | 发送前把非有限浮点转成 `None` 或字符串；仅对接兼容解析器时保留默认开启 |
| TypeError: JSONEncoder.__init__() got an unexpected keyword argument | 传了自定义扩展参数但 `cls` 子类构造器未声明该参数并透传 | 子类 `__init__` 声明带默认值的参数并用 `**kwargs` 调父类构造器 |
| TypeError: can't multiply sequence by non-int of type 'float' (序列乘浮点报错) | 缩进参数传了 `1.5` 之类的浮点数，内部执行空格重复乘法 | 缩进只传整数或字符串；整数 0 与负数仅换行不产生缩进空格 |

## 深入 iterencode 惰性求值与 C 编码器单次分块

进阶脚本进一步拆开编码器的执行时序：`iterencode` 在默认参数与单次模式参数下分别返回什么对象、报错发生在生成器创建时还是迭代中途、`encode` 对顶层字符串为何能绕过 `iterencode` 覆写，以及子类 `default` 方法与同名实例属性的覆盖关系。

```python
import io
import json
import types
from dataclasses import dataclass


@dataclass
class Point:
    x: int
    y: int


class PointEncoder(json.JSONEncoder):
    def __init__(self, *args, prefix='P', **kwargs):
        super().__init__(*args, **kwargs)
        self.prefix = prefix

    def default(self, o):
        if isinstance(o, Point):
            return [self.prefix, o.x, o.y]
        return super().default(o)


def c1():
    obj = {'a': [1, 2, 3], 'b': 'text'}
    enc = json.JSONEncoder(indent=2)
    gen = enc.iterencode(obj)
    assert isinstance(gen, types.GeneratorType), type(gen).__name__
    chunks = list(gen)
    assert len(chunks) > 1 and all(isinstance(c, str) for c in chunks)
    assert ''.join(chunks) == enc.encode(obj)
    collected = []
    def wrapped():
        for ch in enc.iterencode(obj):
            collected.append(ch)
            yield ch
    assert ''.join(wrapped()) == json.dumps(obj, indent=2)
    assert len(collected) == len(chunks)
    return True


def c2():
    calls = []
    def bad_default(o):
        calls.append(type(o).__name__)
        raise TypeError('boom_late')
    enc = json.JSONEncoder(default=bad_default)
    obj = {'ok': 1, 'bad': object()}
    gen = enc.iterencode(obj)
    assert isinstance(gen, types.GeneratorType)
    assert calls == [], calls
    got = []
    err = None
    try:
        for ch in gen:
            got.append(ch)
    except TypeError as exc:
        err = str(exc)
    assert err == 'boom_late' and calls == ['object'], (err, calls)
    assert ''.join(got) == '{"ok": 1, "bad": ', ascii(''.join(got))
    return True


def c3():
    enc = json.JSONEncoder()
    r = enc.iterencode({'a': [1, 2, 3]}, _one_shot=True)
    assert isinstance(r, tuple) and r == ('{"a": [1, 2, 3]}',), repr(r)
    r_empty = enc.iterencode({}, _one_shot=True)
    assert r_empty == ('{}',), repr(r_empty)
    def bad_default(o):
        raise TypeError('c_eager_boom')
    enc_bad = json.JSONEncoder(default=bad_default)
    raised_now = False
    try:
        enc_bad.iterencode({'bad': object()}, _one_shot=True)
    except TypeError as exc:
        raised_now = str(exc) == 'c_eager_boom'
    assert raised_now, 'expected immediate TypeError from _one_shot=True call'
    lazy_gen = enc_bad.iterencode({'bad': object()})
    assert isinstance(lazy_gen, types.GeneratorType)
    return True


def c4():
    calls = []
    class TrackEncoder(json.JSONEncoder):
        def iterencode(self, o, _one_shot=False):
            calls.append(type(o).__name__)
            return super().iterencode(o, _one_shot=_one_shot)
    enc = TrackEncoder()
    s_str = enc.encode('hello\n')
    assert s_str == '"hello\\n"' and calls == [], (s_str, calls)
    s_dict = enc.encode({'x': 1})
    assert s_dict == '{"x": 1}' and calls == ['dict'], (s_dict, calls)
    enc_ascii_off = json.JSONEncoder(ensure_ascii=False)
    assert enc_ascii_off.encode('\u4e2d\u6587') == '"\u4e2d\u6587"'
    return True


def c5():
    class MethodDefaultEncoder(json.JSONEncoder):
        def default(self, o):
            return 'method_fallback'
    p = Point(1, 2)
    s1 = json.dumps(p, cls=MethodDefaultEncoder)
    assert s1 == '"method_fallback"', s1
    s2 = json.dumps(p, cls=MethodDefaultEncoder, default=lambda o: 'kwarg_wins')
    assert s2 == '"kwarg_wins"', s2
    class ShadowInitEncoder(json.JSONEncoder):
        def __init__(self, **kw):
            super().__init__(**kw)
            self.default = lambda o: 'init_set_default'
        def default(self, o):
            return 'method_never_called'
    assert json.dumps(p, cls=ShadowInitEncoder) == '"init_set_default"'
    return True


def c6():
    class CountingBuffer(io.StringIO):
        def __init__(self):
            super().__init__()
            self.write_calls = 0
        def write(self, s):
            self.write_calls += 1
            return super().write(s)
    buf = CountingBuffer()
    obj = {'a': list(range(5)), 'b': 'x'}
    ret = json.dump(obj, buf, indent=2)
    assert ret is None
    assert buf.write_calls > 1, buf.write_calls
    assert buf.getvalue() == json.dumps(obj, indent=2)
    buf2 = CountingBuffer()
    ret2 = json.dump(Point(3, 4), buf2, cls=PointEncoder, prefix='D')
    assert ret2 is None and buf2.getvalue() == '["D", 3, 4]', buf2.getvalue()
    return True


def c7():
    s1 = json.dumps({'a': 1, 'b': 2}, indent=2)
    assert s1 == '{\n  "a": 1,\n  "b": 2\n}', ascii(s1)
    s2 = json.dumps({'a': 1, 'b': 2}, indent=2, separators=(',', ':'))
    assert s2 == '{\n  "a":1,\n  "b":2\n}', ascii(s2)
    s3 = json.dumps({'a': 1, 'b': [1, 2]}, separators=(' ; ', ' => '), indent=1)
    assert s3 == '{\n "a" => 1 ; \n "b" => [\n  1 ; \n  2\n ]\n}', ascii(s3)
    for sep, msg_part in [((',',), 'not enough values to unpack'), ((',', ':', ' '), 'too many values to unpack')]:
        try:
            json.dumps({'a': 1}, separators=sep)
            assert False, 'expected separators unpack ValueError'
        except ValueError as e:
            assert msg_part in str(e), str(e)
    return True


def c8():
    class A:
        pass
    class B:
        pass
    seen = []
    def dfn(o):
        seen.append(type(o).__name__)
        if isinstance(o, A):
            return B()
        if isinstance(o, B):
            return {'val': 42}
        raise TypeError('unsupported')
    assert json.dumps({'k': A()}, default=dfn) == '{"k": {"val": 42}}'
    assert seen == ['A', 'B'], seen
    key_calls = []
    def key_spy(o):
        key_calls.append(o)
        return 'K'
    try:
        json.dumps({(1, 2): 'v'}, default=key_spy)
        assert False, 'expected tuple key TypeError'
    except TypeError as e:
        assert 'keys must be str' in str(e)
    assert key_calls == [], key_calls
    return True


def c9():
    sub = [1, 2]
    shared = {'first': sub, 'second': sub, 'list': [sub, sub]}
    s = json.dumps(shared, check_circular=True)
    assert json.loads(s) == {'first': [1, 2], 'second': [1, 2], 'list': [[1, 2], [1, 2]]}
    assert s == '{"first": [1, 2], "second": [1, 2], "list": [[1, 2], [1, 2]]}', s
    cyc_dict = {}
    cyc_dict['self'] = cyc_dict
    try:
        json.dumps(cyc_dict, check_circular=True)
        assert False, 'expected dict cycle ValueError'
    except ValueError as e:
        assert str(e) == 'Circular reference detected'
    limit_before = sys.getrecursionlimit()
    try:
        json.dumps(cyc_dict, check_circular=False)
        assert False, 'expected RecursionError'
    except RecursionError:
        pass
    assert sys.getrecursionlimit() == limit_before
    return True


def c10():
    raw = 'a\nb\x01\u4e2d' + chr(0x1F600) + '"\\'
    s_false = json.dumps(raw, ensure_ascii=False)
    assert '\\n' in s_false and '\\u0001' in s_false and '\\"' in s_false and '\\\\' in s_false
    assert chr(0x1F600) in s_false and '\u4e2d' in s_false
    assert json.loads(s_false) == raw
    s_true = json.dumps(raw, ensure_ascii=True)
    assert all(ord(ch) < 128 for ch in s_true)
    assert '\\u4e2d' in s_true and '\\ud83d\\ude00' in s_true
    assert json.loads(s_true) == raw
    return True


import sys

CHECKS = [
    ('iterencode_default_returns_lazy_generator_bool', c1),
    ('iterencode_lazy_failure_yields_partial_chunks_bool', c2),
    ('iterencode_one_shot_uses_c_tuple_eager_bool', c3),
    ('encode_str_fast_path_skips_iterencode_bool', c4),
    ('subclass_default_method_vs_default_kwarg_bool', c5),
    ('json_dump_stream_writes_and_returns_none_bool', c6),
    ('separators_explicit_overrides_indent_default_bool', c7),
    ('default_recurses_values_never_keys_and_chains_bool', c8),
    ('check_circular_allows_shared_dag_rejects_cycles_bool', c9),
    ('ensure_ascii_false_still_escapes_controls_bool', c10),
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
iterencode_default_returns_lazy_generator_bool=true
iterencode_lazy_failure_yields_partial_chunks_bool=true
iterencode_one_shot_uses_c_tuple_eager_bool=true
encode_str_fast_path_skips_iterencode_bool=true
subclass_default_method_vs_default_kwarg_bool=true
json_dump_stream_writes_and_returns_none_bool=true
separators_explicit_overrides_indent_default_bool=true
default_recurses_values_never_keys_and_chains_bool=true
check_circular_allows_shared_dag_rejects_cycles_bool=true
ensure_ascii_false_still_escapes_controls_bool=true
```

前三项围绕 `iterencode` 的惰性机制。`iterencode_default_returns_lazy_generator_bool=true` 说明平时调 `enc.iterencode(obj)` 拿到的是货真价实的生成器对象：带缩进的字典被切分成多个字符串块，逐块转发或统计后拼接结果与 `enc.encode(obj)` 完全一致。`iterencode_lazy_failure_yields_partial_chunks_bool=true` 用抛 `TypeError('boom_late')` 的 `default` 验证了时序：生成器刚创建时回调列表为空、没有任何副作用；开始迭代后才在访问坏值时抛错，而报错前已经产出的前缀块拼起来精确为 `{"ok": 1, "bad": `（共 7 个块）。这意味着一边迭代一边写网络套接字的代码，异常发生时对端可能已经收到半截非法 JSON 字节流。对比之下 `iterencode_one_shot_uses_c_tuple_eager_bool=true` 揭示 _one_shot=True 走 C 加速编码器的路径：它在 CPython 下直接返回长度为 1 的 `tuple`（内容是完整 JSON 字符串），而且回调抛错是在调用 `iterencode` 的**当场**同步抛出，根本拿不到生成器。`JSONEncoder.encode` 内部正是调用 iterencode(o, _one_shot=True) 再拼接，因此 `encode` 总是同步执行完才返回或抛错。

接下来两项关于 `encode` 与 `default` 的覆盖优先级。`encode_str_fast_path_skips_iterencode_bool=true` 验证了一个会影响子类插桩的事实：重写 `iterencode` 记录调用次数后，对顶层字符串调用 `enc.encode("hello\n")` 输出正确的 `'"hello\n"'`，但记录列表依然为空，因为父类 `encode` 开头对 `isinstance(o, str)` 有专门的快速分支，直接调用底层字符串转义函数返回结果，根本不进入 `iterencode`；编码字典时才会进入子类覆写的方法。`subclass_default_method_vs_default_kwarg_bool=true` 则对照了三种默认方法来源：子类只写 `def default(self, o)` 时，`dumps` 默认传来的空 `default` 参数不会覆盖它（父类构造函数仅在参数非 `None` 时才执行实例属性赋值），输出 `'method_fallback'`；可一旦调用方显式传入 `default` 关键字函数，构造函数给实例挂上同名属性就把类方法遮蔽掉，输出变成 `'kwarg_wins'`；同理在子类 `__init__` 里手动执行实例级 `default` 赋值，也会压过类上的 `default` 方法定义。排查「子类方法明明写了却没走」时，第一件事就是检查是不是有人传了同名参数或改了实例属性。

再往后三项处理流式写出、分隔符与递归转换。`json_dump_stream_writes_and_returns_none_bool=true` 用重写了 `write` 计数器的缓冲区证明：`json.dump` 返回 `None`，底层把多个文本块多次写入文件对象，拼接结果与 `dumps` 完全一致，且自定义子类的扩展构造参数同样生效。`separators_explicit_overrides_indent_default_bool=true` 测出 indent=2 默认冒号后带空格（输出 `"a": 1`），显式传紧凑元组则在保留换行缩进的同时得到 `"a":1`；自定义 `' ; '` 与 ' => ' 分隔符按字面插入各层之间，元组长度不是 2 时抛解包 `ValueError`（消息区分「not enough values to unpack」与「too many values to unpack」）。`default_recurses_values_never_keys_and_chains_bool=true` 证明 `default` 返回自定义对象 `B` 时会链式再调一次直到产出 `{"val": 42}`（调用顺序记录为 A、B），而遇到元组键抛错时 `default` 被调用次数严格为 0，再次坐实键不经过回调转换。

最后两项解决共享引用与字符转义的常见误解。`check_circular_allows_shared_dag_rejects_cycles_bool=true` 把同一个子列表同时挂进字典的两个键和嵌套列表里，在默认开启环检查下不仅没报错，还精确输出两份独立的 `[1, 2]` 文本；原因是标记表只记录「当前递归栈上的祖先容器」，子容器编码完成后就移除标记，所以共享子结构（DAG）完全合法，只有指回祖先的闭环才触发 `Circular reference detected`。把自引用字典在关闭环检测后编码则稳定抛 `RecursionError`，捕获异常后检查 `sys.getrecursionlimit()` 数值保持不变，不会把解释器的递归上限永久改小。`ensure_ascii_false_still_escapes_controls_bool=true` 构造了同时包含换行、`U+0001` 控制字符、中文、emoji、双引号和反斜杠的混合字符串：即使 ensure_ascii=False，换行仍编码为两字符反斜杠 n、控制字符仍是 `\u0001`、引号与反斜杠仍带反斜杠转义，只有中文与 emoji 原样保留；开启 `ensure_ascii` 时中文变为 `\u4e2d` 且全串严格小于 128 码位，两种结果经 `loads` 往返都逐字符等于原串。

## 注意事项与适用边界

- `default` 只作用于字典的值，遇到元组或自定义对象作键时它不会被调用；非法键只能在序列化前自行规范化，或评估后使用 `skipkeys`。
- `iterencode` 边迭代边写网络或管道时可能已写出前缀片段再抛异常；需要原子产出完整报文的场景先用 `encode` 或收集齐全块再发送。
- `sort_keys` 开启后比较的是原始键对象而非字符串化结果，混合类型键或不可比较的元组键都可能提前抛 `TypeError`。
- 在 Windows 控制台直接打印关闭 ASCII 转义后的中文还受终端编码页影响；写入文件或网络字节流时务必显式指定 UTF-8 编码。

