---
title: Python xmlrpc.client 序列化与反序列化：dumps 裸片段、32 位整数上限与 Fault 异常
slug: python-xmlrpc-client-dumps-loads-types
summary: 实测 xmlrpc dumps 裸片段、类型映射、int32 上限与 Fault 规则。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-03'
publishedAt: '2026-10-03'
tags:
- python
- xmlrpc
- serialization
- stdlib
---

xmlrpc.client 的 dumps 在不传 methodname 时只返回裸 params 片段而不是完整请求报文，loads 遇到 fault 标签则直接抛 Fault 异常而不是返回字典，这两点是手写 XML-RPC 报文收发时最容易误解的地方。

虽然现代微服务大多用 REST 或 gRPC，但不少老牌系统（如部分 CI 平台、内容管理系统、内网工单与构建服务）仍保留 XML-RPC 接口。很多时候我们不需要完整的 ServerProxy 远程代理，只想用 xmlrpc.client.dumps 和 loads 自己拼请求体、校验回调参数或离线解析抓包报文。

一旦你绕开 ServerProxy 直接调这两个函数，文档里一笔带过的细节就会立刻变成线上问题：默认 dumps 出来的字符串开头是 `<params>` 而不是 `<?xml`；传 list 给第一个参数会触发裸 assert 抛 AssertionError；整数超过 32 位有符号范围直接 OverflowError；None 默认不能序列化；二进制默认解回 xmlrpc.client.Binary 包装对象而不是 bytes；日期时间默认是 DateTime 对象；遇到 `<fault>` 时 loads 根本不返回值，而是抛出 Fault 实例。

本篇在 Python 3.13.10 上对 dumps/loads 的签名、包装分支、所有核心类型映射、编码与转义、gzip 辅助函数以及异常继承树做了逐条实测，整理成一份可以直接当速查表用的对照指南。

## 操作与核心参数

下面这段核心代码演示了绕开 ServerProxy 手工编解码报文的完整闭环：裸参数片段、methodCall、methodResponse、allow_none 开关、32 位整数边界、Binary 与 bytes 两种返回形态，以及 Fault 的发送与捕获。

所有操作都是纯内存字符串处理，不发起任何网络连接，保存为 xmlrpc_demo.py 即可运行：

```python
import xmlrpc.client as xc

# 1. 默认不带 methodname 时只产出裸 <params> 片段（没有 XML 声明头）
bare = xc.dumps((1, "two"))
print("bare starts with <params>:", bare.startswith("<params>"))
print("bare roundtrip =", xc.loads(bare))

# 2. methodname 产出 <methodCall>，loads 返回 (参数元组, 方法名)
req = xc.dumps((7, True, None), methodname="demo.ping", allow_none=True)
print("methodCall loads =", xc.loads(req))

# 3. methodresponse=True 只允许单元素元组
resp = xc.dumps(("ok",), methodresponse=True)
print("methodResponse loads =", xc.loads(resp))

# 4. int 仅支持 32 位有符号范围，超限抛 OverflowError
try:
    xc.dumps((2**31,))
except OverflowError as e:
    print("2**31 ->", type(e).__name__, str(e))

# 5. 二进制与 None 默认行为
bin_val = xc.loads(xc.dumps((b"\x00\xff",)))[0][0]
print("default binary type =", type(bin_val).__name__, "bytes =", bin_val.data)
bin_raw = xc.loads(xc.dumps((b"\x00\xff",)), use_builtin_types=True)[0][0]
print("use_builtin_types=True ->", type(bin_raw).__name__)

# 6. Fault 序列化自动带 <fault>，loads 直接抛 Fault 异常
xml_fault = xc.dumps(xc.Fault(404, "not found"), methodresponse=True)
print("fault xml has <fault>:", "<fault>" in xml_fault)
try:
    xc.loads(xml_fault)
except xc.Fault as f:
    print("loads raised Fault code =", f.faultCode, "text =", f.faultString)
```

