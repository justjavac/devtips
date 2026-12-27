---
title: getfullargspec 七字段对齐与 self 保留实测
slug: python-inspect-getfullargspec-fields
summary: FullArgSpec 合并斜杠前参数且保留 self，空默认值集归一为 None，不拆 __wrapped__。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-16'
publishedAt: '2026-08-16'
tags:
- python
- inspect
- reflection
- stdlib
---

inspect.getfullargspec 返回固定七字段的 FullArgSpec 具名元组，它把位置限定参数并入 args、在绑定方法上保留 self 与 cls、不自动展开 __wrapped__ 装饰链，并用 None 表示空默认值集合。

写参数反射、自动文档生成或通用调用器时，很多人凭“函数签名”三个字去调用 getfullargspec，再拿返回的 `args` 列表直接拼 kwargs 调函数，结果在位置限定参数、绑定实例方法或偏函数上连环踩坑。最典型的报错是把绑定方法 `k.m` 的首项 `self` 也当成外部参数塞进关键字字典，撞出多次给 self 传值的 TypeError；另一类报错是假设 `defaults` 永远是元组而直接调 len，遇到无默认值函数返回 None 又抛 TypeError。根源在于 FullArgSpec 是为兼容旧代码保留的扁平规格，并不是现代运行时调用视图的完整描述。

本篇在 Python 3.13.10 上围绕七个字段逐条实测：字段顺序、位置限定参数 `/` 与普通位置参数合并后的尾部默认值对齐、`varargs` 与 `varkw` 只存形参名或 None、以及关键字限定参数里“必填参数不进默认值字典”和“默认值字典本身可能是 None”两条易混规则。进阶部分用 `print` 与 `dict.get` 等内建对象真实规格对照，解释为什么 `.get(name) is None` 不能判断参数是否必填，以及 `defaults` 为 None 与装着 `(None,)` 的本质差异。

边界行为上，实测确认 getfullargspec 内部复用底层签名解析引擎但关闭了包装链追踪、保留了绑定首参：它会解析偏函数 `partial` 绑定后剩下的参数，也会分析带自定义 `__init__` 的类对象构造形参，关键字预绑定还会把参数推进 `kwonlyargs`。如果你需要的是自动沿 `__wrapped__` 解包、剥离绑定 self 的运行时签名视图，请用签名对象体系的 inspect.signature 工具（本站已有专文详述）；本篇代码、断言与表格全部只用 `getfullargspec` 自身字段，把它的真实契约逐字段钉死。

## 操作与核心参数

核心代码定义含位置限定 `/`、默认值、可变参数、必填与可选关键字参数及返回注解的 sample 函数，搭配带 `@functools.wraps` 的装饰器、实例方法与两参函数，只对四组目标调用 `getfullargspec` 并打印实测字段，直观展示 `/` 参数并入 args、装饰后外层只剩 `args` 与 `kwargs`、绑定实例方法仍带 `self`、偏函数只剩未绑定参数 y 这四个关键现象。

```python
import functools
import inspect

def deco(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        return fn(*args, **kwargs)
    return wrapper

def sample(a: int, b, /, c=3, *rest, req, opt='x', **kw) -> str:
    return str((a, b, c, rest, req, opt, kw))

@deco
def wrapped_target(x, y=2):
    return x + y

class Worker:
    def run(self, a, b=10):
        return a + b

def add_pair(x, y=20):
    return x + y

s = inspect.getfullargspec(sample)
assert len(s) == 7 and not hasattr(s, 'posonlyargs')
assert s.args == ['a', 'b', 'c'] and s.defaults == (3,)
assert s.kwonlyargs == ['req', 'opt'] and s.kwonlydefaults == {'opt': 'x'}
assert sorted(s.annotations) == ['a', 'return']

sw = inspect.getfullargspec(wrapped_target)
assert sw.args == [] and sw.varargs == 'args' and sw.defaults is None

sm = inspect.getfullargspec(Worker().run)
assert sm.args == ['self', 'a', 'b'] and sm.defaults == (10,)

sp = inspect.getfullargspec(functools.partial(add_pair, 10))
assert sp.args == ['y'] and sp.defaults == (20,)

print('field count:', len(s), 'first/last:', s._fields[0], s._fields[-1])
print('merged args:', s.args, 'defaults:', s.defaults)
print('kwonly args/defaults:', s.kwonlyargs, s.kwonlydefaults)
print('sorted annotation keys:', sorted(s.annotations))
print('wrapped outer args/varargs/defaults:', sw.args, sw.varargs, sw.defaults)
print('bound method args:', sm.args, 'defaults:', sm.defaults)
print('partial remaining args/defaults:', sp.args, sp.defaults)
```

