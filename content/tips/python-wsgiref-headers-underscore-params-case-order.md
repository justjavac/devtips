---
title: wsgiref.Headers 参数下划线替换与大小写顺序实测陷阱
slug: python-wsgiref-headers-underscore-params-case-order
summary: wsgiref.Headers 下划线参数变连字符，赋值删旧键并挪末尾，-O 会跳过类型断言。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-28'
publishedAt: '2026-12-28'
tags:
- python
- wsgiref
- http-headers
- pep3333
---

在 Python 标准库里用 wsgiref.headers.Headers 组装 WSGI 响应头时，直接套用内置 dict 的读写、遍历和等值比较直觉会在重复头、参数拼接与生产优化模式下接连踩坑，本文把这套容器的真实行为逐项拆开验证。

Headers 并不是 dict 的轻量别名，它的内部只是一个名为 _headers 的列表，保存若干 (name, value) 二元组，并且外部传进来的列表会被直接引用共享。这意味着你在 Headers 实例上的赋值和删除操作会同步改写调用方手里的原列表，而 items 方法每次返回的又是列表切片浅拷贝。同时它把 PEP 3333 的头部语义放在了 dict 习惯之上：取值和删除大小写不敏感，赋值先删后插导致键名大小写被替换且位置移到末尾，重复头通过 add_header 并存而不是互相覆盖，缺头用下标读取返回 None 而不是抛 KeyError。理解这些差异，才能把框架自带的响应头包装器和业务自己的字典缓存区分开。

最容易被文档浏览者忽略的是它借用了 Python 的 assert 风格校验机制，而且用的是精确类型判断 type(value) is str，连 str 的子类都会被拒绝。更关键的是构造器的类型检查整段被 __debug__ 常量包住：我们用独立子进程实测，默认解释器会抛出 AssertionError 拒绝整型头值，一旦改用 python -O 或设置 PYTHONOPTIMIZE 为 1，同样的非字符串数据会畅通无阻地存进内部列表，键值甚至原样保持 int 类型。此外这一层并不拦截空格头名和值里的回车换行字符，把用户输入直接拼进跳转响应头时绝不能指望它替你防响应拆分攻击。

本篇只围绕纯内存的 wsgiref.headers.Headers 对象展开，不启动本地 HTTP 服务，也不引入其他语言的 Headers 类。你会看到两组各十项的可重复布尔断言：基础组覆盖构造校验、外部列表共享、位置移动、重复头计数、缺省读取、静默删除与序列协议退化；进阶组覆盖 add_header 的签名与参数格式化源码、None 和空串参数的裸键折叠、下划线与转义规则、非字符串在不同入口抛出的两类异常，以及三种解释器运行模式下的子进程实测。读完可以直接把这些断言搬进自己项目的单元测试里。

## 操作与核心参数

下面的核心脚本在一个纯内存 Headers 实例上演示最关键的几条主线：先把外部列表交给构造器，再用小写键名覆盖 Content-Type，观察外部原列表如何被原地改成保留新大小写并移到末尾的结果；随后连续调用三次 add_header 生成带参数的 Content-Disposition 与两条同名 X-Multi 头，打印实际键值对文本。

运行结果里可以直接对照四个数字与布尔现象：len 统计包含重复名称在内的二元组总数为 5，而 set 去重后的键名只有 4 个；缺头用方括号读取得到 None，get_all 对缺头返回空列表；直接对实例调用 list 触发 AttributeError，只有改用 items 才能正常迭代；最后 del 一次小写混合的大写键名就能把全部匹配项删净。

```python
import sys
from wsgiref.headers import Headers

sys.stdout.reconfigure(newline='\n')
caller = [('Content-Type', 'text/plain'), ('X-Order', 'first')]
h = Headers(caller)
h['content-type'] = 'text/html'
print('caller_list_now=' + repr(caller))
print('lookup_upper=' + str(h['CONTENT-TYPE']))

h.add_header('Content-Disposition', 'form-data', name='field1')
h.add_header('X-Multi', 'one', my_param='keep_val', custom_='end')
h.add_header('X-Multi', 'two')
print('cd_value=' + h['Content-Disposition'])
print('x_multi_formatted=' + h.get_all('X-Multi')[0])
print('x_multi_all=' + repr(h.get_all('x-multi')))
print('len_counts_pairs=' + str(len(h)) + ' unique_names=' + str(len(set(h.keys()))))
print('missing_bracket_is_none=' + str(h['No-Such'] is None))
print('missing_get_all_is_list=' + str(h.get_all('No-Such') == []))

try:
    list(h)
    print('iter_fallback=unexpected_ok')
except AttributeError as exc:
    print('iter_fallback_error=' + type(exc).__name__)

del h['X-MULTI']
print('after_del_len=' + str(len(h)))
```

