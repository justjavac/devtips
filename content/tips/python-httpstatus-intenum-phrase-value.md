---
title: HTTPStatus 枚举实测：IntEnum 格式化变化、双向反查与 in 坑
slug: python-httpstatus-intenum-phrase-value
summary: 实测 HTTPStatus 的格式化输出、反查异常类型与 in 成员运算细节。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-24'
publishedAt: '2026-08-24'
tags:
- python
- http
- enum
- intenum
- stdlib
---

本篇实测 Python 标准库 `http` 模块里的 `HTTPStatus` 状态码枚举：它是 `enum.IntEnum` 子类，同时带来 `.value`、`.phrase`、`.name` 三种标识，却在字符串格式化、圆括号与方括号反查、`in` 成员运算和算术运算上藏着一串容易踩错的版本行为。

很多项目里都见过手写的状态码字典或者散落在代码里的魔法数字：一边写 `if code == 404:`，另一边拼响应状态行时又查一张自定义文案表，时间一长字典里的说明文字与标准原因短语不一致，或者把成员名写错只能在运行时撞见键错误。`http.HTTPStatus` 把标准 HTTP 状态码、成员常量名和英文原因短语收进同一个枚举类型，既可以直接和整数比较，又可以用 `is` 判断单例身份。本机在 Python 3.13.10 上实测其规范迭代成员数为 `62`，按定义顺序迭代的前六个值精确为 `[100, 101, 102, 103, 200, 201]`；`from http import HTTPStatus` 与 `http.HTTPStatus` 是同一个类对象。

字符串格式化最容易让老用户意外：Python 3.11 起 `IntEnum` 把格式化改为委托底层整数，所以在 3.13.10 下 `str()`、f-string 与 `%s`、`%d` 对 `OK` 全输出 `'200'`，只有 `repr()` 输出 `<HTTPStatus.OK: 200>`，打印成员名要显式取 `.name`。反查同样泾渭分明：圆括号只按 `value` 匹配，传 `'404'` 或 `'NOT_FOUND'` 字符串都抛 `ValueError`；方括号只按名字键查，传整数 `404` 抛 `KeyError`。

`in` 与别名表也值得单独提醒：`404 in HTTPStatus` 为 `True`、`999` 为 `False`，但 `'NOT_FOUND' in HTTPStatus` 也安静返回 `False` 不抛 `TypeError`，按名判断须改用 `in HTTPStatus.__members__`。而 `__members__` 键数实测为 `66` 而非 `62`——多出的 4 个键是旧命名别名，指向现代规范命名的同一单例。此外成员不可改值、与整数哈希一致，但 `HTTPStatus.OK + 1` 会退化为普通 `int` 而丢失 `.phrase`。

## 操作与核心参数

下面这段核心代码在纯内存验证 `HTTPStatus` 的关键契约：断言 `IntEnum` 与 `int` 双重继承、成员数 `62` 与前六个值，核对成员三属性、六种字符串转换、`OK` 加一退化为 `int` 及状态行拼接。

后半段批量捕获圆括号与方括号错配的异常类型名，得到精确的 `KeyError` 与 `ValueError` 序列，并打印 `in` 运算五种结果与 `__members__` 按名查找对照，输出七行纯 ASCII 文本且多次运行不变。

