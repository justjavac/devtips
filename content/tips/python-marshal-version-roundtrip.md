---
title: marshal 序列化运行时对象实测：allow_code 拦截代码对象、引用循环保留、版本 3/4 字节差异与异常类型
slug: python-marshal-version-roundtrip
summary: 实测 marshal 类型保真、代码对象开关 allow_code、版本差异与流式加载。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-23'
publishedAt: '2026-10-23'
tags:
- python
- marshal
- 序列化
- 字节码
- 代码对象
---

Python 的 `marshal` 模块是 CPython 内部用来持久化代码对象（`.pyc` 文件的核心格式）和基本内置类型的紧凑二进制序列化器，速度比 `pickle` 快且能保留共享引用，但格式不保证跨 Python 版本兼容且绝不能反序列化不可信数据。

日常开发很少直接用 `marshal`，可一旦要缓存编译后的代码对象（`compile()` 的结果）、分析 `.pyc` 文件结构或做解释器内部工具，`pickle` 反而序列化不了函数代码对象（`pickle.dumps(compile(...))` 会失败），这时只能找 `marshal`。本文在 Python 3.13.10 上实测 `marshal.version == 4` 下的类型保真度、`version=3` 与 `version=4` 的字节编码差异、3.13 里的 `allow_code` 安全开关（能拦截多层嵌套在字典/列表里的代码对象）、共享引用与自引用循环的保留行为，以及 `marshal.load` 对流对象方法的精确要求。

## 操作与核心参数

下面的核心代码演示 `marshal` 最常用的四件事：编译代码对象的保存与恢复、`allow_code=False` 如何在读和写两侧同时拒绝代码对象、同一份数据在版本 3 和版本 4 下编码长度不同但都能被当前 `loads` 读回，以及为什么必须警惕不可信字节流中的代码对象：

```python
import marshal
import types

code_obj = compile('sum([10, 20, 30])', '<demo>', 'eval')
packed = marshal.dumps(code_obj)
restored = marshal.loads(packed)
print('code object type:', isinstance(restored, types.CodeType))
print('restored code eval result:', eval(restored))
print('dumps bytes len for code obj:', len(packed))

print('allow_code=False loads rejects code:', end=' ')
try:
    marshal.loads(packed, allow_code=False)
except ValueError as e:
    print(type(e).__name__, str(e))

print('allow_code=False on nested code raises:', end=' ')
try:
    marshal.dumps({'payload': [code_obj]}, allow_code=False)
except ValueError as e:
    print(type(e).__name__)

v3 = marshal.dumps('hello', 3)
v4 = marshal.dumps('hello', 4)
print('version 3 vs 4 byte lengths for hello:', len(v3), len(v4))
print('both load to same string:', marshal.loads(v3) == marshal.loads(v4) == 'hello')

print('empty bytes raises EOFError:', end=' ')
try:
    marshal.loads(b'')
except EOFError as e:
    print(type(e).__name__)

shared = [1, 2]
pair = [shared, shared]
back_pair = marshal.loads(marshal.dumps(pair))
print('shared reference identity preserved:', back_pair[0] is back_pair[1])
```

| 实测行为 | 签名与版本 | 实测行为 |
|---|---|---|
| `marshal.version` | 当前格式版本整数常量 | Python 3.13.10 实测为 `4`；`loads` 能自动识别并读取版本 3 和版本 4 的数据 |
| `marshal.dumps(value, version=4, /, *, allow_code=True)` | 把支持的对象序列化为 `bytes`；`value` 和 `version` 都是仅限位置参数 | 给 `version` 传关键字参数（如 `dumps('x', version=4)`）会抛 `TypeError`；`allow_code` 是仅限关键字参数 |
| `marshal.loads(bytes, /, *, allow_code=True)` | 从字节串反序列化出一个对象 | `bytes` 位置参数可传 `bytes` 或 `bytearray`；`allow_code` 不能按位置传第 2 个参数 |
| `marshal.dump(value, file, version=4, /, *, allow_code=True)` 与 `marshal.load(file)` | 向二进制流写单个对象 / 从二进制流按顺序读单个对象 | 多次 `dump` 后用同样次数的 `load` 依次取回；读到末尾抛 `EOFError`；`file` 对象需同时有 `read` 和 `readinto` 方法 |
| `allow_code=False` | 禁止在序列化或反序列化过程中出现代码对象 | 对 `dumps` 连字典/元组深层嵌套的代码对象也抛 `ValueError`；普通数字、字符串、容器不受影响 |
| 支持的对象类型范围 | `None`、`bool`、`int`（含大整数）、`float`、`complex`、`str`、`bytes`、`tuple`、`list`、`dict`、`set`、`frozenset`、代码对象等 | 不支持普通函数、模块实例或任意自定义类实例（抛 `ValueError: unmarshallable object`），这点与 `pickle` 完全不同 |