| 参数 / 方法 | 签名与默认行为 | 本机实测边界与坑点 |
|---|---|---|
| Headers(hlist) 构造器入口 | hlist 默认为 None；要求精确 list 类型并原地引用，默认做元素解包与字符串类型断言 | 传元组、字符串甚至 list 子类都抛 TypeError；python -O 下整段类型校验循环被 __debug__ 跳过 |
| 下标赋值 __setitem__ 方法协议 | 等价于先 del 同名全部匹配项再 append 新二元组，返回 None | 键名大小写替换为新写法且位置移到末尾；非字符串 name 先撞 .lower 抛 AttributeError |
| add_header(_name, _value, **_params) | 直接向内部列表追加一条头记录，不删除已有同名项，参数拼在值后面 | 形参故意叫 _name 与 _value 让出 name 参数；下划线换连字符，参数值内反斜杠和双引号会被转义 |
| 读取 get / 下标 / get_all | get 与下标返回首个匹配值，get 可传 default，get_all 返回全部匹配值组成的列表 | 全部大小写不敏感；缺头时下标返回 None 不抛 KeyError，get_all 返回空列表方便直接 for 遍历 |
| 删除 __delitem__ 容器方法协议 | 按小写化后的键名过滤内部列表，一次清除所有匹配项 | 不存在的键名静默忽略不抛 KeyError；非字符串键名在 .lower 处抛 AttributeError |
| setdefault(name, value) | 先 get 查首个值，存在则直接返回旧值，不存在才追加新二元组并返回 value | 已存在时新 value 根本不做类型检查，传整数也不报错；不存在时非字符串 value 抛 AssertionError |
| items / keys / values 与 len | 三者都返回普通 list，len 统计内部二元组条数，items 返回切片副本 | 重复头名在 keys 里重复出现，len 不等于去重头名数；实例自身没有 __iter__ 不能直接 list(h) |

## 封装带参数响应头与共享列表的网关中间件

设想你在纯 Python 里写一个轻量 WSGI 中间件，把下游给出的响应头列表包装成 Headers，统一补上 Content-Disposition 下载参数和追踪头，再把同一份列表交给 WSGI 服务器。常见失误是默认它会像 dict 那样拷贝入参，或认为覆盖赋值只改值、不动键名和位置。

实测构造时传调用方的列表会让两侧共享存储：实例上的赋值和删除会原地反映到外部列表，适合复用同一列表的场景；若中间件想先试算再决定是否提交，构造时就应主动传 list 拷贝隔离。给 filename 拼接参数时，值里的双引号和反斜杠会自动转义，参数名下划线换成连字符，而 custom_ 这类尾下划线会变成尾连字符，所以关键字实参名要按最终 HTTP 拼写习惯来取。

上线前再核对两点：判断头是否存在用 in 或 get_all 判空，别写 except KeyError，缺头下标只返回 None；也不要把库内类型断言当安全边界，生产带 -O 启动后非字符串值会直接混进列表。业务入口应自己写显式类型与 CR/LF 检查。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
from wsgiref.headers import Headers

sys.stdout.reconfigure(newline='\n')


class SubStr(str):
    pass


class SubList(list):
    pass


def err_of(fn):
    try:
        fn()
        return None
    except Exception as e:
        return (type(e).__name__, str(e))


def run_check(fn):
    try:
        ok = fn()
        return (ok is True, 'returned ' + repr(ok))
    except Exception as e:
        return (False, type(e).__name__ + ': ' + str(e))


def c_storage_and_attrs():
    h0 = Headers()
    hn = Headers(None)
    names = sorted(k for k in dir(h0) if not k.startswith('__'))
    expected = ['_convert_string_type', '_headers', 'add_header', 'get', 'get_all', 'items', 'keys', 'setdefault', 'values']
    return (
        list(vars(h0).keys()) == ['_headers']
        and list(vars(hn).keys()) == ['_headers']
        and hn.items() == []
        and len(hn) == 0
        and not hasattr(h0, 'list')
        and names == expected
    )


def c_init_non_exact_list():
    msg = 'Headers must be a list of name/value tuples'
    sub = SubList([('A', '1')])
    e_tuple = err_of(lambda: Headers(()))
    e_str = err_of(lambda: Headers('ab'))
    e_sub = err_of(lambda: Headers(sub))
    return (
        isinstance(sub, list)
        and e_tuple == ('TypeError', msg)
        and e_str == ('TypeError', msg)
        and e_sub == ('TypeError', msg)
    )


def c_init_tuple_unpack():
    return (
        err_of(lambda: Headers([('A',)])) == ('ValueError', 'not enough values to unpack (expected 2, got 1)')
        and err_of(lambda: Headers([('A', 'b', 'c')])) == ('ValueError', 'too many values to unpack (expected 2)')
    )


def c_init_non_str_items():
    msg1 = 'Header names/values must be of type str (got 1)'
    msg_sub = "Header names/values must be of type str (got 'v')"
    return (
        err_of(lambda: Headers([('A', 1)])) == ('AssertionError', msg1)
        and err_of(lambda: Headers([(1, 'b')])) == ('AssertionError', msg1)
        and err_of(lambda: Headers([('A', SubStr('v'))])) == ('AssertionError', msg_sub)
    )