| 实测行为与易踩边界 | 精确取值规则 | 实测行为与易踩边界 |
|---|---|---|
| FullArgSpec 七字段顺序与类型 | `args` 到 `annotations` 的具名元组，长度为 7 | 继承自 tuple，`s._fields` 顺序固定，对象上不存在 `posonlyargs` 属性（`hasattr` 为 False） |
| `args`（位置参数名合并后的列表字段） | 位置限定参数排在前面，随后接位置或关键字参数名 | `/` 前的 a、b 与普通参数 c 合并成 `['a', 'b', 'c']` 形态列表，单从该字段无法区分 `/` |
| `varargs` 与 `varkw`（可变参数名） | 存 `*` 和 `**` 后面的变量名字符串，没有时为 None | 示例里分别是字符串 `'args'` 和 `'kw'`；没有星号参数的函数两字段均为 None，不要当列表遍历 |
| `defaults`（位置默认值元组字段） | 只装位置参数尾部 N 个默认值，无默认值时为 None | 示例 `defaults` 为元组 `(3,)` 对应尾部参数 `c`；用前必须先判 `is not None` 或用 `or ()` |
| `kwonlyargs` 与 `kwonlydefaults` | 关键字限定参数全进列表，默认值字典只含有默认值的键 | 必填 `'d'` 在列表但不在字典；若所有关键字参数都必填，`kwonlydefaults` 是 None 而非空字典 |
| `annotations`（参数与返回注解字典） | 参数注解以参数名为键，返回值注解固定放在 `'return'` 键下 | 未写注解的参数不进字典；示例排序键为 `['a', 'return']`，读取时用 `.get` 防 KeyError |
| 偏函数 `partial` 与类对象输入 | 解析偏函数剩余参数；类对象分析 `__init__` 形参并保留 self | 位置参数全绑定时 `args` 为 `[]`；关键字预绑定会把该参数移入 `kwonlyargs`；无自定义 `__init__` 的类 `args` 为 `[]` |
| 绑定方法、可调用实例对象与 C 内建函数输入 | 底层函数形参原样保留首参 self 或 cls，不自动剥离 | 绑定实例方法 `k.m` 的 `args` 仍含 `'self'`；内建 `len` 解析为 `['obj']`；非可调用输入抛 `TypeError` |

## 给插件函数与绑定方法生成参数说明并组装调用参数

假设你在维护一个插件执行器：插件里既有普通函数、带位置限定 `/` 的算法接口、装饰器包装过的任务入口，也有实例方法与 `@classmethod` 构造器。执行器既要根据 `getfullargspec` 生成参数说明表，又要拿用户填写的字典用 kwargs 调用目标函数。直接拿 `args` 全量参数名组字典会在绑定方法上多传 `'self'`；直接遍历 `defaults` 会在无位置默认值函数上撞见 None；按 `.get(name) is None` 判可选关键字参数又分不清默认值恰好为 None 的参数。

按实测契约改造分四步。第一，位置默认值先用 `(s.defaults or ())` 归一化，非空时按尾部 N 个参数对应 N 个默认值切片取名。第二，关键字默认值统一写成 `(s.kwonlydefaults or {})` 兜底 None，必填判断查“键在不在字典里”而非 `.get(name) is None`。第三，先查 `getattr(fn, '__self__', None) is not None`，是绑定方法对象就剥掉 `args` 首项 self 或 cls 再组 kwargs。第四，对带 `__wrapped__` 的函数明确 `getfullargspec` 只看最外层 wrapper，确需内层形参时手动取 `fn.__wrapped__` 逐层调用；对 `partial` 对象直接消费返回的剩余参数视图。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import functools
import inspect
import math


def f(a: int, b, /, c=3, *args, d, e='def_e', **kw) -> str:
    return str((a, b, c, args, d, e, kw))


def kf(*, req, opt=9):
    return (req, opt)