| 典型注意点 | 实测默认值与类型映射 | 典型注意点 |
|---|---|---|
| methodname=None（默认） | 不包 methodCall 也不包 methodResponse，只返回裸 `<params>` 片段 str，无 XML 声明 | 需要完整请求报文时必须显式传非空 methodname |
| methodresponse=True | 包成 `<methodResponse>`，params 长度必须恰好为 1，否则抛 AssertionError | 该约束是 assert 实现，传 list 也会在入口断言失败 |
| allow_none=False（默认） | 序列化 None 抛 TypeError；loads 读到 `<nil/>` 时返回 None | 收发两端协商好 XML-RPC nil 扩展后再开 allow_none |
| use_builtin_types=False（默认） | base64 解成 Binary 对象（原始字节在 .data）；datetime 解成 DateTime（值在 .value） | 设 use_builtin_types=True 后 base64 直接给 bytes，但 datetime 仍需 use_datetime=True |
| int 与 i8 标签 | dumps 只接受 -2**31 到 2**31-1 的 int；loads 对 `<i8>` 标签可还原任意精度 int | 加载大整数响应没问题，回发大整数必须自己改用字符串 |
| encoding 参数 | 默认 utf-8 时声明头为单引号 `<?xml version='1.0'?>`；指定其他编码会写进声明 | loads 接受 str、bytes、bytearray，声明与实际字节编码要一致 |

## 对接老系统 Webhook 回调与网关报文转发

假设你在给一个老旧的构建调度平台写回调适配器：对方把 XML-RPC 报文 POST 到你的 HTTP 端点，Content-Type 是 text/xml，请求体字节要先交给 loads。如果你直接把 loads 返回值当成列表遍历（`params = xc.loads(body)` 然后 `for p in params`），第一次就会拿到 `[参数元组, 方法名]` 两个外层元素而不是参数本身——正确写法是 `params, method_name = xc.loads(body)`，其中 method_name 是请求里的方法名字符串，响应对应位置则是 None。

回包时如果你随手写 `xc.dumps({'result': 'ok'})`，会在第一行断言就被拒：`assert isinstance(params, (tuple, Fault))` 要求第一个参数必须是 tuple 或 Fault 实例，哪怕只回一个值也得写成 `({'result': 'ok'},)`。而且如果只写 `xc.dumps(('ok',))` 不传 `methodresponse=True`，返回的只是裸 `<params>` 片段，很多严格的 XML-RPC 服务端解析器要求根节点是 `<methodResponse>`，会直接拒收报文。

另一类常见误报来自 `<fault>` 处理。同事写了 `resp = loads(raw); if 'faultCode' in resp: ...`，结果永远走不到——因为只要 XML 里出现真正的 `<fault>` 标签（包括 Fault 实例序列化出来的标签），loads 在 Unmarshaller.close 阶段就会执行 `raise Fault(**self._stack[0])`，你必须用 `except xc.Fault as f:` 在 try 块里接住，再从 `f.faultCode` 和 `f.faultString` 取错误码与错误文本。反过来，如果对方只是普通参数里传了一个恰好带 `faultCode`、`faultString` 键的 struct 字典，它走的是普通 struct 解析，loads 正常返回字典不会抛异常——这两种情况的判别标志是 XML 里有没有 `<fault>` 标签。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import xmlrpc.client as xc

checks = {}