def c_shared_list_vs_items_copy():
    lst = []
    h = Headers(lst)
    h['Content-Type'] = 'text/plain'
    s1 = lst == [('Content-Type', 'text/plain')]
    s2 = h.items() == lst and h.items() is not lst
    snap = h.items()
    snap.append(('X-Snap', 'ignored'))
    s3 = len(h) == 1 and 'X-Snap' not in h
    lst.append(('X-Ext', '2'))
    s4 = h['X-Ext'] == '2' and len(h) == 2
    h_copy = Headers(list(lst))
    lst.append(('X-Later', '3'))
    s5 = 'X-Later' not in h_copy and 'X-Later' in h
    return s1 and s2 and s3 and s4 and s5


def c_setitem_recases_moves_end():
    lst = []
    h = Headers(lst)
    h['Content-Type'] = 'text/plain'
    h['content-type'] = 'text/html'
    s1 = lst == [('content-type', 'text/html')]
    s2 = h['Content-Type'] == 'text/html' and h['CONTENT-TYPE'] == 'text/html'
    hp = Headers([('A', '1'), ('B', '2'), ('C', '3')])
    r1 = hp.__setitem__('B', '9')
    s3 = r1 is None and hp.items() == [('A', '1'), ('C', '3'), ('B', '9')]
    r2 = hp.__delitem__('A')
    r3 = hp.__setitem__('A', '7')
    s4 = r2 is None and r3 is None and hp.items() == [('C', '3'), ('B', '9'), ('A', '7')]
    return s1 and s2 and s3 and s4


def c_duplicates_len_keys_values():
    h = Headers([('content-type', 'text/html')])
    h.add_header('X-Multi', 'one')
    h.add_header('X-Multi', 'two')
    h.add_header('Content-Disposition', 'attachment', filename='a.txt', charset='utf-8')
    expected_items = [
        ('content-type', 'text/html'),
        ('X-Multi', 'one'),
        ('X-Multi', 'two'),
        ('Content-Disposition', 'attachment; filename="a.txt"; charset="utf-8"'),
    ]
    expected_vals = ['text/html', 'one', 'two', 'attachment; filename="a.txt"; charset="utf-8"']
    return (
        h.items() == expected_items
        and len(h) == 4
        and type(h.keys()) is list
        and type(h.values()) is list
        and len(h.keys()) == 4
        and h.keys().count('X-Multi') == 2
        and len(set(h.keys())) == 3
        and h.values() == expected_vals
        and not (Headers([('A', '1')]) == Headers([('A', '1')]))
    )


def c_missing_and_multivalue_reads():
    h = Headers([('X-Multi', 'one'), ('X-Multi', 'two')])
    s1 = h['X-Multi'] == 'one' and h.get_all('X-Multi') == ['one', 'two'] and h.get('X-Multi') == 'one'
    caught_keyerror = False
    missing_val = 'sentinel'
    try:
        missing_val = h['No-Such']
    except KeyError:
        caught_keyerror = True
    s2 = (not caught_keyerror) and missing_val is None
    s3 = h.get('No-Such') is None and h.get('No-Such', 'DEF') == 'DEF' and h.get_all('No-Such') == []
    s4 = ('x-multi' in h) is True and ('absent-h' in h) is False
    return s1 and s2 and s3 and s4


def c_del_all_and_missing_silent():
    hd = Headers([('A', '1'), ('A', '2'), ('B', '3')])
    r1 = hd.__delitem__('a')
    s1 = r1 is None and hd.items() == [('B', '3')] and len(hd) == 1
    r2 = hd.__delitem__('NOPE')
    s2 = r2 is None and hd.items() == [('B', '3')] and len(hd) == 1
    return s1 and s2


def c_setdefault_and_iter_protocol():
    hs = Headers([('A', '1')])
    r1 = hs.setdefault('a', 'new')
    r2 = hs.setdefault('B', '2')
    s1 = r1 == '1' and r2 == '2' and hs.items() == [('A', '1'), ('B', '2')]
    s2 = not hasattr(hs, '__iter__')
    e_list = err_of(lambda: list(Headers([('A', '1')])))
    s3 = e_list == ('AttributeError', "'int' object has no attribute 'lower'")
    s4 = [k for k, v in Headers([('A', '1'), ('B', '2')]).items()] == ['A', 'B']
    return s1 and s2 and s3 and s4


checks = [
    ('empty_and_none_init_storage', c_storage_and_attrs),
    ('init_rejects_non_exact_list', c_init_non_exact_list),
    ('init_tuple_unpack_value_errors', c_init_tuple_unpack),
    ('init_nonstr_type_assertion', c_init_non_str_items),
    ('caller_list_shared_items_copy', c_shared_list_vs_items_copy),
    ('setitem_recases_and_moves_end', c_setitem_recases_moves_end),
    ('duplicates_len_keys_values_list', c_duplicates_len_keys_values),
    ('missing_and_multivalue_reads', c_missing_and_multivalue_reads),
    ('del_all_matches_missing_silent', c_del_all_and_missing_silent),
    ('setdefault_and_no_iter_protocol', c_setdefault_and_iter_protocol),
]

results = []
failures = []
for key, fn in checks:
    ok, detail = run_check(fn)
    results.append((key, ok))
    if not ok:
        failures.append(key + ' -> ' + detail)

if len(results) != 10 or len({k for k, _ in results}) != 10 or failures:
    sys.stderr.write('FAILED: ' + ' | '.join(failures) + '\n')
    sys.exit(1)