```python
import enum
from http import HTTPStatus

assert issubclass(HTTPStatus, int) and issubclass(HTTPStatus, enum.IntEnum)
assert len(HTTPStatus) == 62
first6 = [s.value for s in list(HTTPStatus)[:6]]
assert first6 == [100, 101, 102, 103, 200, 201]
ok = HTTPStatus.OK
assert type(ok.value) is int and isinstance(ok, int) and ok == 200
assert ok is HTTPStatus(200) and ok is HTTPStatus(int('200'))
assert HTTPStatus['NOT_FOUND'] is HTTPStatus.NOT_FOUND
assert HTTPStatus(404) is HTTPStatus.NOT_FOUND
assert HTTPStatus.IM_A_TEAPOT.phrase == "I'm a Teapot"
assert HTTPStatus.NO_CONTENT.phrase == 'No Content'
six = (str(ok), f'{ok}', f'{ok:d}', '%s' % ok, '%d' % ok, repr(ok))
assert six == ('200', '200', '200', '200', '200', '<HTTPStatus.OK: 200>')
plus = ok + 1
assert type(plus) is int and plus == 201 and HTTPStatus(plus) is HTTPStatus.CREATED
assert f'HTTPStatus.{ok.name}' == 'HTTPStatus.OK'
line = 'HTTP/1.1 ' + str(HTTPStatus.NOT_FOUND.value) + ' ' + HTTPStatus.NOT_FOUND.phrase
assert line == 'HTTP/1.1 404 Not Found'

def err_of(fn):
    try:
        fn()
        return 'NO_ERR'
    except Exception as e:
        return type(e).__name__

errs = (err_of(lambda: HTTPStatus[404]), err_of(lambda: HTTPStatus('404')),
        err_of(lambda: HTTPStatus('NOT_FOUND')), err_of(lambda: HTTPStatus(999)))
assert errs == ('KeyError', 'ValueError', 'ValueError', 'ValueError')
in_vals = (404 in HTTPStatus, 999 in HTTPStatus, HTTPStatus.OK in HTTPStatus,
           'abc' in HTTPStatus, 'NOT_FOUND' in HTTPStatus)
assert in_vals == (True, False, True, False, False)
assert ('NOT_FOUND' in HTTPStatus.__members__) is True

print('count_and_first6=' + str(len(HTTPStatus)) + ' ' + str(first6))
print('str_of_OK=' + str(ok) + ' repr_of_OK=' + repr(ok))
print('teapot_phrase=' + HTTPStatus.IM_A_TEAPOT.phrase)
print('OK_plus_1_type=' + type(plus).__name__)
print('lookup_err_types=' + ','.join(errs))
print('in_operator_tuple=' + str(in_vals))
print('status_line=' + line)
```

| Python 3.13.10 实测结果 | 含义与匹配依据 | Python 3.13.10 实测结果 |
|---|---|---|
| `HTTPStatus.OK.value` 等三属性 | 分别对应协议状态码整数、英文原因短语与枚举常量名字符串 | `OK` 三者精确为 `200`、`OK`、`OK`；`NO_CONTENT` 短语含空格 |
| `HTTPStatus.IM_A_TEAPOT` 成员 | RFC 2324 彩蛋状态码常量，三个属性同样遵循统一结构 | `value` 为 `418`，`phrase` 精确为带撇号的 `"I'm a Teapot"` |
| `str()`、f-string、`%s` 格式化 | 自 Python 3.11 起 `IntEnum` 格式化直接委托 `int` 的行为 | 五种写法对 `OK` 全输出 `'200'`；`repr` 为 `<HTTPStatus.OK: 200>` |
| `HTTPStatus(value)` 圆括号构造 | 按成员 `value` 查找并返回缓存的单例对象，不做字符串转整数 | `HTTPStatus(404)` 是 `NOT_FOUND`；传 `'404'` 字符串抛 `ValueError` |
| `HTTPStatus[name]` 方括号取值 | 查成员名映射字典（含别名键），要求键是字符串名 | `HTTPStatus['NOT_FOUND']` 成功；传整数 `404` 抛 `KeyError` |
| `in HTTPStatus` 与 `in __members__` | 前者检查枚举成员或数值，后者检查成员名字符串键 | `'NOT_FOUND'` 对前者得 `False`、对后者得 `True` |
| 加减算术运算与 `setattr` 改值 | `IntEnum` 参与整数运算后按普通 `int` 返回；成员属性只读 | `OK + 1` 类型为 `int` 且无 `.phrase`；改 `value` 抛 `AttributeError` |

## 手写网络客户端与网关状态码统一映射

设想你在写一个同时对接内部微服务和第三方 HTTP 接口的 Python 客户端网关：上游返回的状态码可能是 `urllib` 响应里的 `.status`（整数）、配置文件里写死的文本 `'404'`，或者是运维口头传来的成员名 `'NOT_FOUND'`。网关需要根据状态码做三类决策：把 `1xx` 以外的普通响应按类别归类、给内部告警日志附上可读的英文原因短语、把状态码透传回给调用方时拼出合法的 HTTP 状态行。如果代码里到处散落 `if code == 404` 和手写文案字典，新增一个状态码就要同步改好几个地方；如果把所有输入都直接塞进 `HTTPStatus[...]` 或 `HTTPStatus(...)`，一旦来源类型不同就会撞上 `KeyError` 与 `ValueError` 混淆。

稳妥的做法是在网关边界写一个小的归一化入口函数，按输入类型分流：拿到 `int` 先用 `HTTPStatus(code)` 走圆括号按值构造并捕获 `ValueError` 处理未登记码；拿到成员名字符串先通过 `'...' in HTTPStatus.__members__` 或方括号 `HTTPStatus[name]` 显式走按名通道；拿到来自 HTTP 头的数字字符串则先显式 `int(text)` 再传圆括号（若字符串内容不是合法十进制整数，`int()` 自身的 `ValueError` 也能一起捕获）。归一化成 `HTTPStatus` 枚举成员之后，业务层比较统一写 `st is HTTPStatus.NOT_FOUND` 或 `st == HTTPStatus.NOT_FOUND`，拼标准状态行用 `str(st.value) + ' ' + st.phrase`，打印告警时想带可读成员名就显式写 `st.name`。