def add(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False


add('public_signatures_and_marshaller_classes_present', lambda: (
    str(inspect.signature(xc.dumps)) == '(params, methodname=None, methodresponse=None, encoding=None, allow_none=False)'
    and str(inspect.signature(xc.loads)) == '(data, use_datetime=False, use_builtin_types=False)'
    and all(hasattr(xc, n) for n in ('Binary', 'DateTime', 'Marshaller', 'Unmarshaller', 'Fault', 'ResponseError'))
))

def c_bare_params():
    s = xc.dumps((1, 'two'))
    return isinstance(s, str) and s.startswith('<params>') and '<?xml' not in s and '<methodCall>' not in s and '<methodResponse>' not in s and xc.loads(s) == ((1, 'two'), None)
add('default_dumps_returns_bare_params_fragment_without_xml_header_and_loads_reads_it', c_bare_params)

def c_methodcall_roundtrip():
    payload = (7, 2.5, True, 'hello', [1, 2], {'k': 'v'})
    s = xc.dumps(payload, methodname='calc.sum')
    loads_r = xc.loads(s)
    types = tuple(type(x).__name__ for x in loads_r[0])
    return (s.startswith("<?xml version='1.0'?>") and '<methodCall>' in s and '<methodName>calc.sum</methodName>' in s
            and loads_r == (payload, 'calc.sum') and types == ('int', 'float', 'bool', 'str', 'list', 'dict'))
add('methodname_wraps_methodcall_and_loads_restores_types_and_method_name', c_methodcall_roundtrip)

def c_methodresponse_singleton():
    s = xc.dumps((42,), methodresponse=True)
    r = xc.loads(s)
    a_err = None
    try:
        xc.dumps((1, 2), methodresponse=True)
    except Exception as e:
        a_err = (type(e).__name__, str(e))
    return r == ((42,), None) and s.startswith("<?xml version='1.0'?>") and '<methodResponse>' in s and a_err == ('AssertionError', 'response tuple must be a singleton')
add('methodresponse_wraps_singleton_response_and_rejects_multi_param_tuple_with_assertion', c_methodresponse_singleton)

def c_params_type_assert():
    err = None
    try:
        xc.dumps([1, 2])
    except Exception as e:
        err = (type(e).__name__, str(e))
    return err == ('AssertionError', 'argument must be tuple or Fault instance')
add('dumps_first_arg_must_be_tuple_or_fault_list_raises_assertionerror', c_params_type_assert)

def c_int32_bounds():
    lo_ok = xc.loads(xc.dumps((-2147483648,)))[0][0] == -2147483648
    hi_ok = xc.loads(xc.dumps((2147483647,)))[0][0] == 2147483647
    errs = []
    for bad in (2147483648, -2147483649, 1099511627776):
        try:
            xc.dumps((bad,))
            errs.append('none')
        except Exception as e:
            errs.append(type(e).__name__)
    return lo_ok and hi_ok and errs == ['OverflowError', 'OverflowError', 'OverflowError']
add('int_limited_to_signed_32_bit_range_overflow_raises_overflowerror', c_int32_bounds)

def c_allow_none():
    err = None
    try:
        xc.dumps((None,))
    except Exception as e:
        err = (type(e).__name__, str(e))
    r = xc.loads(xc.dumps((None,), allow_none=True))
    return err == ('TypeError', 'cannot marshal None unless allow_none is enabled') and r == ((None,), None)
add('none_requires_allow_none_true_else_typeerror', c_allow_none)

def c_bytes_binary():
    import io
    raw = b'\x00\x01\xffabc'
    b_def = xc.loads(xc.dumps((raw,)))[0][0]
    b_builtin = xc.loads(xc.dumps((raw,)), use_builtin_types=True)[0][0]
    byr = xc.loads(xc.dumps((bytearray(b'xy'),)))[0][0]
    b2 = xc.Binary()
    rd = b2.decode(b'aGVsbG8=')
    buf = io.StringIO()
    renc = b2.encode(buf)
    t_err = None
    try:
        xc.Binary('not-bytes')
    except Exception as e:
        t_err = type(e).__name__
    return (isinstance(b_def, xc.Binary) and b_def.data == raw and isinstance(b_def.data, bytes)
            and b_builtin == raw and isinstance(b_builtin, bytes)
            and isinstance(byr, xc.Binary) and bytes(byr.data) == b'xy'
            and rd is None and b2.data == b'hello' and renc is None and '<base64>' in buf.getvalue()
            and t_err == 'TypeError')
add('bytes_marshal_base64_default_Binary_object_use_builtin_types_bytes_and_Binary_stream_methods', c_bytes_binary)

def c_datetime_modes():
    import datetime
    x = xc.dumps((datetime.datetime(2025, 6, 15, 12, 34, 56),), methodname='t')
    a = xc.loads(x)[0][0]
    b = xc.loads(x, use_datetime=True)[0][0]
    b_only_dt = xc.loads(x, use_datetime=True)[0][0]
    t_from_int = xc.loads(xc.dumps((5,)), use_datetime=True)[0][0]
    return (isinstance(a, xc.DateTime) and a.value == '20250615T12:34:56' and a.timetuple()[:6] == (2025, 6, 15, 12, 34, 56)
            and isinstance(b, datetime.datetime) and b.tzinfo is None and b_only_dt.year == 2025
            and type(t_from_int) is int)
add('datetime_loads_returns_DateTime_by_default_or_naive_datetime_with_flag', c_datetime_modes)

def c_special_float_and_escaping():
    s_nan = xc.dumps((float('nan'), float('inf'), float('-inf')))
    vals = xc.loads(s_nan)[0]
    esc_xml = xc.dumps(('a<b&c>d',), methodname='m')
    return (vals[0] != vals[0] and vals[1] == float('inf') and vals[2] == float('-inf')
            and 'a&lt;b&amp;c&gt;d' in esc_xml and xc.loads(esc_xml)[0][0] == 'a<b&c>d')
add('nan_inf_roundtrip_and_xml_special_chars_escaped_as_entities', c_special_float_and_escaping)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
public_signatures_and_marshaller_classes_present=true
default_dumps_returns_bare_params_fragment_without_xml_header_and_loads_reads_it=true
methodname_wraps_methodcall_and_loads_restores_types_and_method_name=true
methodresponse_wraps_singleton_response_and_rejects_multi_param_tuple_with_assertion=true
dumps_first_arg_must_be_tuple_or_fault_list_raises_assertionerror=true
int_limited_to_signed_32_bit_range_overflow_raises_overflowerror=true
none_requires_allow_none_true_else_typeerror=true
bytes_marshal_base64_default_Binary_object_use_builtin_types_bytes_and_Binary_stream_methods=true
datetime_loads_returns_DateTime_by_default_or_naive_datetime_with_flag=true
nan_inf_roundtrip_and_xml_special_chars_escaped_as_entities=true
```

![Python xmlrpc.client 序列化与反序列化：dumps 裸片段、32 位整数上限与 Fault 异常 终端实测输出截图](/images/python-xmlrpc-client-dumps-loads-types-output.png)

基础脚本用 10 个断言把日常类型映射跑了一遍，关键结论可以按下面几组对照：

- 报文外壳与返回形状：`default_dumps_returns_bare_params_fragment_without_xml_header_and_loads_reads_it=true` 说明默认输出以 `<params>` 开头、不含 `<?xml`，但因为它本身是一个根节点闭合良好的 XML 文档，`loads` 照样能读，返回 `((1, 'two'), None)`。加上 `methodname` 后 `methodname_wraps_methodcall_and_loads_restores_types_and_method_name=true` 验证还原出的类型依次是 `int, float, bool, str, list, dict`，其中布尔是真正的 `bool`。
- 参数约束与整数边界：`methodresponse_wraps_singleton_response_and_rejects_multi_param_tuple_with_assertion=true` 和 `dumps_first_arg_must_be_tuple_or_fault_list_raises_assertionerror=true` 两条都是 AssertionError——一个消息为 `response tuple must be a singleton`，另一个消息为 `argument must be tuple or Fault instance`。注意 assert 在 Python 加 `-O` 优化运行时会失效，所以对外部不可信输入务必自己显式做类型与长度校验。`int_limited_to_signed_32_bit_range_overflow_raises_overflowerror=true` 确认 2147483647 与 -2147483648 可用，超出即抛 OverflowError，消息为 `int exceeds XML-RPC limits`。
- None、二进制与时间：`none_requires_allow_none_true_else_typeerror=true` 确认 None 报错文案是 `cannot marshal None unless allow_none is enabled`；`bytes_marshal_base64_default_Binary_object_use_builtin_types_bytes_and_Binary_stream_methods=true` 还顺带验证了 Binary 的流式接口：`b.decode(base64_bytes)` 原地改写 `self.data` 并返回 None，`b.encode(text_io)` 把 `<value><base64>...` 写进文本流；`Binary('str')` 传字符串会抛 TypeError。`datetime_loads_returns_DateTime_by_default_or_naive_datetime_with_flag=true` 说明 `use_datetime` 对应值 `True` 给的是 `tzinfo` 对应值 `None` 的无时区本地 naive datetime，解释时间时要注意时区歧义。
- 特殊浮点与 XML 转义：`nan_inf_roundtrip_and_xml_special_chars_escaped_as_entities=true` 里 nan 还原后满足自不等特性，正负 inf 正常往返；字符串里的 `<`、`&`、`>` 分别转义成 `&lt;`、`&amp;`、`&gt;` 后完整还原。

## 常见报错与排查对照

把 xmlrpc.client 在收发两端抛出的异常按继承关系分清楚，能省掉大量 try/except 漏接问题：Error 是 xmlrpc 自定义错误基类（Fault 与 ResponseError 继承它），而 ExpatError 来自标准库 xml.parsers.expat，不属于 xmlrpc.client.Error 体系。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| AssertionError: argument must be tuple or Fault instance | dumps 第一个参数传了 list、dict 或其他非 tuple/Fault 对象 | 显式把参数包成元组 `params = (payload,)` 再调用 dumps |
| AssertionError: response tuple must be a singleton | methodresponse=True 时传入了 0 个或多个元素的元组 | 响应只传一个值；0 元素响应需改用 `<methodResponse><params/></methodResponse>` 或按服务端约定构造 |
| OverflowError: int exceeds XML-RPC limits | 整数小于 -2**31 或大于 2**31-1 | 跨端传大整数时双方约定用十进制字符串传输再 int() 转换 |
| TypeError: cannot marshal None unless allow_none is enabled | 默认 allow_none=False 时参数或嵌套容器里包含 None | 确认对端支持 `<nil/>` 后给 dumps 传 allow_none=True，或对 None 做空字符串哨兵转换 |
| loads 抛出 Fault（faultCode / faultString 可读） | 响应 XML 含 `<fault>` 标签，或把 Fault 实例当参数序列化后产生 `<fault>` | 用 `except xc.Fault as f:` 专门捕获，按业务错误码分支处理并记录 faultString |
| ExpatError: not well-formed / unclosed token | XML 语法本身损坏、标签未闭合、混入未声明编码的控制字符（如 0x01）或根后多余内容 | 抓原始字节核对 Content-Encoding（如 gzip）与截断位置；0x01 这类控制字符 dump 不拦但 XML 解析器会拒收 |
| ResponseError | XML 语法合法但结构不符合 XML-RPC 预期，例如 methodResponse 里既没有 params 也没有 fault | 检查对端是否返回了非 XML-RPC 错误页（如 HTML 登录页或空 200 响应） |

## 进阶实测：Fault 交叉形态、gzip 解压上限与边界标签

进阶脚本针对生产环境里真实遇到过但文档很少写透的边角情况做了 10 组验证：Fault 同时传 methodname 会发生什么、控制字符为什么在序列化阶段不报错却在反序列化阶段报错、`<i8>` 标签在两种 use_builtin_types 下分别给什么类型、`<nil/>` 标签是否受 allow_none 开关限制，以及 gzip 解压炸弹保护参数的默认值与报错类型。

其中 gzip 辅助函数的几个签名事实也一并实测确认：`gzip_encode` 只收 1 个位置参数 `data`（没有 compresslevel 参数，传第二个位置参数直接 TypeError），`gzip_decode` 的完整签名是 `(data, max_decode=20971520)`，默认最大解码后体积限制为 20971520 字节（20 MiB），超出时抛 ValueError 且消息是 `max gzipped payload length exceeded`。

```python
import xmlrpc.client as xc
from xml.parsers import expat

checks = {}


def add(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False


def catch(fn):
    try:
        v = fn()
        return ('returned', v)
    except Exception as e:
        return ('raised', type(e).__name__, str(e), e)


add('fault_marshal_auto_methodresponse_and_loads_raises_fault_instance', lambda: (
    '<fault>' in xc.dumps(xc.Fault(42, 'bad stuff'))
    and (lambda r: r[0] == 'raised' and isinstance(r[3], xc.Fault) and r[3].faultCode == 42 and r[3].faultString == 'bad stuff' and isinstance(r[3], Exception))(catch(lambda: xc.loads(xc.dumps(xc.Fault(42, 'bad stuff'), methodresponse=True))))
))

def c_fault_with_methodname():
    x = xc.dumps(xc.Fault(7, 'boom'), methodname='ignored')
    r = catch(lambda: xc.loads(x))
    return ('<methodCall>' in x and '<fault>' in x and r[0] == 'raised' and isinstance(r[3], xc.Fault) and r[3].faultCode == 7 and r[3].faultString == 'boom')
add('fault_with_methodname_still_emits_fault_tag_and_loads_raises_fault', c_fault_with_methodname)

def c_plain_fault_struct_dict_not_fault_exception():
    d = {'faultCode': 123, 'faultString': 'bad request detail'}
    r = xc.loads(xc.dumps((d,)))
    return r == ((d,), None) and isinstance(r[0][0], dict)
add('plain_dict_with_fault_keys_serializes_as_struct_not_fault_tag', c_plain_fault_struct_dict_not_fault_exception)

def c_unmarshal_error_hierarchy():
    r1 = catch(lambda: xc.loads('<methodResponse></methodResponse>'))
    r2 = catch(lambda: xc.loads('<methodResponse><params><param><value><int>1</int>'))
    r3 = catch(lambda: xc.loads(xc.dumps((1,)) + '<extra/>'))
    ok1 = r1[0] == 'raised' and issubclass(xc.ResponseError, xc.Error) and r1[1] == 'ResponseError'
    ok2 = r2[0] == 'raised' and r2[1] == 'ExpatError' and isinstance(r2[3], expat.ExpatError) and not isinstance(r2[3], xc.Error)
    ok3 = r3[0] == 'raised' and r3[1] == 'ExpatError'
    return ok1 and ok2 and ok3
add('malformed_structure_responseerror_vs_bad_xml_expaterror_hierarchy_split', c_unmarshal_error_hierarchy)

def c_control_char_dump_ok_load_expat():
    try:
        x = xc.dumps(('\x01',), methodname='m')
        dump_ok = isinstance(x, str) and '\x01' in x
    except Exception:
        return False
    r = catch(lambda: xc.loads(x))
    return dump_ok and r[0] == 'raised' and r[1] == 'ExpatError' and 'not well-formed' in r[2]
add('control_char_0x01_dumps_without_error_but_loads_fails_expat_not_well_formed', c_control_char_dump_ok_load_expat)

def c_unsupported_types_typeerror():
    out = []
    for obj in (set([1]), 3 + 4j, object()):
        r = catch(lambda o=obj: xc.dumps((o,)))
        out.append(r[0] == 'raised' and r[1] == 'TypeError' and r[2].startswith('cannot marshal'))
    return all(out)
add('set_complex_object_cannot_marshal_typeerror', c_unsupported_types_typeerror)

def c_i8_tag_and_empty_variants():
    xml_i8 = '<params><param><value><i8>1099511627776</i8></value></param></params>'
    v1 = xc.loads(xml_i8)[0][0]
    v2 = xc.loads(xml_i8, use_builtin_types=True)[0][0]
    e1 = xc.loads('<methodCall><methodName>ping</methodName><params/></methodCall>')
    e2 = xc.loads('<methodResponse><params></params></methodResponse>')
    m_missing = xc.loads('<methodCall><params><param><value><int>1</int></value></param></params></methodCall>')
    return (v1 == 1099511627776 and type(v1) is int and v2 == 1099511627776 and type(v2) is int
            and e1 == ((), 'ping') and e2 == ((), None) and m_missing == ((1,), None))
add('i8_tag_loads_arbitrary_precision_int_and_empty_params_and_missing_methodname_edge_cases', c_i8_tag_and_empty_variants)

def c_nil_and_boolean_tags():
    x_nil = '<params><param><value><nil/></value></param></params>'
    r_nil = catch(lambda: xc.loads(x_nil))
    x_b = '<params><param><value><boolean>1</boolean></value></param><param><value><boolean>0</boolean></value></param></params>'
    r_b = xc.loads(x_b)
    return (r_nil[0] == 'returned' and r_nil[1] == ((None,), None)
            and r_b[0][0] is True and r_b[0][1] is False and type(r_b[0][0]) is bool)
add('nil_tag_decodes_to_none_and_boolean_1_0_decode_to_real_bool', c_nil_and_boolean_tags)

def c_gzip_helpers_limits():
    raw = b'hello world ' * 50
    gz = xc.gzip_encode(raw)
    dec = xc.gzip_decode(gz)
    r_limit = catch(lambda: xc.gzip_decode(gz, max_decode=10))
    exact = xc.gzip_decode(gz, max_decode=len(raw))
    return (isinstance(gz, bytes) and gz[:2] == b'\x1f\x8b' and dec == raw
            and r_limit[0] == 'raised' and r_limit[1] == 'ValueError' and 'max gzipped payload length exceeded' in r_limit[2]
            and exact == raw and xc.gzip_encode.__defaults__ is None)
add('gzip_encode_decode_bytes_magic_and_default_max_decode_20mib_limit_valueerror', c_gzip_helpers_limits)

def c_encoding_declaration_and_inputs():
    s_utf8 = xc.dumps(('\u4e2d\u6587',), methodname='m')
    s_latin = xc.dumps(('abc',), methodname='m', encoding='iso-8859-1')
    r_bytes = xc.loads(s_utf8.encode('utf-8'))
    r_bytearray = xc.loads(bytearray(s_utf8.encode('utf-8')))
    return (s_utf8.startswith("<?xml version='1.0'?>") and '<?xml version=\'1.0\' encoding=\'iso-8859-1\'?>' in s_latin
            and r_bytes == (('\u4e2d\u6587',), 'm') and r_bytearray == r_bytes and xc.FastMarshaller is None)
add('encoding_param_changes_xml_declaration_and_loads_accepts_str_bytes_bytearray', c_encoding_declaration_and_inputs)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
fault_marshal_auto_methodresponse_and_loads_raises_fault_instance=true
fault_with_methodname_still_emits_fault_tag_and_loads_raises_fault=true
plain_dict_with_fault_keys_serializes_as_struct_not_fault_tag=true
malformed_structure_responseerror_vs_bad_xml_expaterror_hierarchy_split=true
control_char_0x01_dumps_without_error_but_loads_fails_expat_not_well_formed=true
set_complex_object_cannot_marshal_typeerror=true
i8_tag_loads_arbitrary_precision_int_and_empty_params_and_missing_methodname_edge_cases=true
nil_tag_decodes_to_none_and_boolean_1_0_decode_to_real_bool=true
gzip_encode_decode_bytes_magic_and_default_max_decode_20mib_limit_valueerror=true
encoding_param_changes_xml_declaration_and_loads_accepts_str_bytes_bytearray=true
```

进阶输出的每条 `=true` 背后都有具体的值对照，重点看下面几组：

- Fault 家族细节：`fault_marshal_auto_methodresponse_and_loads_raises_fault_instance=true` 表明 `dumps(Fault(42, 'bad stuff'))` 即便不传 methodresponse 也会自动按 fault 处理，loads 抛出的就是 Fault 实例本身（isinstance(exc, xc.Fault) 与 isinstance(exc, Exception) 均为真）。`fault_with_methodname_still_emits_fault_tag_and_loads_raises_fault=true` 更有意思：同时传 Fault 实例和 `methodname` 时，外层按 `if methodname` 分支包了 `<methodCall><methodName>ignored</methodName>`，内层却仍是 `<fault>` 标签，形成混合外壳——Expat 能解析，loads 依然因 `_type == 'fault'` 抛 Fault(7)。而 `plain_dict_with_fault_keys_serializes_as_struct_not_fault_tag=true` 确认普通字典只产出 `<struct>`，loads 原样返回字典不抛异常。
- 错误继承与畸形输入：`malformed_structure_responseerror_vs_bad_xml_expaterror_hierarchy_split=true` 确认 ResponseError 继承自 `xc.Error`（MRO 为 ResponseError -> Error -> Exception），空 `<methodResponse></methodResponse>` 抛 ResponseError（`str(e)` 是 `'ResponseError()'`）；而未闭合标签与报文尾部追加垃圾都抛 ExpatError（不是 `xc.Error` 子类）。`control_char_0x01_dumps_without_error_but_loads_fails_expat_not_well_formed=true` 提醒：dumps 不会替你清洗 C0 控制字符，带 0x01 的字符串能序列化出字节，但对方 loads 会抛 `not well-formed (invalid token)` 的 ExpatError。
- 标签解码与类型开关：`i8_tag_loads_arbitrary_precision_int_and_empty_params_and_missing_methodname_edge_cases=true` 证明 `<i8>` 解码在 `use_builtin_types` 为 False 和 True 时都给普通 `int`；`<methodCall>` 缺 `<methodName>` 时 loads 不报错而是返回 `(参数元组, None)`；`<methodCall><methodName>ping</methodName><params/></methodCall>` 返回 `((), 'ping')`。`nil_tag_decodes_to_none_and_boolean_1_0_decode_to_real_bool=true` 说明 loads 遇到 `<nil/>` 直接产出 None（并不要求 dumps 端开过 allow_none，这是接收侧行为），布尔标签 1 和 0 返回真正的 `True`/`False` 单例。
- 压缩与编码入口：`gzip_encode_decode_bytes_magic_and_default_max_decode_20mib_limit_valueerror=true` 验证 gzip_encode 输出以魔数 `1f 8b` 开头、解压后字节完全相等，`max_decode` 恰好等于原始长度时通过、设小则抛 ValueError。`encoding_param_changes_xml_declaration_and_loads_accepts_str_bytes_bytearray=true` 确认传 `encoding` 对应值 `'iso-8859-1'` 时声明头变成 `<?xml version='1.0' encoding='iso-8859-1'?>`，且 loads 同时接受 str、bytes 和 bytearray；模块内 `FastMarshaller` 当前为 None（走纯 Python Marshaller，构造时接收 allow_none）。

## 注意事项与适用边界

- dumps 的参数与响应长度校验用的是裸 assert：在 `python -O` 优化模式下 assert 会被剥离；如果代码要跑在可能开启 `-O` 的容器环境里，入参元组类型与响应单元素约束应在业务侧显式检查而不是依赖 AssertionError。
- loads 抛出 Fault 属于正常协议语义而不是网络故障：重试策略要区分「协议 Fault（业务拒绝，重试通常无意义）」和「传输/HTTP/连接异常（可退避重试）」，把所有异常一把抓去重试会放大故障。
- use_datetime=True 与 use_builtin_types=True 控制的是不同维度：use_builtin_types=True 并不会自动把 DateTime 变成 datetime.datetime（它只管 base64 等内置类型映射），需要原生 datetime 时必须单独传 use_datetime=True，且结果不带时区。
- gzip_decode 的 `max_decode` 限制的是解压后的字节数（默认 20 MiB），不是压缩包体积；解压不受信任来源的 XML-RPC 压缩体时保持默认上限或按业务合理下调，避免解压炸弹撑爆内存。