sys.stdout.write('\n'.join(k + '=true' for k, _ in results) + '\n')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
empty_and_none_init_storage=true
init_rejects_non_exact_list=true
init_tuple_unpack_value_errors=true
init_nonstr_type_assertion=true
caller_list_shared_items_copy=true
setitem_recases_and_moves_end=true
duplicates_len_keys_values_list=true
missing_and_multivalue_reads=true
del_all_matches_missing_silent=true
setdefault_and_no_iter_protocol=true
```

![wsgiref.Headers 参数下划线替换与大小写顺序实测陷阱 终端实测输出截图](/images/python-wsgiref-headers-underscore-params-case-order-output.png)

基础脚本的前三项检查把 Headers 的内部构造和入参类型边界钉死了。`empty_and_none_init_storage=true` 确认无参构造与传 None 都在实例字典里只留下一个私有属性 _headers，初始 items 是空列表且 len 为 0，公开非双下划线名称精确就是那 7 个公开方法加 2 个内部名共 9 个，并且实例上根本没有所谓的公开 list 属性——一些框架中间件习惯把内部列表挂成 .list，移植代码到 stdlib 时调 h.list 会直接撞 AttributeError，拿副本应当用 items。`init_rejects_non_exact_list=true` 进一步说明构造器源码写的是 type(headers) is not list 的精确类型判断：传空元组或字符串 ab 抛 TypeError，连继承自 list 的子类实例也一样被拒，尽管 isinstance 检查会通过，三条路径的报错文本都固定是要求 name/value 元组列表那句。`init_tuple_unpack_value_errors=true` 则揭示了元素校验的顺序：构造器只对 hlist 做精确 list 检查后就进入 for 循环逐项解包，所以单元素元组和多元素元组抛出的 ValueError 不是 Headers 自己定制的文案，而是 Python 原生序列解包报错，分别是 expected 2 got 1 与 too many values。理解这一点后，当你看到解包报错时就能立刻定位是列表里哪一项的二元组结构写错了，而不是去翻 Headers 的参数校验表。对业务封装来说，这意味着传构造器的列表必须提前保证每一项都是恰好两个元素的序列。

第 4 和第 5 项展示了它反直觉的类型检查与存储共享模型。`init_nonstr_type_assertion=true` 同时验证了三种非字符串输入：值是整数 1、键是整数 1，抛出的都是 AssertionError 而不是 TypeError，报错尾部用 repr 打印出触发值；更出乎意料的是传入 str 的子类实例同样失败，因为 _convert_string_type 里写的是 type(value) is str 精确类型相等，子类化字符串在这里不被承认，报错括号里 repr 出来的是带单引号的字符串字面量。`caller_list_shared_items_copy=true` 把外部列表与内部存储的关系做了三层对照：构造时 lst 为空列表，执行一次下标赋值后调用者原 lst 直接变成带 Content-Type 的那条二元组，证明 self._headers 与外部列表是同一个对象引用；但 items() 返回的又是 self._headers 的切片副本，往快照里追加一个 X-Snap 头不会改变实例本身，长度仍为 1；反过来直接往调用者的原 lst 里 append 一个外部键，实例立刻能通过 get 读到它且长度变为 2。如果希望构造后两边互不影响，正确写法是显式传 list(lst) 拷贝。这种共享设计在 PEP 3333 语境下有其合理性，因为应用本来就常维护一个列表交给 start_response，但一旦把 Headers 当成独立值对象随意传递，未预期的跨层修改就很难排查。

第 6 到第 8 项解释了日常读写中最容易和 dict 混淆的三组规则。`setitem_recases_and_moves_end=true` 验证了 __setitem__ 的一行核心源码就是先 del self[name] 再 self._headers.append，所以把已有的 Content-Type 用小写 content-type 重新赋值后，列表里留下的键名是小写新写法而不是保留原大小写；随后在一个 A、B、C 三个键的实例上把 B 改成 9，结果顺序变成 A、C、B，B 被挪到了末尾而不是原位更新，再删除 A 并重插 A 后顺序变成 C、B、A。对做 HTTP 签名规范化或快照 diff 的代码来说，更新一个头会改变列表顺序这一点必须提前知道。`duplicates_len_keys_values_list=true` 则演示 add_header 与赋值完全不同的追加语义：连续两次 add_header 同名 X-Multi 会产生两条独立记录，加上原有的 content-type 和 Content-Disposition 后列表精确等于预期的四个二元组，len 返回包含重复名的条数 4，keys 和 values 的 type 都是普通 list 而不是 dict_keys 视图，keys 里 X-Multi 出现 2 次，只有转成 set 后才得到 3 个唯一键名。最后 `missing_and_multivalue_reads=true` 把缺省行为一次说清：同名多条时方括号下标和 get 都只返回首个值 one，get_all 按原顺序返回 one 和 two 组成的列表；面对不存在的 No-Such 头，下标读取返回 None 且测试用的 try/except KeyError 标志确认异常一次都没抛，get 返回默认值 DEF，get_all 返回空列表，而成员测试 in 对大小写混写的 x-multi 返回 True。写业务判存代码时请直接用 in 或 get_all 列表长度，别等 KeyError。

最后两项覆盖删除、默认值填充和遍历协议这三个容器契约角落。`del_all_matches_missing_silent=true` 在一个含两条 A 和一条 B 的实例上用 del 删除小写 a，底层 __delitem__ 源码通过列表推导过滤并做切片原地赋值 self._headers[:] = ...，因此两个大写 A 被一次性删光，外部共享列表对象本身也不会因为重新绑定而失联，结果只剩 B 且长度为 1；紧接着删除不存在的 NOPE 也返回 None 并保留原列表不变，这与 dict 删缺键抛 KeyError 截然不同。`setdefault_and_no_iter_protocol=true` 包含两个信息量很大的实测：其一是 setdefault 对已有 A 传小写 a 和新值 new 返回旧值 1 不覆盖，对不存在的 B 才追加并返回 2；其二是实例 hasattrs 检查确认没有 __iter__ 属性，于是对 Headers 直接调用 list() 时，Python 数据模型退回到旧式整数索引序列协议，自动尝试下标 0、1、2 并期待 IndexError 终止，可 __getitem__ 只是转调 self.get，而 get 第一行就对 name 调用 .lower 方法，整数 0 没有 lower 属性，于是立刻抛出 AttributeError 且消息精确是 int object has no attribute lower，迭代在第一个下标就崩掉。注意 in 成员测试之所以正常，是因为 Python 优先走专门定义的 __contains__（内部调 get 判非 None），只有迭代和 list 转换没有 __iter__ 兜底才踩序列协议陷阱。正确姿势永远是迭代 h.items 返回的快照列表，用测试里的列表推导取键名就精确得到 A 和 B。

## 常见报错与排查对照

下面这张排查表汇总了把 Headers 当 dict 用时最常见的报错类型与异常表现。由于这一层大量异常来自字符串 lower 调用、原生序列解包和显式断言，先认清异常类型再对照触发路径，比盲猜参数格式更省时间。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: Headers must be a list of name/value tuples | 构造器收到元组、字符串或 list 子类等非精确 list 对象 | 先在外层用内置 list() 或推导式构造原生 list 再传入，元素保持二元组 |
| ValueError: not enough values to unpack | 构造列表里混进了只有一个元素的元组或长度不足二的对象 | 逐项检查传入列表，确保每个元素都是长度为二的 (name, value) |
| AssertionError: Header names/values must be of type str | 键、值或 add_header 参数值不是精确 str，包含整数或 str 子类 | 入库前显式 str 转换并检查业务格式，注意子类也要转成精确 str |
| AttributeError: int object has no attribute lower | 对下标赋值、删除、get 或 in 传了整数键名，或试图直接 list 遍历实例 | 键名统一传字符串；遍历改用 items 或 keys 返回的列表快照 |
| h.list 读取抛 AttributeError | 误信了第三方框架内部列表属性的命名，stdlib 无公开 list 属性 | 改用 h.items() 获取浅拷贝快照，不要直接改私有 _headers |
| except KeyError 永远不触发导致缺头判断失效 | 把 Headers 下标读取当成 dict，缺头实际静默返回 None | 改用键名 in h 或 h.get_all(name) 非空判断，读取方显式处理 None |
| python -O 启动后非字符串头值未被拦截 | 构造器类型检查受 __debug__ 守卫，优化模式把整段断言循环剥离 | 在业务入口自己写显式 isinstance 与字符校验，不依赖库内断言 |

## add_header 参数格式化源码与优化模式安全边界

进阶脚本把视角推进到 add_header 的签名设计与字符串格式化源码，并对 _name 与 _value 关键字冲突、参数值转义、None 和空串折叠、非字符串在不同入口的异常分叉以及 -O 与 PYTHONOPTIMIZE 下的子进程行为做了十组精确断言，帮助你在业务封装与上线参数审查时直接对照。

```python
import inspect
import os
import subprocess
import sys
from wsgiref.headers import Headers