上线前一定要用真实输入分布做回归测试，尤其覆盖未分配数值（如 `999`）、字符串形式的数值、别名常量名以及边界合法码。需要兼容仍在运行 Python 3.11 及以下版本的老节点时，不要裸写 `999 in HTTPStatus`（老版本对非成员数值的 `in` 可能抛 `TypeError`），改用本篇验证过的「`try` 圆括号构造并捕获 `(ValueError, TypeError)`」辅助函数，在所有版本上都能得到稳定的布尔判定。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import enum
import http
import sys
from http import HTTPStatus


def safe(fn):
    try:
        return fn() is True
    except Exception:
        return False


def err_type(fn):
    try:
        fn()
        return 'NO_ERR'
    except Exception as e:
        return type(e).__name__


def check_module_and_inheritance():
    return (http.HTTPStatus is HTTPStatus and issubclass(HTTPStatus, int)
            and issubclass(HTTPStatus, enum.IntEnum)
            and isinstance(HTTPStatus.OK, int) and type(HTTPStatus.OK.value) is int)


def check_count_and_first_six():
    vals = [s.value for s in list(HTTPStatus)[:6]]
    return len(HTTPStatus) == 62 and type(len(HTTPStatus)) is int and vals == [100, 101, 102, 103, 200, 201]


def check_common_members_table():
    expected = [
        ('OK', 200, 'OK'),
        ('CREATED', 201, 'Created'),
        ('NO_CONTENT', 204, 'No Content'),
        ('MOVED_PERMANENTLY', 301, 'Moved Permanently'),
        ('BAD_REQUEST', 400, 'Bad Request'),
        ('UNAUTHORIZED', 401, 'Unauthorized'),
        ('FORBIDDEN', 403, 'Forbidden'),
        ('NOT_FOUND', 404, 'Not Found'),
        ('INTERNAL_SERVER_ERROR', 500, 'Internal Server Error'),
        ('SERVICE_UNAVAILABLE', 503, 'Service Unavailable'),
    ]
    got = []
    for name, val, phrase in expected:
        m = HTTPStatus.__members__[name]
        got.append((m.name, m.value, m.phrase))
        assert m.name == name and m.value == val and m.phrase == phrase
    return got == [(n, v, p) for n, v, p in expected]


def check_teapot():
    t = HTTPStatus.IM_A_TEAPOT
    return t.value == 418 and t.phrase == "I'm a Teapot" and t.name == 'IM_A_TEAPOT' and t is HTTPStatus(418)


def check_status_line_concat():
    s404 = 'HTTP/1.1 ' + str(HTTPStatus.NOT_FOUND.value) + ' ' + HTTPStatus.NOT_FOUND.phrase
    s200 = 'HTTP/1.1 ' + str(HTTPStatus.OK.value) + ' ' + HTTPStatus.OK.phrase
    return s404 == 'HTTP/1.1 404 Not Found' and s200 == 'HTTP/1.1 200 OK'


def check_int_eq_singleton():
    ok = HTTPStatus.OK
    return (ok == 200 and isinstance(ok, int) and ok is HTTPStatus(200)
            and ok.name == 'OK' and type(int(ok)) is int and int(ok) == 200
            and (HTTPStatus.NOT_FOUND == 404) and HTTPStatus.NOT_FOUND != HTTPStatus.OK)


def check_six_string_forms():
    ok = HTTPStatus.OK
    six = (str(ok), f'{ok}', f'{ok:d}', '%s' % ok, '%d' % ok, repr(ok))
    return six == ('200', '200', '200', '200', '200', '<HTTPStatus.OK: 200>') and f'{ok!r}' == repr(ok)


def check_arithmetic_plain_int():
    r = HTTPStatus.OK + 1
    return (type(r) is int and r == 201 and not isinstance(r, HTTPStatus)
            and not hasattr(r, 'phrase') and HTTPStatus(r) is HTTPStatus.CREATED)


def check_lookup_success_forms():
    return (HTTPStatus(404) is HTTPStatus.NOT_FOUND
            and HTTPStatus['NOT_FOUND'] is HTTPStatus.NOT_FOUND
            and getattr(HTTPStatus, 'NOT_FOUND') is HTTPStatus.NOT_FOUND
            and HTTPStatus(int('404')) is HTTPStatus.NOT_FOUND
            and HTTPStatus.OK is HTTPStatus.OK)