def deco(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        return fn(*args, **kwargs)
    return wrapper


@deco
def orig_fn(x, y=2):
    return x + y


class K:
    def m(self, x, y=5):
        return x + y

    @classmethod
    def cm(cls, z):
        return z

    @staticmethod
    def sm(w):
        return w


class CallableObj:
    def __init__(self, z=1):
        self.z = z

    def __call__(self, a, b=4):
        return a + b


def check_fields_structure_exact():
    s = inspect.getfullargspec(f)
    return (
        isinstance(s, tuple)
        and isinstance(s, inspect.FullArgSpec)
        and type(s).__name__ == 'FullArgSpec'
        and len(s) == 7
        and s._fields == ('args', 'varargs', 'varkw', 'defaults', 'kwonlyargs', 'kwonlydefaults', 'annotations')
        and not hasattr(s, 'posonlyargs')
    )


def check_posonly_merged_defaults_tail():
    s = inspect.getfullargspec(f)
    return (
        s.args == ['a', 'b', 'c']
        and s.varargs == 'args'
        and s.varkw == 'kw'
        and s.defaults == (3,)
        and s.args[len(s.args) - len(s.defaults):] == ['c']
    )


def check_kwonly_split_annotations_keys():
    s = inspect.getfullargspec(f)
    return (
        s.kwonlyargs == ['d', 'e']
        and s.kwonlydefaults == {'e': 'def_e'}
        and 'd' not in s.kwonlydefaults
        and sorted(s.annotations.keys()) == ['a', 'return']
        and s.annotations['a'] is int
        and s.annotations['return'] is str
        and 'b' not in s.annotations
        and 'c' not in s.annotations
        and 'd' not in s.annotations
    )


def check_defaults_none_raises_on_len():
    sk = inspect.getfullargspec(kf)
    err_type = ''
    try:
        len(sk.defaults)
    except TypeError as e:
        err_type = type(e).__name__
    return (
        sk.defaults is None
        and sk.args == []
        and sk.varargs is None
        and sk.varkw is None
        and sk.kwonlyargs == ['req', 'opt']
        and sk.kwonlydefaults == {'opt': 9}
        and err_type == 'TypeError'
        and tuple(sk.defaults or ()) == ()
    )


def check_wraps_chain_not_unwrapped():
    sw = inspect.getfullargspec(orig_fn)
    so = inspect.getfullargspec(orig_fn.__wrapped__)
    return (
        hasattr(orig_fn, '__wrapped__')
        and sw.args == []
        and sw.varargs == 'args'
        and sw.varkw == 'kwargs'
        and sw.defaults is None
        and so.args == ['x', 'y']
        and so.defaults == (2,)
    )


def check_bound_method_keeps_self_cls():
    k = K()
    kw_err = ''
    try:
        k.m(**{'self': 1, 'x': 2})
    except TypeError as e:
        kw_err = str(e)
    return (
        inspect.getfullargspec(K.m).args == ['self', 'x', 'y']
        and inspect.getfullargspec(k.m).args == ['self', 'x', 'y']
        and inspect.getfullargspec(k.m).defaults == (5,)
        and inspect.getfullargspec(K.cm).args == ['cls', 'z']
        and inspect.getfullargspec(k.cm).args == ['cls', 'z']
        and inspect.getfullargspec(K.sm).args == ['w']
        and getattr(k.m, '__self__', None) is k
        and getattr(K.m, '__self__', None) is None
        and getattr(K.cm, '__self__', None) is K
        and k.m(1, 2) == 3
        and kw_err == "K.m() got multiple values for argument 'self'"
    )


def check_callable_instance_keeps_self():
    co = CallableObj()
    s = inspect.getfullargspec(co)
    return (
        s.args == ['self', 'a', 'b']
        and s.defaults == (4,)
        and s.varargs is None
        and getattr(co, '__self__', None) is None
        and co(2) == 6
    )


def check_partial_and_class_init_resolution():
    def base_fn(a, b=20, *, c=30):
        return (a, b, c)

    p = functools.partial(base_fn, 10)
    sp = inspect.getfullargspec(p)
    sc = inspect.getfullargspec(CallableObj)
    return (
        sp.args == ['b']
        and sp.defaults == (20,)
        and sp.kwonlyargs == ['c']
        and sp.kwonlydefaults == {'c': 30}
        and sc.args == ['self', 'z']
        and sc.defaults == (1,)
        and p(7) == (10, 7, 30)
        and CallableObj(3).z == 3
    )


def check_builtin_c_functions_specs():
    sl = inspect.getfullargspec(len)
    ss = inspect.getfullargspec(math.sin)
    sa = inspect.getfullargspec(list.append)
    return (
        sl.args == ['obj']
        and sl.varargs is None
        and sl.defaults is None
        and ss.args == ['x']
        and ss.varargs is None
        and ss.defaults is None
        and sa.args == ['self', 'object']
        and sa.defaults is None
    )


def check_non_callable_typeerror_exact():
    e1_type = ''
    e1_msg = ''
    try:
        inspect.getfullargspec(123)
    except TypeError as e:
        e1_type = type(e).__name__
        e1_msg = str(e)
    return e1_type == 'TypeError' and e1_msg == 'unsupported callable'


results = [
    ('fields_structure_exact', check_fields_structure_exact()),
    ('posonly_merged_defaults_tail', check_posonly_merged_defaults_tail()),
    ('kwonly_split_annotations_keys', check_kwonly_split_annotations_keys()),
    ('defaults_none_raises_on_len', check_defaults_none_raises_on_len()),
    ('wraps_chain_not_unwrapped', check_wraps_chain_not_unwrapped()),
    ('bound_method_keeps_self_cls', check_bound_method_keeps_self_cls()),
    ('callable_instance_keeps_self', check_callable_instance_keeps_self()),
    ('partial_class_init_fields', check_partial_and_class_init_resolution()),
    ('builtin_c_functions_specs', check_builtin_c_functions_specs()),
    ('non_callable_typeerror_exact', check_non_callable_typeerror_exact()),
]

assert len(results) == 10
assert len({k for k, _ in results}) == 10
assert all(v is True for _, v in results), [k for k, v in results if v is not True]
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
fields_structure_exact=true
posonly_merged_defaults_tail=true
kwonly_split_annotations_keys=true
defaults_none_raises_on_len=true
wraps_chain_not_unwrapped=true
bound_method_keeps_self_cls=true
callable_instance_keeps_self=true
partial_class_init_fields=true
builtin_c_functions_specs=true
non_callable_typeerror_exact=true
```

![getfullargspec 七字段对齐与 self 保留实测 终端实测输出截图](/images/python-inspect-getfullargspec-fields-output.png)

basic 前四行把 FullArgSpec 的结构与静态字段规则钉死。`fields_structure_exact=true` 确认返回对象是 tuple 与 `inspect.FullArgSpec` 的实例，类型名精确为 FullArgSpec，长度为 7，`_fields` 依次是 args、varargs、varkw、defaults、kwonlyargs、kwonlydefaults、annotations，且 `hasattr(s, 'posonlyargs')` 为 False——底层虽临时收集位置限定参数名列表，返回时已把它拼进 args 前面，对象上看不到这个属性。`posonly_merged_defaults_tail=true` 在含 `/`、普通位置参数、`*args`、关键字参数和 `**kw` 的函数 f 上验证：位置限定的 a、b 与普通参数 c 合并成 `s.args` 的 `['a', 'b', 'c']`，三项之间没有标记区分 `/`；`varargs` 是字符串 `'args'`，`varkw` 是字符串 `'kw'`（存变量名不是列表）；`defaults` 只有单元素元组 `(3,)`，与尾部最后 1 个参数 c 配对，尾部切片精确返回 `['c']`。`kwonly_split_annotations_keys=true` 显示 `kwonlyargs` 为 `'d'` 和 `'e'`（必填的 d 也在内），`kwonlydefaults` 只含 `'e'` 对应 `'def_e'`；`sorted(s.annotations.keys())` 为 `'a'` 与 `'return'`，a 的注解是 `int`，返回注解挂在 `'return'` 键下指向 `str`，未注解参数不进键里。源码里先把 `'return'` 放进字典再遍历参数，故字典插入顺序 `'return'` 常在前，断言用 `sorted` 更稳。`defaults_none_raises_on_len=true` 验证空默认值不是空容器：纯关键字函数 “kf(*, req, opt=9)” 没有位置默认值，`sk.defaults` 是 `None` 而非 `()`，直接调 `len` 抛 TypeError，用 `(sk.defaults or ())` 归一化后得空元组；它的 `args` 为 `[]`，`varargs` 与 `varkw` 均为 `None`，`kwonlyargs` 为 `'req'`、`'opt'`，`kwonlydefaults` 为 `'opt': 9`。

第 5 至第 7 行聚焦装饰包装与对象绑定。`wraps_chain_not_unwrapped=true` 证明 `getfullargspec` 忽略 `__wrapped__`：被 `@deco` 包装后的 `orig_fn` 明明有 `__wrapped__` 属性，直接对它调返回的却是外层 `wrapper(*args, **kwargs)` 的形参——`args` 为 `[]`、`varargs` 为 `'args'`、`varkw` 为 `'kwargs'`、`defaults` 为 `None`；手动取 `orig_fn.__wrapped__` 再调才拿到原函数的 `['x', 'y']` 与 `(2,)`，所以它能检查包装器自身吃什么参数，但不能自动代表被装饰原函数。`bound_method_keeps_self_cls=true` 与 `callable_instance_keeps_self=true` 是绑定场景的核心证据：未绑定 `K.m` 与绑定 `k.m` 的 `args` 都是 `['self', 'x', 'y']`（首项 self 没剥掉，`defaults` 为 `(5,)`），类方法 `K.cm` 与 `k.cm` 的 `args` 都是 `['cls', 'z']`，静态方法 `K.sm` 为 `['w']`。`__self__` 探测显示 `k.m` 的 `__self__` 是实例 k，`K.m` 的是 `None`，`K.cm` 的 `__self__` 是类 K。真实调用对照里 `k.m(1, 2)` 返回 3，按 `args` 全量组字典带上 `'self'` 键时精确抛出消息为 “K.m() got multiple values for argument 'self'” 的 TypeError，直接坐实多传 self 的后果。可调用实例 `CallableObj()` 分析 `__call__` 得到 `args` 为 `['self', 'a', 'b']`、`defaults` 为 `(4,)`，但它的 `__self__` 为 `None`，因为可调用实例不是 method 类型的绑定方法对象。

最后三行覆盖偏函数、类对象、内建 C 函数与非法输入。`partial_class_init_fields=true` 实测对 `base_fn`（a、b 默认 20、关键字 c 默认 30）预绑定首参 10 后，剩余 `args` 为 `['b']`、`defaults` 为 `(20,)`，`kwonlyargs` 保留 `'c'` 且 `kwonlydefaults` 里 `'c'` 为 30；对带自定义 “__init__(self, z=1)” 的类对象 `CallableObj` 调 `getfullargspec` 得到 `sc.args` 为 `['self', 'z']`（含 self）、`sc.defaults` 为 `(1,)`，而真实构造 `CallableObj(3)` 不需传 self。`builtin_c_functions_specs=true` 验证内建 C 函数经文本签名解析：`len` 的 `args` 为 `['obj']`（`varargs` 与 `defaults` 均 None），`math.sin` 为 `['x']`，未绑定 `list.append` 为 `['self', 'object']` 且 `defaults` 为 None。`non_callable_typeerror_exact=true` 确认给 `123` 抛 `TypeError` 且 `str(e)` 逐字等于 `unsupported callable`，下一篇进阶解读会说明这条消息在可调用偏函数绑定出错时也会出现。

## 常见报错与排查对照

下表汇总本机实测复现的七类高频报错现象、触发原因与修复写法，全部修复手段只依赖 `getfullargspec` 自身的返回字段，不需要额外引入其他反射接口。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError 提示 NoneType 对象没有 len 方法 | 函数无位置默认值时 `defaults` 为 `None` 而非空元组，代码直接对它调 len 或遍历 | 先用 `(s.defaults or ())` 归一化成元组，再按尾部对齐规则切出对应参数名 |
| 对 `kwonlydefaults` 做 in 判断抛 TypeError | 关键字参数全必填时 `kwonlydefaults` 归一为 `None`，NoneType 不支持成员迭代 | 统一改写成 `name in (s.kwonlydefaults or {})` 先兜底成字典再查键 |
| 默认值为 None 的关键字参数被当成必填 | 用 `kwonlydefaults.get(name) is None` 判必填，混淆了“键不存在”与“键值是 None” | 改用 `name not in (s.kwonlydefaults or {})` 查键是否存在，取值另行读取 |
| 参数文档把位置限定参数误标成可关键字传入 | `args` 合并了 `/` 前后的参数名，FullArgSpec 没有 `posonlyargs` 字段区分二者 | 对外生成调用建议时不要把 `args` 全部默认当 kwargs 键，结合接口说明限制传参方式 |
| 绑定方法调用报 multiple values for self | 绑定方法 `args` 首项仍含 `'self'`，按 `args` 全量组 kwargs 把 self 重复传入 | 用 `getattr(fn, '__self__', None) is not None` 判绑定方法对象，是则切掉 `args` 首项 |
| 装饰后函数参数只剩 `'args'` 与 `'kwargs'` | `getfullargspec` 忽略 `__wrapped__` 链接，直接分析最外层包装器形参定义 | 确需内层形参时显式取 `fn.__wrapped__` 属性逐层手动解开，再对目标函数对象调用 |
| 可调用偏函数也报 `unsupported callable` | 偏函数预绑定了原函数不接受的关键字或超量位置参数，内部签名解析失败被统一包装 | 先用 `callable()` 区分非可调用输入；可调用仍报错时检查 `partial` 预绑定参数名与个数 |

## partial 参数迁移与双 None 陷阱深挖

进阶脚本专攻十个深水区问题：偏函数在参数全绑完、按关键字预绑定、预绑定非法关键字三种状态下的精确字段值，以及 `kwonlydefaults` 为 None 与字典里装 None 值这两种情况的区分；同时对比不同类定义在类对象与实例上的差异，实测双层装饰下手动沿 `__wrapped__` 解链的结果与按 `__self__` 剥首参辅助函数的效果。

```python
import functools
import inspect
import math


def one_arg(x):
    return x


def two_args(x, y=2):
    return x + y


def req_only(*, a, b):
    return a


def mixed_pos(a=1, /, b=2, c=3):
    return a + b + c


class OnlyCall:
    def __call__(self, a, b=4):
        return a + b


class WithInit:
    def __init__(self, z=1, *, flag=True):
        self.z = z

    def __call__(self, a, b=4):
        return a + b


def deco(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        return fn(*args, **kwargs)
    return wrapper


def check_partial_all_bound_empty_args():
    p = functools.partial(one_arg, 10)
    s = inspect.getfullargspec(p)
    return (
        s.args == []
        and s.varargs is None
        and s.varkw is None
        and s.defaults is None
        and s.kwonlyargs == []
        and s.kwonlydefaults is None
        and s.annotations == {}
        and p() == 10
    )


def check_partial_kw_binding_shifts_kwonly():
    pk = inspect.getfullargspec(functools.partial(two_args, y=99))
    px = inspect.getfullargspec(functools.partial(two_args, 10))
    return (
        pk.args == ['x']
        and pk.defaults is None
        and pk.kwonlyargs == ['y']
        and pk.kwonlydefaults == {'y': 99}
        and px.args == ['y']
        and px.defaults == (2,)
        and px.kwonlyargs == []
        and px.kwonlydefaults is None
    )


def check_partial_invalid_binding_unsupported_typeerror():
    bad_p = functools.partial(one_arg, 10, extra_kw=1)
    err_type = ''
    err_msg = ''
    try:
        inspect.getfullargspec(bad_p)
    except TypeError as e:
        err_type = type(e).__name__
        err_msg = str(e)
    runtime_err = ''
    try:
        bad_p()
    except TypeError as e:
        runtime_err = type(e).__name__
    return err_type == 'TypeError' and err_msg == 'unsupported callable' and runtime_err == 'TypeError'


def check_kwonlydefaults_none_when_no_defaults():
    s = inspect.getfullargspec(req_only)
    err_type = ''
    try:
        _ = 'a' in s.kwonlydefaults
    except TypeError as e:
        err_type = type(e).__name__
    return (
        s.kwonlyargs == ['a', 'b']
        and s.kwonlydefaults is None
        and err_type == 'TypeError'
        and ('a' in (s.kwonlydefaults or {})) is False
    )


def check_kwonlydefaults_value_none_membership():
    sp = inspect.getfullargspec(print)
    return (
        sp.kwonlyargs == ['sep', 'end', 'file', 'flush']
        and isinstance(sp.kwonlydefaults, dict)
        and 'file' in sp.kwonlydefaults
        and sp.kwonlydefaults['file'] is None
        and sp.kwonlydefaults.get('file') is None
        and sp.kwonlydefaults.get('missing_param_xyz') is None
        and sp.kwonlydefaults['sep'] == ' '
        and sp.kwonlydefaults['end'] == chr(10)
        and sp.kwonlydefaults['flush'] is False
        and sp.annotations == {}
        and sp.varkw is None
        and sp.defaults is None
    )


def check_posonly_default_alignment_holds():
    s = inspect.getfullargspec(mixed_pos)
    s2 = inspect.getfullargspec(lambda a, /: a)
    return (
        s.args == ['a', 'b', 'c']
        and s.defaults == (1, 2, 3)
        and s.args[len(s.args) - len(s.defaults):] == ['a', 'b', 'c']
        and s2.args == ['a']
        and s2.defaults is None
    )


def check_class_object_vs_instance_init_call():
    sc = inspect.getfullargspec(WithInit)
    si = inspect.getfullargspec(WithInit())
    sc_only = inspect.getfullargspec(OnlyCall)
    si_only = inspect.getfullargspec(OnlyCall())
    return (
        sc.args == ['self', 'z']
        and sc.defaults == (1,)
        and sc.kwonlyargs == ['flag']
        and sc.kwonlydefaults == {'flag': True}
        and si.args == ['self', 'a', 'b']
        and si.defaults == (4,)
        and sc_only.args == []
        and sc_only.defaults is None
        and si_only.args == ['self', 'a', 'b']
        and si_only.defaults == (4,)
    )


def check_double_wraps_only_outermost_seen():
    def target(a, b=7):
        return a + b

    twice_wrapped = deco(deco(target))
    s_outer = inspect.getfullargspec(twice_wrapped)
    s_inner = inspect.getfullargspec(twice_wrapped.__wrapped__)
    s_base = inspect.getfullargspec(twice_wrapped.__wrapped__.__wrapped__)
    return (
        s_outer.args == []
        and s_outer.varargs == 'args'
        and s_outer.varkw == 'kwargs'
        and s_inner.args == []
        and s_inner.varargs == 'args'
        and s_base.args == ['a', 'b']
        and s_base.defaults == (7,)
        and twice_wrapped(3) == 10
    )


def check_builtin_bound_method_and_dict_get():
    s_inst_append = inspect.getfullargspec([].append)
    s_join = inspect.getfullargspec(', '.join)
    s_dg = inspect.getfullargspec(dict.get)
    return (
        s_inst_append.args == ['self', 'object']
        and s_inst_append.defaults is None
        and s_join.args == ['self', 'iterable']
        and s_dg.args == ['self', 'key', 'default']
        and s_dg.defaults == (None,)
        and s_dg.defaults is not None
        and s_dg.varargs is None
        and s_dg.varkw is None
    )


def check_safe_bound_method_param_helper():
    class Demo:
        def add(self, a, b=1):
            return a + b

        @classmethod
        def build(cls, name):
            return (cls.__name__, name)

        @staticmethod
        def util(v):
            return v

    def caller_arg_names(obj):
        s = inspect.getfullargspec(obj)
        names = list(s.args)
        if getattr(obj, '__self__', None) is not None and names:
            return names[1:]
        return names

    d = Demo()
    return (
        caller_arg_names(d.add) == ['a', 'b']
        and caller_arg_names(Demo.add) == ['self', 'a', 'b']
        and caller_arg_names(Demo.build) == ['name']
        and caller_arg_names(Demo.util) == ['v']
        and d.add(**dict(zip(caller_arg_names(d.add), [3, 4]))) == 7
    )


results = [
    ('partial_all_bound_empty_ok', check_partial_all_bound_empty_args()),
    ('partial_kw_shift_kwonly_ok', check_partial_kw_binding_shifts_kwonly()),
    ('partial_bad_bind_typeerror_ok', check_partial_invalid_binding_unsupported_typeerror()),
    ('kwonlydefaults_none_when_empty_ok', check_kwonlydefaults_none_when_no_defaults()),
    ('kwonlydefaults_none_value_trap_ok', check_kwonlydefaults_value_none_membership()),
    ('posonly_default_alignment_ok', check_posonly_default_alignment_holds()),
    ('class_init_vs_inst_call_ok', check_class_object_vs_instance_init_call()),
    ('double_wraps_outermost_only_ok', check_double_wraps_only_outermost_seen()),
    ('builtin_bound_dict_get_ok', check_builtin_bound_method_and_dict_get()),
    ('safe_bound_param_helper_ok', check_safe_bound_method_param_helper()),
]

assert len(results) == 10
assert len({k for k, _ in results}) == 10
assert all(v is True for _, v in results), [k for k, v in results if v is not True]
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
partial_all_bound_empty_ok=true
partial_kw_shift_kwonly_ok=true
partial_bad_bind_typeerror_ok=true
kwonlydefaults_none_when_empty_ok=true
kwonlydefaults_none_value_trap_ok=true
posonly_default_alignment_ok=true
class_init_vs_inst_call_ok=true
double_wraps_outermost_only_ok=true
builtin_bound_dict_get_ok=true
safe_bound_param_helper_ok=true
```

前三行理清偏函数 `partial` 与固定报错文本。`partial_all_bound_empty_ok=true` 用单参函数 `one_arg(x)` 预绑定 10 后，位置参数全部消耗完，返回的是彻底空规格：`args` 为 `[]`、`varargs` 为 `None`、`varkw` 为 `None`、`defaults` 为 `None`、`kwonlyargs` 为 `[]`、`kwonlydefaults` 为 `None`、`annotations` 为 `{}`，而 `p()` 仍正常返回 10——早期样本只测这种“恰好全绑完”的偏函数，才误传“偏函数一律返回空列表”。`partial_kw_shift_kwonly_ok=true` 揭示预绑定方式决定剩余参数归属：对 `two_args`（x 无默认值、y 默认 2）按关键字预绑定 `'y'` 为 99 后，`pk.args` 只剩 `'x'`，`pk.defaults` 为 `None`，而 `'y'` 被移进 `pk.kwonlyargs`（`['y']`）且 `pk.kwonlydefaults` 记录 `'y': 99`；按位置预绑定首参 10 时 `px.args` 则为 `['y']`、`px.defaults` 为 `(2,)`，关键字参数列表为空、`kwonlydefaults` 为 `None`。这符合调用语义：已被关键字固定的名字不应再按位置传，故变成关键字限定参数。`partial_bad_bind_typeerror_ok=true` 抓到 `unsupported callable` 的第二种来源：给单参 `one_arg` 预绑定不存在的关键字 `extra_kw` 时，`bad_p` 本身可调用，但 `getfullargspec(bad_p)` 同样抛 `TypeError` 且消息精确为 `unsupported callable`，运行期调 `bad_p()` 也抛 `TypeError`——内部把底层解析异常统一改抛了这条消息，因此看到它要分两支排查：是不是非可调用输入；若 `callable` 为 True，检查偏函数预绑定是否参数名或个数越界。

第四、第五两行是工程上最常踩的“双 None 陷阱”。`kwonlydefaults_none_when_empty_ok=true` 测 `req_only(*, a, b)`（关键字参数全必填）：`s.kwonlyargs` 正常是 `['a', 'b']`，`s.kwonlydefaults` 却是 `None` 而非 `{}`——底层为兼容旧行为，关键字默认值字典为空时把变量重置为 None；直接写 `'a' in s.kwonlydefaults` 当场抛 TypeError，必须用 `('a' in (s.kwonlydefaults or {}))` 才安全得到 False。`kwonlydefaults_none_value_trap_ok=true` 用 `print` 展示字典非空时的 None 值陷阱：实测 `sp.kwonlyargs` 精确为 `['sep', 'end', 'file', 'flush']` 四项，`sp.kwonlydefaults` 含这四个键，`sep` 默认空格、`end` 默认换行符（用 `chr(10)` 精确比对）、`flush` 默认布尔 `False`，而 `'file'` 键真实存在且值为 `None`！于是 `sp.kwonlydefaults['file'] is None` 与 `.get('file') is None` 同时为 True，取不存在的键 `missing_param_xyz` 用 `.get` 也得 `None`；只有 `'file' in sp.kwonlydefaults` 为 True 能把“默认值恰好是 None”与“必填无默认值”分开。另核实 `print` 的 `annotations` 为 `{}`、`varkw` 为 `None`、`defaults` 为 `None`，说明空态归一规则在内建对象上同样成立。

第六到第八行处理对齐不变量、类与实例入口差异以及多层装饰链。`posonly_default_alignment_ok=true` 验证 `mixed_pos`（位置限定 a 默认 1，b 默认 2、c 默认 3）：`args` 为 a、b、c，`defaults` 为 `(1, 2, 3)`，尾部切片精确返回三个名字；无默认值的位置限定 lambda `args` 为 `['a']`、`defaults` 为 None。尾部切片可靠是因为 Python 语法禁止非默认参数跟在默认参数之后（跨 `/` 也不行），带默认值的位置参数必聚在合并列表尾部，前提仍是先排除 None。`class_init_vs_inst_call_ok=true` 区分两类目标：带自定义 “__init__(self, z=1, *, flag=True)” 与 “__call__(self, a, b=4)” 的 WithInit 类，对类对象返回 `__init__` 规格（`args` 含 self、z，`defaults` 为 `(1,)`，`kwonlyargs` 为 `['flag']` 且默认 True），对实例返回 `__call__` 规格（`args` 为 self、a、b，`defaults` 为 `(4,)`）；只写 `__call__` 没写自定义 `__init__` 的 OnlyCall 类，对类对象得到 `args` 为 `[]`、`defaults` 为 `None`（实例化走默认 `object.__init__`），对实例 `OnlyCall()` 才拿到 `__call__` 的 `['self', 'a', 'b']` 与 `(4,)`——这就是“类对象 args 为空”样本的真实由来。`double_wraps_outermost_only_ok=true` 展示手动穿透双层包装：最外层 `args` 为空，取一次 `twice_wrapped.__wrapped__` 再调仍落在第二层 wrapper（`args` 仍空、`varargs` 仍 `'args'`），取到 `__wrapped__.__wrapped__` 原函数后才拿到 `args` 为 `['a', 'b']`、`defaults` 为 `(7,)`。只用 `getfullargspec` 又要原函数形参时，可循环 `while hasattr(cur, '__wrapped__')` 把 `cur` 更新为 `cur.__wrapped__` 走到链底（记录已访问集合防循环），再对最后的 `cur` 调用。

最后两行补齐 C 方法首参与实战辅助函数验证。`builtin_bound_dict_get_ok=true` 显示实例绑定内建方法 `[].append` 的 `args` 仍含 `'self'`（self 与 object 两项、`defaults` 为 None），字符串 `join` 方法的 `args` 为 self 与 iterable；未绑定的 `dict.get` 给出 `args` 为 self、key、default 三项，且 `s_dg.defaults` 等于 `(None,)` 但 `is not None`——元组装着一个 None 默认值与“没有默认值所以 defaults 是 None”是两个不同状态。`safe_bound_param_helper_ok=true` 验证按 `__self__` 剥首参的辅助函数 `caller_arg_names`：实例绑定方法 `d.add` 提取出 `['a', 'b']`，未绑定 `Demo.add` 保留 `['self', 'a', 'b']`，类方法 `Demo.build` 因 `__self__` 指向类被正确剥掉 `'cls'` 得到 `['name']`，静态方法 `Demo.util` 原样得到 `['v']`；把提取出的参数名与实参 3、4 用 `zip` 组字典调 `d.add` 得到结果 7。注意边界（前面已实测）：此辅助函数只剥绑定方法对象的 `self` 或 `cls`，遇到可调用对象实例（其 `__self__` 为 None）不会剥 `__call__` 的 `self` 首参，调用前仍需按对象类型区分。

## 注意事项与适用边界

- `defaults` 与 `kwonlydefaults` 在对应默认值集合为空时都会被归一为 `None` 而非空容器，消费前统一用 `or ()` 与 `or {}` 兜底能避开绝大多数 NoneType 报错。
- 判断关键字限定参数是否必填只能查键在不在归一化后的 `kwonlydefaults` 字典里，不要用 `.get(name) is None`，因为参数声明的默认值完全可能就是 `None`。
- 可调用实例对象的 `__self__` 为 `None`，按 `__self__` 剥离 `args` 首项的方法只对绑定方法对象有效；处理可调用实例时首项 `self` 仍会留在列表里。
- 函数默认值若是列表、字典或自定义对象，`defaults` 与 `kwonlydefaults` 里存的是原对象引用而非副本；在反射工具中修改它们会直接改动原函数的运行时默认值。