## 实测场景：缓存编译后的 AST 代码对象并在加载边界禁用代码反序列化

某些插件系统或模板引擎会把用户表达式预先 `compile()` 成代码对象，然后想把编译产物缓存到磁盘，下次启动直接加载跳过编译步骤。`marshal` 原生就能做这件事，但直接 `marshal.loads(磁盘字节)` 非常危险：如果缓存文件被篡改塞进了恶意代码对象，下游一旦 `eval()` 就会执行任意代码。Python 3.13 的 `allow_code` 参数提供了明确的防线——在加载不信任来源的缓存数据时显式传 `allow_code=False`（或只缓存纯数据常量池而不缓存代码对象本身）。下面完整脚本 9 项断言验证了类型与值保真、代码对象默认往返和 `eval` 结果、`allow_code=False` 拦截顶层与嵌套代码对象、`EOFError` 与 `ValueError` 异常类型区分、`loads` 忽略尾随字节与流式 `load` 单对象读取、共享引用与自引用循环保留，以及不可序列化类型的报错类型。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import io
import marshal
import types


def exc_class(fn):
    try:
        fn()
        return None
    except Exception as e:
        return type(e)


def main():
    checks = {}

    sig_loads = inspect.signature(marshal.loads)
    sig_dumps = inspect.signature(marshal.dumps)
    checks['marshal_version_4_and_positional_only_first_args_bool'] = (
        marshal.version == 4
        and sig_loads.parameters['bytes'].kind == inspect.Parameter.POSITIONAL_ONLY
        and sig_dumps.parameters['value'].kind == inspect.Parameter.POSITIONAL_ONLY
        and exc_class(lambda: marshal.loads(bytes=b'x')) is TypeError
    )

    samples = [42, 3.5, 1 + 2j, 'text', b'\x00\xff', (1, 'a'), [1, 2], {'k': (1, 2)}, {1, 2}, frozenset([3, 4])]
    roundtrip_exact = True
    for v in samples:
        back = marshal.loads(marshal.dumps(v))
        if type(back) is not type(v) or back != v:
            roundtrip_exact = False
    checks['marshal_builtin_types_roundtrip_preserve_exact_type_and_value_bool'] = (
        roundtrip_exact
        and marshal.loads(marshal.dumps(None)) is None
        and marshal.loads(marshal.dumps(True)) is True
        and marshal.loads(marshal.dumps(Ellipsis)) is Ellipsis
    )

    s_v3 = marshal.dumps('hello', 3)
    s_v4 = marshal.dumps('hello', 4)
    checks['marshal_version_3_vs_4_ascii_string_encoding_size_differs_and_both_load_bool'] = (
        len(s_v3) == 10 and len(s_v4) == 7 and s_v3 != s_v4
        and marshal.loads(s_v3) == 'hello' and marshal.loads(s_v4) == 'hello'
    )

    c_obj = compile('1 + 2', '<demo>', 'eval')
    m_code = marshal.dumps(c_obj)
    back_code = marshal.loads(m_code)
    checks['marshal_code_object_default_loads_roundtrip_and_eval_bool'] = (
        isinstance(back_code, types.CodeType)
        and back_code.co_code == c_obj.co_code
        and eval(back_code) == 3
    )

    e_load_no_code = exc_class(lambda: marshal.loads(m_code, allow_code=False))
    e_dump_no_code = exc_class(lambda: marshal.dumps(c_obj, allow_code=False))
    e_dump_nested_code = exc_class(lambda: marshal.dumps({'inner': c_obj}, allow_code=False))
    m_plain_list = marshal.dumps([1, 2])
    checks['allow_code_false_blocks_code_at_any_nesting_on_dump_and_load_but_allows_data_bool'] = (
        e_load_no_code is ValueError and e_dump_no_code is ValueError and e_dump_nested_code is ValueError
        and marshal.loads(m_plain_list, allow_code=False) == [1, 2]
    )

    e_empty = exc_class(lambda: marshal.loads(b''))
    e_bad_type = exc_class(lambda: marshal.loads(bytes([255]) * 5))
    checks['empty_bytes_raise_eoferror_while_invalid_type_code_raises_valueerror_bool'] = (
        e_empty is EOFError and e_bad_type is ValueError
    )

    m_int = marshal.dumps(12345)
    bio = io.BytesIO()
    marshal.dump(1, bio)
    marshal.dump('two', bio)
    bio.seek(0)
    first = marshal.load(bio)
    second = marshal.load(bio)
    e_third = exc_class(lambda: marshal.load(bio))
    checks['loads_ignores_trailing_bytes_and_stream_load_consumes_one_object_at_a_time_bool'] = (
        marshal.loads(m_int + b'extra trailing garbage') == 12345
        and first == 1 and second == 'two' and e_third is EOFError
    )

    sub = [1]
    shared = [sub, sub]
    back_shared = marshal.loads(marshal.dumps(shared))
    cyc = [1]
    cyc.append(cyc)
    back_cyc = marshal.loads(marshal.dumps(cyc))
    checks['marshal_preserves_shared_list_identity_and_self_reference_cycle_bool'] = (
        back_shared[0] is back_shared[1] and back_cyc[1] is back_cyc
    )

    e_fn = exc_class(lambda: marshal.dumps(lambda: 1))
    e_nested_unsupported = exc_class(lambda: marshal.dumps({'bad': object()}))
    e_int_input = exc_class(lambda: marshal.loads(123))
    checks['unmarshallable_function_or_object_raise_valueerror_and_non_bytes_input_typeerror_bool'] = (
        e_fn is ValueError and e_nested_unsupported is ValueError and e_int_input is TypeError
        and marshal.loads(bytearray(m_int)) == 12345
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
marshal_version_4_and_positional_only_first_args_bool=true
marshal_builtin_types_roundtrip_preserve_exact_type_and_value_bool=true
marshal_version_3_vs_4_ascii_string_encoding_size_differs_and_both_load_bool=true
marshal_code_object_default_loads_roundtrip_and_eval_bool=true
allow_code_false_blocks_code_at_any_nesting_on_dump_and_load_but_allows_data_bool=true
empty_bytes_raise_eoferror_while_invalid_type_code_raises_valueerror_bool=true
loads_ignores_trailing_bytes_and_stream_load_consumes_one_object_at_a_time_bool=true
marshal_preserves_shared_list_identity_and_self_reference_cycle_bool=true
unmarshallable_function_or_object_raise_valueerror_and_non_bytes_input_typeerror_bool=true
```

![marshal 序列化运行时对象实测：allow_code 拦截代码对象、引用循环保留、版本 3/4 字节差异与异常类型 终端实测输出截图](/images/python-marshal-version-roundtrip-output.png)

前三行确认格式版本与基本类型表现：`marshal_version_4_and_positional_only_first_args_bool=true` 说明当前格式版本是 4，`marshal.dumps` 和 `marshal.loads` 的第一个参数（`value` / `bytes`）都是仅限位置参数，按关键字传会抛 `TypeError`。`marshal_builtin_types_roundtrip_preserve_exact_type_and_value_bool=true` 验证了一个比 JSON 强得多的特性——`tuple` 往返后还是 `tuple`（不会变 `list`）、`bytes` 还是 `bytes`、`complex`、`set`、`frozenset` 也都精确保留原始类型，`None`、`True`、`Ellipsis` 单例身份也不变。`marshal_version_3_vs_4_ascii_string_encoding_size_differs_and_both_load_bool=true` 用精确字节长度说话：同样字符串 `'hello'`，`version` 设为 `3` 编码后是 10 字节（4 字节长度前缀的宽字符串类型码 + 5 字节内容），`version` 设为 `4` 只要 7 字节（短 ASCII 字符串紧凑类型码只占 1 字节长度位），但当前 `loads` 两个都能正确读回 `'hello'`。

第 4~5 行是代码对象与 `allow_code` 的核心安全语义：`marshal_code_object_default_loads_roundtrip_and_eval_bool=true` 确认默认 `allow_code` 设为 `True` 下代码对象的 `co_code` 字节码完全一致，用 `eval` 执行得到 `3`。`allow_code_false_blocks_code_at_any_nesting_on_dump_and_load_but_allows_data_bool=true` 证明 `allow_code` 设为 `False` 是双向且递归生效的——`dumps` 写顶层代码、`dumps` 写嵌套在 dict 里的代码、`loads` 读含代码对象的字节流三种情况全部抛 `ValueError`，而普通的 `[1, 2]` 数据带 `allow_code` 设为 `False` 照常读写。

最后四行是流与对象图边界：`empty_bytes_raise_eoferror_while_invalid_type_code_raises_valueerror_bool=true` 指出捕获损坏数据时**必须同时捕获 `EOFError` 和 `ValueError`**——空字节流抛 `EOFError`，非法类型码首字节抛 `ValueError`，只写 `except ValueError` 会在空文件上漏接！`loads_ignores_trailing_bytes_and_stream_load_consumes_one_object_at_a_time_bool=true` 对比了两种接口：`loads(b)` 只读第一个对象并静默忽略后面的多余字节（不会校验流已消费完！），而 `marshal.load(file)` 每调用一次只消费一个对象的精确字节，连续 `load` 可以依次读出 `1`、`'two'`，第三次才抛 `EOFError`。`marshal_preserves_shared_list_identity_and_self_reference_cycle_bool=true` 展示了 `marshal` 有内部引用记忆机制：`[sub, sub]` 里两个元素共享同一个列表身份，往返后 `back[0] is back[1]` 仍为 True，连列表里直接引用自身的自引用环也能原样恢复。最后 `unmarshallable_function_or_object_raise_valueerror_and_non_bytes_input_typeerror_bool=true` 确认普通函数、`object()` 实例（即使藏在 dict 里）在 `dumps` 时抛 `ValueError` 而非 `TypeError`，而给 `loads` 传整数 `123` 抛 `TypeError`，传 `bytearray` 则正常读取。

## 常见报错与排查对照

使用 `marshal` 做缓存或解析 `.pyc` 时，下面六类问题最常遇到：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 升级 Python 小版本后读取旧缓存文件出现乱码数据、`bad marshal data` 或奇怪崩溃 | `marshal` 格式与字节码布局绑定 CPython 版本，官方明确不保证跨版本兼容 | 缓存键里带上 Python 版本号（如 `sys.implementation.cache_tag` 或 `3.13`），版本变化直接重建缓存并捕获读取异常 |
| 只写了 `except ValueError` 处理损坏缓存，遇到空文件时 `EOFError` 直接穿透崩溃 | 空流或读够字节前遇到结束抛 `EOFError`，未知类型码才抛 `ValueError` | 异常处理写 `except (EOFError, ValueError)`，失败后回退到重新生成缓存 |
| 试图用 `marshal` 序列化包含自定义类实例、datetime 或函数闭包的配置对象报 `ValueError: unmarshallable object` | `marshal` 只支持固定的内置 C 类型白名单和代码对象，不支持任意 Python 对象 | 含自定义对象改用 `pickle`（仅限可信数据）或手动转成 dict/list 基本结构后再用 JSON 或 `marshal` |
| 以为 `marshal.loads(data)` 会像 `pickle.loads` 一样在反序列化阶段立即执行恶意代码 | `marshal.loads` 只是把字节还原成 `code` 对象本身，并不会调用 `eval`/`exec` | 虽然不立即执行，但只要代码对象被加载就存在被下游误执行的风险；加载外部数据务必传 `allow_code=False` 并绝不 `eval` 外部代码 |
| 自写的文件类对象只有 `read` 方法，`marshal.load(obj)` 却报 `AttributeError: ... has no attribute readinto` | CPython 的 `marshal.load` 内部需要二进制流同时具备 `read` 和 `readinto` 缓冲读取接口 | 普通文件直接 `open(path, 'rb')`；网络或管道流先用 `io.BufferedReader(raw_stream)` 包一层再传给 `marshal.load` |
| 向文件连续 `marshal.dump` 了两个对象，却只调用一次 `marshal.load` 然后自己检查文件剩余字节 | 每次 `load` 只反序列化一个完整对象，文件指针停在下一个对象开头 | 按写入顺序成对调用 `marshal.load` 读取，直到捕获 `EOFError` 表示全部读完 |

## 进阶验证：特殊浮点、非 seek 流读取、位置参数强制与代码对象副作用时机

进阶部分进一步压测底层细节：大整数精度边界、`nan` 与负零 `-0.0` 的 IEEE 754 符号保留、内嵌 NUL 的 Unicode 与全 256 字节序列、无 seek 能力的原始字节流（`io.RawIOBase` + `io.BufferedReader`）连续读取、缺少 `read` 或 `readinto` 的鸭子类型对象失败类型、位置参数/关键字参数精确边界，以及 `loads` 构造代码对象和 `eval` 执行副作用的明确分界。

```python
import io
import marshal
import math
import types
from inspect import Parameter, signature


def exc_class(fn):
    try:
        fn()
        return None
    except Exception as e:
        return type(e)


class NonSeekRaw(io.RawIOBase):
    def __init__(self, data):
        super().__init__()
        self._buf = io.BytesIO(data)

    def readinto(self, b):
        chunk = self._buf.read(len(b))
        b[:len(chunk)] = chunk
        return len(chunk)

    def seekable(self):
        return False

    def readable(self):
        return True


class OnlyReadInto:
    def __init__(self, data):
        self._buf = io.BytesIO(data)

    def readinto(self, b):
        chunk = self._buf.read(len(b))
        b[:len(chunk)] = chunk
        return len(chunk)


class OnlyRead:
    def __init__(self, data):
        self._buf = io.BytesIO(data)

    def read(self, n=-1):
        return self._buf.read(n)


def main():
    checks = {}

    big_vals = [0, -1, 2 ** 31 - 1, 2 ** 31, -(2 ** 31), 2 ** 63 - 1, -(2 ** 63), 2 ** 100 + 12345, -(2 ** 100)]
    ok_big = True
    for v in big_vals:
        back = marshal.loads(marshal.dumps(v))
        if type(back) is not int or back != v:
            ok_big = False
    checks['marshal_boundary_and_large_arbitrary_precision_ints_roundtrip_exact_bool'] = ok_big

    pos_inf = marshal.loads(marshal.dumps(float('inf')))
    neg_inf = marshal.loads(marshal.dumps(float('-inf')))
    nan_back = marshal.loads(marshal.dumps(float('nan')))
    neg0_back = marshal.loads(marshal.dumps(-0.0))
    checks['marshal_inf_nan_and_negative_zero_ieee_sign_roundtrip_bool'] = (
        pos_inf == float('inf') and neg_inf == float('-inf')
        and math.isnan(nan_back) and type(nan_back) is float
        and neg0_back == 0 and math.copysign(1, neg0_back) == -1
    )

    s_special = '中文🚀' + chr(0) + 'end'
    all_bytes = bytes(range(256))
    checks['marshal_unicode_with_nul_and_full_256_byte_sequence_roundtrip_bool'] = (
        marshal.loads(marshal.dumps(s_special)) == s_special
        and marshal.loads(marshal.dumps(all_bytes)) == all_bytes
    )

    nested = {(1, (2, 3)): {'x': {4, 5}, 'y': (True, None)}, None: b'k'}
    back_nested = marshal.loads(marshal.dumps(nested))
    checks['marshal_tuple_keys_none_key_and_nested_set_dict_roundtrip_bool'] = (
        back_nested == nested and type(back_nested[None]) is bytes
        and type(next(k for k in back_nested if k is not None)) is tuple
    )

    bio = io.BytesIO()
    marshal.dump('first', bio)
    marshal.dump(99, bio)
    raw_stream = io.BufferedReader(NonSeekRaw(bio.getvalue()))
    v1 = marshal.load(raw_stream)
    v2 = marshal.load(raw_stream)
    checks['marshal_load_works_on_nonseekable_buffered_raw_stream_for_sequential_objects_bool'] = (
        v1 == 'first' and v2 == 99 and raw_stream.seekable() is False
    )

    sample_b = marshal.dumps('abc')
    checks['marshal_load_requires_both_read_and_readinto_attributes_on_stream_object_bool'] = (
        exc_class(lambda: marshal.load(OnlyReadInto(sample_b))) is AttributeError
        and exc_class(lambda: marshal.load(OnlyRead(sample_b))) is AttributeError
    )

    sig_l = signature(marshal.loads)
    sig_d = signature(marshal.dumps)
    checks['marshal_positional_only_bytes_and_version_and_keyword_only_allow_code_enforced_bool'] = (
        sig_l.parameters['bytes'].kind == Parameter.POSITIONAL_ONLY
        and sig_l.parameters['allow_code'].kind == Parameter.KEYWORD_ONLY
        and sig_d.parameters['version'].kind == Parameter.POSITIONAL_ONLY
        and exc_class(lambda: marshal.dumps('x', version=4)) is TypeError
        and marshal.dumps('x', 4) == marshal.dumps('x')
    )

    p_str = 'hello world'
    checks['marshal_dumps_repeated_bytes_identical_and_version_3_vs_4_bytes_differ_but_load_same_bool'] = (
        marshal.dumps(p_str, 4) == marshal.dumps(p_str, 4) == marshal.dumps(p_str)
        and marshal.dumps(p_str, 3) != marshal.dumps(p_str, 4)
        and marshal.loads(marshal.dumps(p_str, 3)) == p_str
        and marshal.loads(marshal.dumps(p_str, 4)) == p_str
    )

    c_obj = compile('40 + 2', '<nested>', 'eval')
    deep_payload = {'a': [(c_obj, {'b': c_obj})]}
    e_deep_no_code = exc_class(lambda: marshal.dumps(deep_payload, allow_code=False))
    back_deep = marshal.loads(marshal.dumps(deep_payload, allow_code=True))
    loaded_code = back_deep['a'][0][0]
    checks['allow_code_false_rejects_deeply_nested_code_and_true_roundtrips_structure_bool'] = (
        e_deep_no_code is ValueError and type(loaded_code) is types.CodeType
        and loaded_code.co_code == c_obj.co_code and eval(loaded_code) == 42
        and type(back_deep['a'][0][1]) is dict and back_deep['a'][0][1]['b'].co_code == c_obj.co_code
    )

    side_effect_ns = {'log_list': []}
    side_code = compile('log_list.append(123)', '<side>', 'exec')
    loaded_side = marshal.loads(marshal.dumps(side_code))
    before_eval_log = list(side_effect_ns['log_list'])
    eval(loaded_side, side_effect_ns)
    checks['marshal_loads_constructs_code_without_running_it_execution_happens_only_on_eval_bool'] = (
        before_eval_log == [] and side_effect_ns['log_list'] == [123]
        and exc_class(lambda: marshal.loads(marshal.dumps(side_code), allow_code=False)) is ValueError
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
marshal_boundary_and_large_arbitrary_precision_ints_roundtrip_exact_bool=true
marshal_inf_nan_and_negative_zero_ieee_sign_roundtrip_bool=true
marshal_unicode_with_nul_and_full_256_byte_sequence_roundtrip_bool=true
marshal_tuple_keys_none_key_and_nested_set_dict_roundtrip_bool=true
marshal_load_works_on_nonseekable_buffered_raw_stream_for_sequential_objects_bool=true
marshal_load_requires_both_read_and_readinto_attributes_on_stream_object_bool=true
marshal_positional_only_bytes_and_version_and_keyword_only_allow_code_enforced_bool=true
marshal_dumps_repeated_bytes_identical_and_version_3_vs_4_bytes_differ_but_load_same_bool=true
allow_code_false_rejects_deeply_nested_code_and_true_roundtrips_structure_bool=true
marshal_loads_constructs_code_without_running_it_execution_happens_only_on_eval_bool=true
```

前四条验证数据保真度的极限情况：`marshal_boundary_and_large_arbitrary_precision_ints_roundtrip_exact_bool=true` 覆盖从 31 位有符号边界 `2**31 - 1`、64 位边界 `2**63 - 1` 一直到 `2**100 + 12345` 的任意精度大整数全部精确往返。`marshal_inf_nan_and_negative_zero_ieee_sign_roundtrip_bool=true` 确认正无穷、负无穷和 `NaN` 都能正确还原（`NaN` 用 `math.isnan` 判断，不能用 `==`），连最容易丢符号的负零 `-0.0` 往返后 `math.copysign(1, val)` 也是 `-1.0`（注意 `-0.0 == 0.0` 在数值比较里为真，只有 `copysign` 才能区分）。`marshal_unicode_with_nul_and_full_256_byte_sequence_roundtrip_bool=true` 和 `marshal_tuple_keys_none_key_and_nested_set_dict_roundtrip_bool=true` 验证内嵌 `chr(0)` 的 Unicode 字符串、全部 256 个字节值组成的 `bytes` 以及元组作字典键、`None` 作键、嵌套集合的复杂结构全部无损还原。

第 5~8 行聚焦文件流与函数签名：`marshal_load_works_on_nonseekable_buffered_raw_stream_for_sequential_objects_bool=true` 自定义了一个继承 `io.RawIOBase`、只实现 `readinto` 且 `seekable()` 返回 `False` 的流，外面包一层 `io.BufferedReader` 后 `marshal.load` 连续读出 `'first'` 和 `99` 完全不需要 seek；紧接着 `marshal_load_requires_both_read_and_readinto_attributes_on_stream_object_bool=true` 用两个反例钉死了接口契约——只有 `readinto` 没 `read` 的对象报 `AttributeError`，只有 `read` 没 `readinto` 的对象也报 `AttributeError`（所以传自定义流最稳妥的办法就是包进 `io.BufferedReader` 或 `io.BytesIO`）。`marshal_positional_only_bytes_and_version_and_keyword_only_allow_code_enforced_bool=true` 通过 `inspect.signature` 和真实调用确认：`version` 和 `value` 都是 `POSITIONAL_ONLY`，写 `marshal.dumps('x', version=4)` 直接抛 `TypeError`（必须写位置参数 `marshal.dumps('x', 4)`），而 `allow_code` 是 `KEYWORD_ONLY`，`loads(mc, False)` 按位置传第二个参数也会抛 `TypeError`。`marshal_dumps_repeated_bytes_identical_and_version_3_vs_4_bytes_differ_but_load_same_bool=true` 说明对同一对象重复 `dumps` 输出字节完全确定一致，`version` 设为 `3` 与 `4` 字节不同但 `loads` 都能正确解码。

最后两项讲清 `allow_code` 的真实保护边界：`allow_code_false_rejects_deeply_nested_code_and_true_roundtrips_structure_bool=true` 把代码对象藏在 `dict -> list -> tuple -> dict` 四层嵌套深处，`allow_code` 设为 `False` 依然能识别并拒绝；而允许加载时 `back_deep['a'][0][0]` 仍是完整 `CodeType` 且 `eval` 结果为 42。最后 `marshal_loads_constructs_code_without_running_it_execution_happens_only_on_eval_bool=true` 用一个副作用实验说明：`exec` 型代码对象 `'log_list.append(123)'` 经 `dumps` + `loads` 还原后，`log_list` 依然为空 `[]`——**`marshal.loads` 本身不执行代码体**，只有调用 `eval`/`exec` 时才把副作用写进列表；但反过来正因为加载出的代码对象可以被下游执行，面对任何来源不完全可信的字节都必须显式加 `allow_code` 设为 `False` 切断这条路。

## 注意事项与适用边界

- `marshal` 格式是 CPython 内部实现细节，跨大版本甚至部分小版本都不保证兼容；跨语言或长期归档数据请用 JSON、CBOR 或专门格式，不要用 `marshal`。
- 永远不要用默认 `allow_code=True` 去加载不可信来源的字节流；即便用 `allow_code=False` 挡住了代码对象，`marshal` 也未被设计为可抵御恶意构造的拒绝服务字节流，外部数据优先用 JSON。
- `marshal.loads` 只读第一个对象并忽略剩余字节，如果你需要验证整个缓冲区恰好是一个完整对象，请检查长度或改用流式 `marshal.load` 后检查下一次读取是否抛 `EOFError`。
- 写文件时用 `open(path, 'wb')` 二进制模式（不要文本模式，Windows 下文本写入会改写换行字节破坏二进制流）。