def check_lookup_error_matrix():
    errs = (
        err_type(lambda: HTTPStatus[404]),
        err_type(lambda: HTTPStatus['NOT_A_REAL_MEMBER_ZZ']),
        err_type(lambda: HTTPStatus('404')),
        err_type(lambda: HTTPStatus('NOT_FOUND')),
        err_type(lambda: HTTPStatus(999)),
    )
    return errs == ('KeyError', 'KeyError', 'ValueError', 'ValueError', 'ValueError')


def main():
    results = [
        ('module_attr_and_intenum_inheritance', safe(check_module_and_inheritance)),
        ('member_count_62_first_six_values', safe(check_count_and_first_six)),
        ('common_members_value_phrase_name', safe(check_common_members_table)),
        ('teapot_418_phrase_exact', safe(check_teapot)),
        ('http_status_line_concat_exact', safe(check_status_line_concat)),
        ('int_equality_and_singleton_cache', safe(check_int_eq_singleton)),
        ('six_string_conversions_exact', safe(check_six_string_forms)),
        ('arithmetic_degrades_plain_int', safe(check_arithmetic_plain_int)),
        ('paren_value_bracket_name_success', safe(check_lookup_success_forms)),
        ('lookup_error_types_five_matrix', safe(check_lookup_error_matrix)),
    ]
    keys = [k for k, _ in results]
    bad = [k for k, v in results if v is not True]
    if len(results) != 10 or len(set(keys)) != 10 or bad:
        sys.stderr.write('failed checks: ' + ','.join(bad) + '\n')
        sys.exit(1)
    sys.stdout.write(''.join(f'{k}=true\n' for k in keys))


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
module_attr_and_intenum_inheritance=true
member_count_62_first_six_values=true
common_members_value_phrase_name=true
teapot_418_phrase_exact=true
http_status_line_concat_exact=true
int_equality_and_singleton_cache=true
six_string_conversions_exact=true
arithmetic_degrades_plain_int=true
paren_value_bracket_name_success=true
lookup_error_types_five_matrix=true
```

![HTTPStatus 枚举实测：IntEnum 格式化变化、双向反查与 in 坑 终端实测输出截图](/images/python-httpstatus-intenum-phrase-value-output.png)

前三行把类的身份、继承结构与成员规模固定下来。`module_attr_and_intenum_inheritance=true` 验证 `http.HTTPStatus is HTTPStatus` 为真，`issubclass(HTTPStatus, int)` 与 `issubclass(HTTPStatus, enum.IntEnum)` 同时为真，且 `isinstance(HTTPStatus.OK, int)` 为真而 `type(HTTPStatus.OK.value)` 精确是普通 `int`。这意味着枚举成员本身就是 `int` 实例，可以直接传给期望整数的函数或参与数值比较，而不需要到处手动 `.value`。`member_count_62_first_six_values=true` 测得 `len(HTTPStatus)` 精确为 `62`（类型也是 `int`），列表切片前六名成员的 `.value` 精确组成 `[100, 101, 102, 103, 200, 201]`——前四个是 `1xx` 信息类（含较新的 `103` Early Hints），随后进入 `200`、`201`。`common_members_value_phrase_name=true` 对十个常用成员逐项核对了 `(name, value, phrase)` 三元组，包括 `'No Content'`、`'Moved Permanently'`、`'Internal Server Error'` 这些含空格的官方英文短语，大小写与空格完全按标准原样保留。

第四到第七行聚焦三个属性的具体分工与格式化大坑。`teapot_418_phrase_exact=true` 确认彩蛋成员 `IM_A_TEAPOT` 的 `value` 是 `418`、`.phrase` 精确等于带撇号的 `"I'm a Teapot"`、`.name` 是 `'IM_A_TEAPOT'`，且 `t is HTTPStatus(418)` 为真。`http_status_line_concat_exact=true` 用 `'HTTP/1.1 ' + str(HTTPStatus.NOT_FOUND.value) + ' ' + HTTPStatus.NOT_FOUND.phrase` 精确拼出 `'HTTP/1.1 404 Not Found'`，`OK` 对应拼出 `'HTTP/1.1 200 OK'`——写原生套接字或网关响应行时这正是标准用法。`int_equality_and_singleton_cache=true` 验证 `ok == 200` 与 `HTTPStatus.NOT_FOUND == 404` 为真、不同成员互不相等，`ok is HTTPStatus(200)` 为真说明按值构造返回的是枚举类内缓存的同一单例对象，`int(ok)` 的类型也是纯 `int`。`six_string_conversions_exact=true` 是本篇最容易被忽略的一行：对 `HTTPStatus.OK` 取 `str()`、f-string 默认插值、`f'{ok:d}'`、`'%s' % ok`、`'%d' % ok` 五种结果全部精确等于 `'200'`，只有 `repr(ok)`（以及 `f'{ok!r}'`）等于 `'<HTTPStatus.OK: 200>'`。原因就是 Python 3.11 起 `IntEnum` 把字符串与格式化委托给 `int`；所以日志里想输出 `HTTPStatus.OK` 字样，必须显式写 `ok.name` 或自行拼接类名。

第八行解释算术运算为什么会「掉出」枚举世界。`arithmetic_degrades_plain_int=true` 断言 `r = HTTPStatus.OK + 1` 满足 `type(r) is int`、`r == 201`，同时 `not isinstance(r, HTTPStatus)` 且 `not hasattr(r, 'phrase')`。如果你把 `OK + 1` 的结果继续当枚举用去访问 `.phrase` 或 `.name`，就会收到 `AttributeError`；正确的衔接方式是像脚本里那样用 `HTTPStatus(r)` 重新按值包装——这里 `201` 恰好对应 `CREATED`，`HTTPStatus(r) is HTTPStatus.CREATED` 断言成立，但若算术结果不是已登记状态码（例如 `HTTPStatus.OK.value + 999`），重新构造就会抛 `ValueError`。

第九、十行把反查的成功通道与失败异常类型彻底分开。`paren_value_bracket_name_success=true` 同时验证四种正确取法：`HTTPStatus(404)`、`HTTPStatus['NOT_FOUND']`、`getattr(HTTPStatus, 'NOT_FOUND')` 和先转整数的 `HTTPStatus(int('404'))` 全部 `is HTTPStatus.NOT_FOUND`。`lookup_error_types_five_matrix=true` 用捕获 `Exception` 记录 `type(e).__name__` 的辅助函数核对五种错配，结果顺序精确为 `('KeyError', 'KeyError', 'ValueError', 'ValueError', 'ValueError')`：方括号传整数 `404` 抛 `KeyError`，因为它去名字映射表里找键 `404` 而字典键都是字符串名；方括号传不存在的 `'NOT_A_REAL_MEMBER_ZZ'` 自然是 `KeyError`；圆括号传数字字符串 `'404'` 或名字字符串 `'NOT_FOUND'` 都抛 `ValueError`，因为圆括号只做枚举成员的 `value` 比对，不会替你 `int()` 转换或按名字解释；圆括号传未注册整数 `999` 同样抛 `ValueError`。记住口诀：圆括号管数值值、方括号管名字字符串，两边传错类型连异常基类都不一样，排查时先看异常是 `KeyError` 还是 `ValueError` 就能立刻定位是哪条通道用错了。

## 常见报错与排查对照

下面按线上最常见的报错类型、意外字符串与反查误判整理了 `HTTPStatus` 排查对照表，每条都对应本篇脚本或补充探针实测到的行为。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 方括号取成员抛 `KeyError` | 把整数状态码传进了按名字查键的 `HTTPStatus[...]` | 按数值查找改用圆括号 `HTTPStatus(404)` 或先确认类型 |
| 圆括号构造抛 `ValueError` | 给 `HTTPStatus(...)` 传了字符串 `'404'` 或名字 `'NOT_FOUND'` | 数字字符串先 `int()` 再传圆括号；名字字符串改用方括号 |
| `in` 判断成员名得到 `False` | 把 `'NOT_FOUND'` 传给 `in HTTPStatus`，后者只认成员或数值 | 判断名字是否存在改用 `in HTTPStatus.__members__` 映射 |
| `str()` 格式化后看不到成员名 | 用 `str()` 或 f-string 打印成员却期望看到常量名，实际委托了 `int` | 打印成员名显式用 `.name` 或 `repr()`，打印数值用 `.value` |
| 算术结果访问 `.phrase` 报错 | `IntEnum` 加减运算后返回普通 `int` 而非枚举成员 | 用 `HTTPStatus(结果值)` 重新包装并捕获 `ValueError` |
| `__members__` 键数大于成员数 | 映射表 `__members__` 包含别名键而迭代只遍历规范成员 | 统计规范成员用 `len(HTTPStatus)`，查别名键用 `__members__` |
| `setattr` 修改成员属性抛 `AttributeError` | 枚举成员设计为不可变单例，不允许重写 `value` | 不要改成员属性，用新变量保存数值并在需要时重新构造 |

## in 语义、别名映射与跨版本判合法

进阶脚本专攻 `HTTPStatus` 最容易写错的判定层：`in` 运算符在 Python 3.12 之后放开数值测试却依然不按名字匹配的真相、`__members__` 只读映射里多出的 4 个别名键与规范成员的关系、以及跨 Python 版本兼容的合法性检查辅助函数。

脚本还顺带验证了全部 62 个规范成员的不变量（`value` 为 `int`、按值与按名反查都回到同一单例、短语非空、名字全大写形式且数值落在 `100` 到 `599` 区间），以及哈希与字典键去重、成员不可变等底层性质。全程无网络请求、不创建套接字，只操作内存中的枚举类与纯数据。

```python
import sys
from http import HTTPStatus