sys.stdout.reconfigure(newline='\n')
Q = chr(0x22)
BS = chr(92)


def err_of(fn):
    try:
        fn()
        return None
    except Exception as e:
        return (type(e).__name__, str(e))


def run_check(fn):
    try:
        ok = fn()
        return (ok is True, 'returned ' + repr(ok))
    except Exception as e:
        return (False, type(e).__name__ + ': ' + str(e))


def c_signature_and_kwarg_collision():
    sig = inspect.signature(Headers.add_header)
    pnames = list(sig.parameters.keys())
    e_n = err_of(lambda: Headers([]).add_header('X', 'v', _name='p'))
    e_v = err_of(lambda: Headers([]).add_header('X', 'v', _value='p'))
    return (
        str(sig) == '(self, _name, _value, **_params)'
        and pnames == ['self', '_name', '_value', '_params']
        and e_n == ('TypeError', "Headers.add_header() got multiple values for argument '_name'")
        and e_v == ('TypeError', "Headers.add_header() got multiple values for argument '_value'")
    )


def c_content_disposition_and_escapes():
    h = Headers([])
    h.add_header('Content-Disposition', 'form-data', name='field1')
    h.add_header('Content-Disposition', 'attachment', filename='x"y.txt')
    h.add_header('X-B', 'v', p='a' + BS + 'b' + Q + 'c')
    h.add_header('X-L', 'v', level='1')
    expected = [
        ('Content-Disposition', 'form-data; name=' + Q + 'field1' + Q),
        ('Content-Disposition', 'attachment; filename=' + Q + 'x' + BS + Q + 'y.txt' + Q),
        ('X-B', 'v; p=' + Q + 'a' + BS * 2 + 'b' + BS + Q + 'c' + Q),
        ('X-L', 'v; level=' + Q + '1' + Q),
    ]
    return h.items() == expected and h.get_all('content-disposition') == [expected[0][1], expected[1][1]]