def safe(fn):
    try:
        return fn() is True
    except Exception:
        return False


def err_type(fn):
    try:
        fn()
        return 'NO_ERR'
    except Exception as e:
        return type(e).__name__


def is_valid_status(code):
    try:
        HTTPStatus(code)
        return True
    except (ValueError, TypeError):
        return False


def check_in_value_and_member():
    return (404 in HTTPStatus) is True and (200 in HTTPStatus) is True and (HTTPStatus.OK in HTTPStatus) is True


def check_in_unknown_and_strings_false():
    return ((999 in HTTPStatus) is False and ('abc' in HTTPStatus) is False
            and ('NOT_FOUND' in HTTPStatus) is False)


def check_members_map_for_names():
    import types
    m = HTTPStatus.__members__
    alias_expect = {
        'REQUEST_URI_TOO_LONG': (414, 'URI_TOO_LONG'),
        'REQUEST_ENTITY_TOO_LARGE': (413, 'CONTENT_TOO_LARGE'),
        'REQUESTED_RANGE_NOT_SATISFIABLE': (416, 'RANGE_NOT_SATISFIABLE'),
        'UNPROCESSABLE_ENTITY': (422, 'UNPROCESSABLE_CONTENT'),
    }
    if not (isinstance(m, types.MappingProxyType) and len(m) == 66 and len(HTTPStatus) == 62):
        return False
    for k, (val, canon) in alias_expect.items():
        if not (k in m and m[k].value == val and m[k].name == canon):
            return False
        if not (m[k] is getattr(HTTPStatus, canon) and HTTPStatus[k] is m[k]):
            return False
    canon_names = {s.name for s in HTTPStatus}
    return (len(canon_names) == 62 and not (set(alias_expect) & canon_names)
            and ('NOT_FOUND' in m) is True and ('NO_SUCH_NAME' in m) is False
            and m['NOT_FOUND'] is HTTPStatus.NOT_FOUND)