def c_underscore_hyphen_and_order():
    h = Headers([])
    h.add_header('X-P', 'v', my_param='ok_val', token_name='abc')
    h.add_header('X-U', 'v', custom_='val1')
    h.add_header('X-O', 'v', z_last='1', a_first='2')
    qv = Q
    expected = [
        ('X-P', 'v; my-param=' + qv + 'ok_val' + qv + '; token-name=' + qv + 'abc' + qv),
        ('X-U', 'v; custom-=' + qv + 'val1' + qv),
        ('X-O', 'v; z-last=' + qv + '1' + qv + '; a-first=' + qv + '2' + qv),
    ]
    return h.items() == expected and h.items()[0][1].count('_') == 1


def c_none_and_empty_param_shorthand():
    h1 = Headers([])
    h1.add_header('X-N', 'v', flag=None)
    h1.add_header('X-E', 'v', empty='', flag=None)
    h2 = Headers([])
    h2.add_header('X-Nil', None, a='1')
    h2.add_header('X-Nil2', None)
    h3 = Headers([])
    h3.add_header('X-EmptyV', '', a='1')
    h4 = Headers([])
    h4.add_header('X-Zero', 'v', zero='0')
    return (
        h1.items() == [('X-N', 'v; flag'), ('X-E', 'v; empty; flag')]
        and h2.items() == [('X-Nil', 'a=' + Q + '1' + Q), ('X-Nil2', '')]
        and h3.items() == [('X-EmptyV', '; a=' + Q + '1' + Q)]
        and h4.items() == [('X-Zero', 'v; zero=' + Q + '0' + Q)]
    )


def c_add_header_non_str_type_paths():
    m1 = 'Header names/values must be of type str (got 1)'
    m5 = 'Header names/values must be of type str (got 5)'
    return (
        err_of(lambda: Headers([]).add_header('X-I', 'v', level=1)) == ('AssertionError', m1)
        and err_of(lambda: Headers([]).add_header('X', 5)) == ('AssertionError', m5)
        and err_of(lambda: Headers([]).add_header(5, 'v')) == ('AssertionError', m5)
    )


def c_non_str_name_attr_error_paths():
    h = Headers([('A', '1')])
    msg = "'int' object has no attribute 'lower'"
    expected = ('AttributeError', msg)
    results = [
        err_of(lambda: h.__setitem__(123, 'v')),
        err_of(lambda: h.__delitem__(123)),
        err_of(lambda: h.get(123)),
        err_of(lambda: h.get_all(123)),
        err_of(lambda: h.setdefault(123, 'v')),
        err_of(lambda: h.__contains__(123)),
    ]
    lazy_ok = h.setdefault('a', 123) == '1' and h.items() == [('A', '1')]
    lazy_bad = err_of(lambda: h.setdefault('B', 123)) == ('AssertionError', 'Header names/values must be of type str (got 123)')
    return all(r == expected for r in results) and lazy_ok and lazy_bad


def c_crlf_and_space_names_accepted():
    crlf = chr(13) + chr(10)
    lf = chr(10)
    h1 = Headers([])
    h1.__setitem__('Bad Name', 'v')
    h2 = Headers([])
    h2.__setitem__('X-CR', 'a' + crlf + 'Injected: 1')
    h3 = Headers([])
    h3.add_header('X-LF', 'a' + lf + 'b')
    return (
        h1.items() == [('Bad Name', 'v')]
        and h2.items() == [('X-CR', 'a' + crlf + 'Injected: 1')]
        and len(h2) == 1
        and h3.items() == [('X-LF', 'a' + lf + 'b')]
        and len(h3) == 1
    )


def c_source_guards_and_shared_ref():
    src_init = inspect.getsource(Headers.__init__)
    src_conv = inspect.getsource(Headers._convert_string_type)
    src_set = inspect.getsource(Headers.__setitem__)
    lst = [('A', '1')]
    h = Headers(lst)
    return (
        '__debug__' in src_init
        and 'type(headers) is not list' in src_init
        and 'type(value) is str' in src_conv
        and 'AssertionError' in src_conv
        and 'del self[name]' in src_set
        and h._headers is lst
    )


def child_output(args, extra_env=None):
    code = (
        'import sys\n'
        'from wsgiref.headers import Headers\n'
        'try:\n'
        '    h = Headers([(\'A\', 1)])\n'
        '    st = type(h[\'A\']).__name__\n'
        'except AssertionError:\n'
        '    st = \'AssertionError\'\n'
        'print(\'opt=\' + str(sys.flags.optimize) + \' stored=\' + st)\n'
    )
    env = None if extra_env is None else dict(os.environ, **extra_env)
    p = subprocess.run([sys.executable] + args + ['-c', code], env=env, capture_output=True, timeout=20)
    return (p.returncode, p.stderr == b'', p.stdout.decode('ascii').strip())


def c_opt_dash_o_subprocess():
    normal = child_output(['-X', 'utf8'])
    opt = child_output(['-O'])
    return (
        normal == (0, True, 'opt=0 stored=AssertionError')
        and opt == (0, True, 'opt=1 stored=int')
    )


def c_env_pythonoptimize_subprocess():
    res = child_output(['-X', 'utf8'], {'PYTHONOPTIMIZE': '1'})
    return res == (0, True, 'opt=1 stored=int')


checks = [
    ('add_header_signature_kwarg_collision', c_signature_and_kwarg_collision),
    ('add_header_cd_pairs_and_escaping', c_content_disposition_and_escapes),
    ('param_underscore_hyphen_kw_order', c_underscore_hyphen_and_order),
    ('param_none_and_empty_bare_key', c_none_and_empty_param_shorthand),
    ('add_header_nonstr_value_param_assert', c_add_header_non_str_type_paths),
    ('nonstr_name_attrerror_lazy_setdefault', c_non_str_name_attr_error_paths),
    ('crlf_and_space_header_not_blocked', c_crlf_and_space_names_accepted),
    ('source_debug_guard_and_shared_list', c_source_guards_and_shared_ref),
    ('opt_dash_o_disables_type_check', c_opt_dash_o_subprocess),
    ('env_pythonoptimize_also_disables', c_env_pythonoptimize_subprocess),
]

results = []
failures = []
for key, fn in checks:
    ok, detail = run_check(fn)
    results.append((key, ok))
    if not ok:
        failures.append(key + ' -> ' + detail)

if len(results) != 10 or len({k for k, _ in results}) != 10 or failures:
    sys.stderr.write('FAILED: ' + ' | '.join(failures) + '\n')
    sys.exit(1)