def check_in_string_no_exception():
    vals = []
    try:
        vals.append('NOT_FOUND' in HTTPStatus)
        vals.append('OK' in HTTPStatus)
        vals.append('abc' in HTTPStatus)
    except Exception:
        return False
    return vals == [False, False, False]


def check_cross_version_helper():
    return (is_valid_status(404) is True and is_valid_status(200) is True
            and is_valid_status(999) is False and is_valid_status('404') is False
            and is_valid_status('abc') is False and is_valid_status(None) is False)


def check_all_62_invariants():
    for s in HTTPStatus:
        if type(s.value) is not int or s != s.value or HTTPStatus(s.value) is not s:
            return False
        if HTTPStatus[s.name] is not s or not isinstance(s.phrase, str) or not s.phrase:
            return False
        if s.name != s.name.upper() or not (100 <= s.value < 600):
            return False
    return True


def check_explicit_name_and_repr_forms():
    nf = HTTPStatus.NOT_FOUND
    return (repr(nf) == '<HTTPStatus.NOT_FOUND: 404>' and f'{nf!r}' == '<HTTPStatus.NOT_FOUND: 404>'
            and f'HTTPStatus.{nf.name}' == 'HTTPStatus.NOT_FOUND' and f'{nf.name}' == 'NOT_FOUND'
            and str(nf) == '404' and str(nf) != f'{nf!r}')


def check_dict_key_and_set_dedup():
    d = {HTTPStatus.OK: 'ok', HTTPStatus.NOT_FOUND: 'nf'}
    s = {HTTPStatus.OK, 200}
    return (d[200] == 'ok' and d[HTTPStatus.OK] == 'ok' and d[404] == 'nf'
            and hash(HTTPStatus.OK) == hash(200) and len(s) == 1 and 200 in s)