sys.stdout.write('\n'.join(k + '=true' for k, _ in results) + '\n')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
add_header_signature_kwarg_collision=true
add_header_cd_pairs_and_escaping=true
param_underscore_hyphen_kw_order=true
param_none_and_empty_bare_key=true
add_header_nonstr_value_param_assert=true
nonstr_name_attrerror_lazy_setdefault=true
crlf_and_space_header_not_blocked=true
source_debug_guard_and_shared_list=true
opt_dash_o_disables_type_check=true
env_pythonoptimize_also_disables=true
```

前三项解释 add_header 的签名由来与参数拼接细节。`add_header_signature_kwarg_collision=true` 用 inspect.signature 拿到精确签名 (self, _name, _value, **_params)，四个形参依次是 self、_name、_value 和关键字字典 _params。把形参命名成带下划线的 _name 与 _value，是为了让出 HTTP 头参数里极常见的 name 关键字——最典型的就是 Content-Disposition 的表单字段名参数；若形参占用了 name，传 name 等于字段名就会撞车报重复实参。让位之后，反过来的代价是 HTTP 参数若真叫 _name 或 _value 就无法直接当关键字传：实测传 _name 等于 p 或 _value 等于 p 都抛 TypeError，报错精确指出对应下划线形参收到多个值。`add_header_cd_pairs_and_escaping=true` 验证了让位收益与转义规则：传 name 等于 field1 顺利拼出 form-data 加分号加 name 双引号值；filename 参数值里的英文双引号被加上反斜杠转义；再往参数值里同时放入反斜杠和双引号时，反斜杠自身翻倍成两个反斜杠、双引号前补反斜杠，整体再包双引号，与 _formatparam 里先替换反斜杠再替换双引号的两次 replace 顺序一致；level 传字符串 1 也照样输出带双引号的 1。`param_underscore_hyphen_kw_order=true` 核对参数名与顺序：my_param 和 token_name 里的下划线被替换成连字符得到 my-param 与 token-name，而参数值 ok_val 里的下划线原样保留；custom_ 末尾的下划线没有像某些框架关键字惯例那样剥掉，而是朴素替换为连字符形成 custom- 参数名，所以别用尾下划线避开保留字的习惯写参数名；z_last 写在 a_first 之前时结果严格保持 z-last 在前 a-first 在后，kwargs 遵循插入顺序而不做字母排序。

第 4 和第 5 项揭示文档很少展开的空值折叠分支与参数类型断言。`param_none_and_empty_bare_key=true` 验证了 None 与空串这两种容易混淆的输入：参数值传 None 时 add_header 根本不调用 _formatparam，而是把替换下划线后的参数名直接追加进 parts 列表，因此 X-N 的值是主值 v 加分号空格加裸 token flag，没有等号也没有引号；传空字符串参数值时，_formatparam 的入口条件 value is not None and len(value) > 0 因长度为 0 不成立，直接走 else 返回参数名本身，于是 empty 等于空串和 flag 等于 None 拼出 v; empty; flag 两个裸 token 并列——想靠空串生成带引号的空参数值是行不通的。主值 _value 传 None 时它不进 parts：带参数 a 等于字符串 1 时头值直接是 a 加双引号 1，开头没有多余分号空格；连参数也没有时 parts 为空列表，分号连接结果就是空字符串。但若把主值传成空字符串而不是 None，空串会作为一个空元素进 parts，与后续参数连接后产生以分号空格开头的字符串；字符串 0 因为长度大于零则正常加引号输出。`add_header_nonstr_value_param_assert=true` 说明 add_header 路径的非字符串类型错走断言而非属性错误：level 传整数 1 在循环里被 _convert_string_type 拦截抛 AssertionError 文本为 got 1；主值位置传整数 5 或头名位置传整数 5 也都抛 AssertionError 文本为 got 5，因为 add_header 不执行删除同名头的前置步骤，而是直接把 _name 送进精确 str 类型检查。

第 6 到第 8 项把异常分叉、CRLF 放行红线与源码证据串起来。`nonstr_name_attrerror_lazy_setdefault=true` 对同一实例的六个入口传整数键 123：下标赋值、del 删除、get、get_all、setdefault 与 __contains__ 成员测试，全部得到 AttributeError 加 int object has no attribute lower。源码原因很直白：__contains__ 调 get，get、get_all 和 __delitem__ 第一行就调 name.lower()，__setitem__ 又先调 del self[name]，于是全都死在字符串 lower 调用上，轮不到 _convert_string_type 的断言，这正好与 add_header 位置参数传非字符串抛 AssertionError 形成对照。同一项还证实了 setdefault 的惰性校验：键 A 已存在时调 setdefault 传小写 a 和整数默认值 123，函数从 get 拿到旧值 1 直接返回，整数 123 从未进类型检查而不报错；换成不存在的键 B 传整数 123 才会进入 append 分支抛 AssertionError。也就是说默认值类型报不报错取决于键是否存在，不能用 setdefault 给外部字典统一兜底类型。`crlf_and_space_header_not_blocked=true` 划出安全红线：带空格的 Bad Name 头名赋值成功并原样保存；值里用码点构造的回车加换行再接伪造的 Injected 文本也原样写入且长度计为 1；add_header 传带单个换行符的值同样不拦截（断言只比较布尔结果，不把控制字符打到输出）。可见这一层不做 HTTP 字符白名单校验，业务把用户可控地址写进 Location 或文件名写进响应头前，必须自己剔除 CR/LF 并校验格式。`source_debug_guard_and_shared_list=true` 用源码子串与对象身份检查补上机制证据：__init__ 含 __debug__ 与 type(headers) is not list，_convert_string_type 含 type(value) is str 与 AssertionError，__setitem__ 含先 del self[name]，且实例私有 _headers 与外部传入列表经 is 判断就是同一对象。

最后两项在独立子进程里证明部署开关对类型检查的实质影响。`opt_dash_o_disables_type_check=true` 用 sys.executable 起两个干净子进程，子进程尝试构造键 A 值整数 1 的 Headers 并输出 optimize 标志和实际存储类型：默认带 -X utf8 的子进程返回码 0、stderr 为空，stdout 精确是 opt=0 stored=AssertionError，正常模式在构造阶段就被断言拦下；加 -O 后同样 rc 0、stderr 为空，输出变成 opt=1 stored=int，说明构造没报错且存进去的值真的仍是 int 而非自动转成字符串。`env_pythonoptimize_also_disables=true` 改测环境变量路径：子进程环境设置 PYTHONOPTIMIZE 为 1 而不传 -O，输出同样是精确的 opt=1 stored=int，与命令行优化标志完全等效。这里必须用新起子进程而不是在测试进程内改属性，因为 __debug__ 在编译期就参与字节码裁剪，运行中改模块属性无法把已编译进 __init__ 代码对象的分支加回来，只有重启带优化参数的解释器才能复现真实生产形态。工程结论很明确：如果你们的部署脚本或容器镜像习惯开 -O 或 PYTHONOPTIMIZE，就不能指望标准库 Headers 替你拦截非字符串头值；混进列表的非字符串键或值会在后续框架中间件调用 lower 或序列化时抛出更难定位的下游错误。可靠做法是在业务入口函数里自己显式检查类型并主动抛 TypeError，同时做 CR/LF 清洗，把 wsgiref 的 Headers 只当作 PEP 3333 要求的键值容器。

## 注意事项与适用边界

- 类型检查走精确类型判断：list 子类被构造器以 TypeError 拒绝，str 子类以 AssertionError 被拒；跨边界传值前先转成原生 list 和精确 str。
- 别把 Headers 内部断言当安全防线：python -O 与 PYTHONOPTIMIZE=1 会跳过类型循环，非字符串入库后会在后续 lower 或序列化时爆出更怪的异常。
- 本层不拦截空格头名、CR、LF 等非法 HTTP 字符，也不转义头值本体里的换行；从用户输入构造 Location 或文件名响应头前，业务层必须先做白名单校验与回车换行剔除以防响应拆分。
- 同名多条头用 add_header 逐条追加才能保留多行语义（如 Set-Cookie 不宜简单逗号合并），更新已存在的单个头用下标赋值会删除全部同名项并移到末尾；遍历一律走 items 列表，不要直接 for 实例本身。