def check_probe_phrases_exact():
    return (HTTPStatus(301).phrase == 'Moved Permanently'
            and HTTPStatus(500).phrase == 'Internal Server Error'
            and HTTPStatus(503).phrase == 'Service Unavailable'
            and HTTPStatus(401).phrase == 'Unauthorized'
            and HTTPStatus(403).phrase == 'Forbidden'
            and HTTPStatus(200).phrase == 'OK')


def check_immutable_and_int_lacks_phrase():
    attr_err = err_type(lambda: setattr(HTTPStatus.OK, 'value', 201))
    return (attr_err == 'AttributeError' and hasattr(HTTPStatus.OK, 'phrase')
            and not hasattr(200, 'phrase') and HTTPStatus(200) == 200
            and type(HTTPStatus(200)) is HTTPStatus and type(200) is int)


def main():
    results = [
        ('in_operator_value_and_member_true', safe(check_in_value_and_member)),
        ('in_unknown_int_and_str_false', safe(check_in_unknown_and_strings_false)),
        ('members_map_66_with_four_aliases', safe(check_members_map_for_names)),
        ('in_operator_strings_no_exception', safe(check_in_string_no_exception)),
        ('cross_version_valid_status_helper', safe(check_cross_version_helper)),
        ('all_62_members_invariants_hold', safe(check_all_62_invariants)),
        ('explicit_name_and_repr_forms_exact', safe(check_explicit_name_and_repr_forms)),
        ('dict_key_hash_and_set_dedup_int', safe(check_dict_key_and_set_dedup)),
        ('probe_phrase_strings_exact_match', safe(check_probe_phrases_exact)),
        ('member_immutable_int_lacks_phrase', safe(check_immutable_and_int_lacks_phrase)),
    ]
    keys = [k for k, _ in results]
    bad = [k for k, v in results if v is not True]
    if len(results) != 10 or len(set(keys)) != 10 or bad:
        sys.stderr.write('failed adv checks: ' + ','.join(bad) + '\n')
        sys.exit(1)
    sys.stdout.write(''.join(f'{k}=true\n' for k in keys))


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
in_operator_value_and_member_true=true
in_unknown_int_and_str_false=true
members_map_66_with_four_aliases=true
in_operator_strings_no_exception=true
cross_version_valid_status_helper=true
all_62_members_invariants_hold=true
explicit_name_and_repr_forms_exact=true
dict_key_hash_and_set_dedup_int=true
probe_phrase_strings_exact_match=true
member_immutable_int_lacks_phrase=true
```

前三行把 `in` 运算符与名字映射的分工钉死。`in_operator_value_and_member_true=true` 验证 `404 in HTTPStatus`、`200 in HTTPStatus` 和 `HTTPStatus.OK in HTTPStatus` 三者都返回布尔 `True`——Python 3.12 起 `EnumType.__contains__` 扩展了行为，允许直接拿整数值测是否属于该枚举的值集合，不需要先自己转成枚举。`in_unknown_int_and_str_false=true` 与 `in_operator_strings_no_exception=true` 则说明字符串在这条路上完全不特殊：未定义整数 `999` 返回 `False`，普通字符串 `'abc'` 返回 `False`，最关键的是真实存在的成员名字符串 `'NOT_FOUND'` 甚至 `'OK'` 传进 `in HTTPStatus` 也全部正常返回 `False` 而**不抛** `TypeError`。脚本专门用 `try/except` 包住三次字符串 `in` 运算并把结果收成列表 `[False, False, False]` 精确比对，证明没有任何隐式异常被吞掉。这与很多人的直觉相反：方括号查不到名字会抛 `KeyError`，但 `in` 对名字字符串只给 `False` 而不会提醒你「类型传错了」。

`members_map_66_with_four_aliases=true` 是本篇额外挖出的硬核细节。它断言 `HTTPStatus.__members__` 是 `types.MappingProxyType` 只读映射实例，`len(HTTPStatus.__members__)` 精确为 `66`，而 `len(HTTPStatus)` 为 `62`，两者相差的 `4` 正是标准库里保留的旧命名别名键：`'REQUEST_URI_TOO_LONG'` 对应值 `414` 且其成员 `.name` 为 `'URI_TOO_LONG'`、`'REQUEST_ENTITY_TOO_LARGE'` 对应 `413` 且 `.name` 为 `'CONTENT_TOO_LARGE'`、`'REQUESTED_RANGE_NOT_SATISFIABLE'` 对应 `416` 且 `.name` 为 `'RANGE_NOT_SATISFIABLE'`、`'UNPROCESSABLE_ENTITY'` 对应 `422` 且 `.name` 为 `'UNPROCESSABLE_CONTENT'`。这四个旧名字都不出现在规范迭代成员的名字集合里，但每个键通过 `HTTPStatus[k]`、`__members__[k]` 或 `getattr` 取到的对象都与现代规范常量名（如 `URI_TOO_LONG`、`UNPROCESSABLE_CONTENT`）指向**同一个枚举单例**（`is` 为真，且成员的 `.name` 是规范新名而非旧别名）。所以脚本同时断言了这四个名字与规范名字集合无交集、规范名字集合大小恰为 `62`。这也解释了为什么 `len(__members__)` 比 `len(HTTPStatus)` 大时不必惊慌：前者是含别名的完整名字表，后者是可迭代规范成员数。而查名字时写 `'NOT_FOUND' in HTTPStatus.__members__` 为 `True`、`'NO_SUCH_NAME' in HTTPStatus.__members__` 为 `False`，才是真正符合语义的按名存在性判断。

第五、六、七行给出工程可直接搬走的验证工具与不变量。`cross_version_valid_status_helper=true` 测试了 `is_valid_status` 辅助函数：内部只做 `HTTPStatus(code)` 并捕获 `(ValueError, TypeError)`，在 `404`、`200` 上返回 `True`，在 `999`、数字字符串 `'404'`、非数字串 `'abc'` 和 `None` 上全部返回 `False`。因为封装的是构造器行为而不是 `in` 运算符行为，它在 `__contains__` 语义调整之前的老版本上也不会对整数抛意外 `TypeError`。`all_62_members_invariants_hold=true` 遍历全部 `62` 个规范成员逐一断言 `type(s.value) is int`、`s == s.value`、`HTTPStatus(s.value) is s`、`HTTPStatus[s.name] is s`、`s.phrase` 为非空字符串、`s.name == s.name.upper()` 且 `100 <= s.value < 600`，全量通过说明这张表内部一致性极好。`explicit_name_and_repr_forms_exact=true` 则用 `NOT_FOUND` 再次对照 `repr` 为 `'<HTTPStatus.NOT_FOUND: 404>'`、`f'{nf!r}'` 同样带尖括号、`f'HTTPStatus.{nf.name}'` 拼出 `'HTTPStatus.NOT_FOUND'`，而 `str(nf)` 只有 `'404'`——打印日志时按需要选对表达式就不会再混淆。

最后三行验证哈希、字典与不可变特性。`dict_key_hash_and_set_dedup_int=true` 用 `{HTTPStatus.OK: 'ok'}` 建字典后直接用整数 `d[200]` 取值成功，断言 `hash(HTTPStatus.OK) == hash(200)` 且集合 `{HTTPStatus.OK, 200}` 的长度为 `1`（`200 in s` 也为真）——这正是 `IntEnum` 哈希与相等性都和 `int` 对齐的直接红利，枚举键与普通整数键可以混用而不产生两份键。`probe_phrase_strings_exact_match=true` 把 `301`、`500`、`503`、`401`、`403`、`200` 六个状态码的 `.phrase` 分别与 `'Moved Permanently'`、`'Internal Server Error'`、`'Service Unavailable'`、`'Unauthorized'`、`'Forbidden'`、`'OK'` 做精确相等断言，防止凭记忆写出大小写或空格偏差。`member_immutable_int_lacks_phrase=true` 最后用 `setattr(HTTPStatus.OK, 'value', 201)` 确认抛出的异常类型精确为 `'AttributeError'`，并对比 `HTTPStatus.OK` 有 `.phrase` 而普通整数 `200` 没有、`type(HTTPStatus(200)) is HTTPStatus` 而 `type(200) is int`。这一组性质合起来回答了什么时候用 `is`、什么时候用 `==`、什么时候能直接当字典键：枚举成员身份唯一所以 `is` 与 `==` 都可靠；与普通整数混比或混作键时 `==` 和字典查找同样等价，只有需要枚举专属属性时才必须确保手上拿的是成员实例。

## 注意事项与适用边界

- Python 3.11 起 `IntEnum` 的 `str` 与格式化输出整数本身；若代码仍需兼容 3.10 并期待常量名，请显式改用 `.name` 或 `f"{s!r}"`。
- `in HTTPStatus` 在 Python 3.12 前对非成员的整数值可能抛 `TypeError`；跨版本判合法数值优先用捕获 `(ValueError, TypeError)` 的构造器封装。
- `__members__` 同时包含别名键（本机实测共 66 键）而 `len(HTTPStatus)` 只计规范成员（62 个）；做成员总数统计时不要直接对 `__members__` 取长度。
- 别名常量的 `.name` 返回现代规范名而不是旧别名本身；写配置映射或序列化成员名时用规范常量名做键最稳定。

