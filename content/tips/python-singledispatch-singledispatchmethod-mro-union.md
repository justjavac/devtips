---
title: singledispatch 联合类型与描述符分派机制实测
slug: python-singledispatch-singledispatchmethod-mro-union
summary: 联合类型注册会拆进类型表，但 dispatch 传联合类型会因弱引用抛 TypeError
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-26'
publishedAt: '2026-09-26'
tags:
- python
- functools
- singledispatch
- mro
---

在 Python 3.13.10 中，functools 模块的 singledispatch 与 singledispatchmethod 通过类型注册表、MRO 合并与描述符协议实现单分派，但联合类型键、ABC 虚拟子类、继承共享以及装饰器叠放都存在与直觉相反的边界行为，本文用实机断言把这些行为逐条拆开验证。

很多人第一次接触泛型函数分派时，会以为注册表的键集合与 dispatch 查询接受的类型参数是同一套规则，实测发现两者在联合类型上明显不对称：把 `int | float` 或 `typing.Union[int, float]` 传给 register 时，内部会识别联合类型的 origin 并把参数拆成独立的 int 和 float 键写进注册表，分派 `1`、`2.5` 甚至 `True`（在没单独注册 bool 时按布尔到整数的继承链落到 int）都能命中；但一旦对同一个泛型函数调用 dispatch 并传入 `int | float`，就会抛出 cannot create weak reference to 'types.UnionType' object 的 TypeError。根源在于 singledispatch 的分派缓存使用 WeakKeyDictionary，键必须是可弱引用的对象，而 PEP 604 产生的 `types.UnionType` 实例不支持 weakref，typing.Union 别名对象却支持弱引用。这种底层数据结构的差异也解释了为什么 registry 被包装成 mappingproxy 只读视图：防止外部绕过 register 的清缓存逻辑直接改表导致分派缓存陈旧。

除了类型表结构，分派方向与 MRO 规则也有几个容易被忽略的硬约束。singledispatch 生成的包装器内部调用的是 `dispatch(args[0].__class__)` 而不是 `type(args[0])`：前者走实例的 `__class__` 属性，所以伪造 `__class__` 属性的代理对象会被当成目标类分派；反过来如果把一个类对象本身传进去，`类对象.__class__` 就是元类（普通类是 type，带自定义元类的类是自定义 Meta），于是注册在 type 或元类上的分支会截获类对象。继承查找并不是简单比较注册先后，而是基于真实 `cls.__mro__` 合并出的优先级序列：菱形继承 D(B, C) 里先注册 C 再注册 B，分派结果仍然是 B；对于不在真实 `__mro__` 里的 ABC 虚拟子类，如果同时匹配两个互不相关、互不继承的 ABC，`_find_impl` 会直接抛出 RuntimeError 提示 Ambiguous dispatch，拒绝替调用方猜测优先级，这比静默选错实现要安全得多，但也要求业务代码注册 ABC 时主动处理好重叠关系。

singledispatchmethod 的坑几乎全部藏在描述符 `__get__` 返回的闭包里。读 3.13.10 的 `Lib/functools.py` 源码可以看到，每次访问 `obj.m` 或 `M.m` 都会调用 `__get__` 新建一个名为 `_method` 的闭包，闭包里捕获的是描述符绑定的 `obj` 和 `cls`，而真正调用 `_method(*args, **kwargs)` 时判断空参和取 `args[0].__class__` 用的却是传入闭包的参数：通过实例 `obj.m(x)` 调用时 self 已被闭包捕获，`args[0]` 正好是 `x`，随后再用 `impl.__get__(obj, cls)(*args, **kwargs)` 把实现函数绑定回实例执行；若绕过实例直接用 `M.m(obj, x)` 调用，闭包里的 `obj` 是 None，传进去的 `args[0]` 变成了实例 `obj` 本身，于是按外层类的类型分派到默认分支，甚至发生参数错位。理解了这一层，就不难理解直接装饰 `__init__` 为什么可行、无分派参数调用为什么报 requires at least 1 positional argument，以及子类继承后调用 register 为什么会直接改动基类的注册表。

## 操作与核心参数

下面这段核心代码在 Python 3.13.10 下直接运行，依次演示联合类型注册后 registry 键拆分与布尔子类回落、对联合类型调用 dispatch 的弱引用 TypeError、菱形继承就近分派、直接装饰方法的分支调用与无参 TypeError，以及用 dispatch 取回实现函数做独立测试。输出全部是可读文本，可直接对照正文解释逐行核对。

```python
import functools
import typing
import weakref

@functools.singledispatch
def kind(value):
    return 'base:' + type(value).__name__

def on_number(value):
    return 'number'

kind.register(int | float, on_number)
kind.register(str, lambda value: 'text')
print('union calls:', kind(1), kind(2.5), kind(True), kind('hi'))
print('registry keys:', sorted(k.__name__ for k in kind.registry))
print('bool falls back to int:', kind.dispatch(bool) is on_number)

try:
    kind.dispatch(int | float)
except TypeError as exc:
    print('union dispatch error:', str(exc))
print('typing.Union weakref ok:', weakref.ref(typing.Union[int, float])() is not None)

class A: pass
class B(A): pass
class C(A): pass
class D(B, C): pass
mro_fn = functools.singledispatch(lambda x: 'A')
mro_fn.register(C, lambda x: 'C')
mro_fn.register(B, lambda x: 'B')
print('diamond MRO winner for D:', mro_fn(D()))

class Box:
    @functools.singledispatchmethod
    def show(self, item):
        'dispatch demo'
        return 'default:' + type(item).__name__

    @show.register(int)
    def _(self, item):
        return 'int:' + str(item * 2)

b = Box()
print('method calls:', b.show(21), b.show('hi'), b.show(3.5))
print('method name and wrapped:', b.show.__name__, hasattr(b.show, '__wrapped__'))
try:
    b.show()
except TypeError as exc:
    print('no-arg error:', str(exc))
print('direct impl call:', kind.dispatch(int)(10))
```

| Python 3.13.10 实测边界 | 作用与调用形式 | Python 3.13.10 实测边界 |
|---|---|---|
| @functools.singledispatch | 装饰普通函数生成带 register、dispatch 与 registry 的泛型入口 | registry 是 mappingproxy 只读视图，直接改键会抛 TypeError 不支持项赋值 |
| register(cls, func=None) | 显式传类与实现函数、传类当装饰器或仅靠参数类型注解自动推断 | 不带类型注解直接裸用 register 装饰函数会抛 TypeError 提示需类或注解 |
| PEP 604 与 typing.Union | 一次向 int 和 float 联合或 typing.Union 等联合类型注册同一个实现函数 | 注册时拆成各成员类键写入 registry，联合类型对象本身不作为 registry 键 |
| dispatch(cls) 分派查询入口 | 按给定类型查询并返回最佳匹配的实现函数，同时填充弱引用缓存 | 传入 int 与 float 联合 联合对象抛 TypeError，提示无法为 UnionType 建立弱引用 |
| __wrapped__ 原始函数引用属性 | 保存装饰前的原始函数引用，update_wrapper 同时复制名称和文档 | 调用 __wrapped__ 会绕过所有类型分派直接执行默认实现函数体 |
| singledispatchmethod | 把普通实例方法、init 方法包装为按首个实参类型分派的方法描述符 | 每次属性访问返回新闭包，闭包有 register 属性但不暴露 dispatcher 属性 |
| 描述符实例上的 dispatcher 注册器 | 存放在类字典描述符实例上的 singledispatch 包装器与注册表 | 同一描述符被派生类继承时共享同一个 dispatcher，派生类注册会改基类表 |
| classmethod / staticmethod 组合 | 尝试与方法描述符叠放实现类方法或静态方法的多类型分派 | 类方法外置与静态外置均会在调用时抛 singledispatchmethod 不可调用 TypeError |

## 日志解析器按负载类型分流与继承踩坑

基类 `BaseDecoder` 用 singledispatchmethod 提供 `decode(self, payload)` 并注册 `bytes` 与 `str` 分支，网络组继承出 `NetDecoder` 后直接调用继承来的 `.register` 补 JSON 分支，结果基类实例的输出也变了，根因是派生类共享基类描述符的 dispatcher。隔离做法是在子类重定义独立的 singledispatchmethod，并把基类 `dispatcher.registry` 非 object 项复制进新表再追加分支，否则基类重载不会自动带过来。

若还要做类方法工厂按报文类型分流，不要把 `@classmethod` 与 singledispatchmethod 直接叠放，四种叠法实测调用期均报错。稳妥做法是模块级 singledispatch 函数第一个参数放业务负载 `payload`、类 `cls` 作第二参数透传（cls 放首位会按元类 type 分派而全落默认分支），再在 `@classmethod` 里调用 `helper(payload, cls)`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import abc
import collections.abc as cabc
import functools
import sys
import types
import typing
import weakref


def check_register_forms_dispatch():
    @functools.singledispatch
    def render(x):
        return 'base:' + str(x)

    @render.register
    def _(x: int):
        return 'anno-int:' + str(x)

    def render_str(x):
        return 'fn-str:' + x

    render.register(str, render_str)
    render.register(float, lambda x: 'lam-float')

    @render.register(bytes)
    def _(x):
        return 'deco-bytes'

    return (
        render(7) == 'anno-int:7'
        and render('a') == 'fn-str:a'
        and render(2.5) == 'lam-float'
        and render(b'a') == 'deco-bytes'
        and render(None) == 'base:None'
        and render.registry[str] is render_str
    )


def check_bare_register_no_anno_typeerror():
    @functools.singledispatch
    def f(x):
        return 'base'

    err_msg = ''

    def plain(x):
        return x

    try:
        f.register(plain)
    except TypeError as exc:
        err_msg = str(exc)

    return (
        err_msg.startswith('Invalid first argument to')
        and 'annotated function' in err_msg
        and f(1) == 'base'
    )


def check_invalid_register_class_typeerror():
    @functools.singledispatch
    def f(x):
        return 'base'

    msgs = []
    for bad in ('not-a-type', 123):
        try:
            f.register(bad, lambda x: 'x')
        except TypeError as exc:
            msgs.append(str(exc))

    return (
        len(msgs) == 2
        and all(m.startswith('Invalid first argument to') for m in msgs)
        and all('is not a class or union type.' in m for m in msgs)
        and len(f.registry) == 1
    )


def check_pep604_union_split_registry():
    @functools.singledispatch
    def num(x):
        return 'base'

    def on_num(x):
        return 'num'

    num.register(int | float, on_num)
    keys = set(num.registry.keys())

    return (
        keys == {object, int, float}
        and int | float not in keys
        and num.registry[int] is on_num
        and num.registry[float] is on_num
        and num(1) == 'num'
        and num(1.5) == 'num'
        and isinstance(num.registry, types.MappingProxyType)
        and num('s') == 'base'
    )


def check_typing_union_and_bool_fallback():
    @functools.singledispatch
    def num(x):
        return 'base'

    num.register(typing.Union[int, float], lambda x: 'u:' + str(x))
    before_bool = num(True)
    num.register(bool, lambda x: 'exact-bool')
    after_bool = num(True)

    return (
        before_bool == 'u:True'
        and num(1) == 'u:1'
        and num(1.5) == 'u:1.5'
        and after_bool == 'exact-bool'
        and set(num.registry.keys()) == {object, int, float, bool}
    )


def check_dispatch_union_weakref_typeerror():
    @functools.singledispatch
    def u(x):
        return 'base'

    u.register(int | float, lambda x: 'u')

    dispatch_msg = ''
    weak_msg = ''
    try:
        u.dispatch(int | float)
    except TypeError as exc:
        dispatch_msg = str(exc)
    try:
        weakref.ref(int | float)
    except TypeError as exc:
        weak_msg = str(exc)
    w_ref = weakref.ref(typing.Union[int, float])

    return (
        dispatch_msg == "cannot create weak reference to 'types.UnionType' object"
        and weak_msg == dispatch_msg
        and w_ref() == typing.Union[int, float]
        and u(1) == 'u'
    )


def check_dispatch_cache_and_bool_identity():
    @functools.singledispatch
    def u(x):
        return 'base'

    def on_int(x):
        return 'int-impl'

    u.register(int, on_int)
    same_cached = u.dispatch(int) is u.dispatch(int)
    bool_mro = u.dispatch(bool) is on_int
    d_old = u.dispatch(int)
    u.register(int, lambda x: 'new-int')
    d_new = u.dispatch(int)

    return (
        same_cached
        and bool_mro
        and d_old is not d_new
        and u.dispatch(bool) is d_new
        and u(True) == 'new-int'
    )


def check_diamond_mro_nearest_independent():
    class A:
        pass

    class B(A):
        pass

    class C(A):
        pass

    class D(B, C):
        pass

    @functools.singledispatch
    def m1(x):
        return 'A'

    m1.register(B, lambda x: 'B')
    m1.register(C, lambda x: 'C')

    @functools.singledispatch
    def m2(x):
        return 'A'

    m2.register(C, lambda x: 'C')
    m2.register(B, lambda x: 'B')

    @functools.singledispatch
    def m3(x):
        return 'A'

    m3.register(A, lambda x: 'A-reg')
    m3.register(C, lambda x: 'C-reg')

    return (
        m1(D()) == 'B'
        and m2(D()) == 'B'
        and m1.dispatch(D) is m1.registry[B]
        and m3(D()) == 'C-reg'
    )


def check_sdm_first_arg_and_self_binding():
    seen_self = []

    class Box:
        @functools.singledispatchmethod
        def m(self, x, extra=None):
            return ('def', type(x).__name__, extra)

        @m.register(int)
        def _(self, x, extra=None):
            seen_self.append(self)
            return ('int', x, extra)

    b = Box()
    via_inst = b.m(5, 'k')
    via_desc = Box.__dict__['m'].__get__(b, Box)(7, 'd')
    via_class_unbound = Box.m(b, 7, 'd')
    err_msg = ''
    try:
        b.m()
    except TypeError as exc:
        err_msg = str(exc)

    return (
        via_inst == ('int', 5, 'k')
        and via_desc == ('int', 7, 'd')
        and via_class_unbound == ('def', 'int', 'd')
        and b.m('s', 'z') == ('def', 'str', 'z')
        and seen_self == [b, b]
        and err_msg == 'm requires at least 1 positional argument'
    )


def check_wrapped_and_dispatch_testable():
    @functools.singledispatch
    def greet(x):
        'base doc text'
        return 'base'

    def hi_int(x):
        return 'hi-int:' + str(x * 2)

    greet.register(int, hi_int)
    g_meta = (
        greet.__name__ == 'greet'
        and greet.__doc__ == 'base doc text'
        and greet.__wrapped__ is not None
        and greet.__wrapped__.__name__ == 'greet'
        and greet.__wrapped__(123) == 'base'
    )

    class S:
        @functools.singledispatchmethod
        def m(self, x):
            'method doc text'
            return 'm-base'

        @m.register(int)
        def _(self, x):
            return 'm-int:' + str(x)

    s = S()
    bound_ok = (
        s.m.__name__ == 'm'
        and s.m.__doc__ == 'method doc text'
        and s.m.__wrapped__ is S.__dict__['m'].func
        and s.m.register == S.__dict__['m'].register
        and s.m.__wrapped__(s, 0) == 'm-base'
    )
    direct_test = greet.dispatch(int)(21) == 'hi-int:42' and greet(21) == 'hi-int:42'

    return g_meta and bound_ok and direct_test


checks = [
    ('register_forms_dispatch', check_register_forms_dispatch),
    ('bare_register_no_anno_typeerror', check_bare_register_no_anno_typeerror),
    ('invalid_register_class_typeerror', check_invalid_register_class_typeerror),
    ('pep604_union_split_registry', check_pep604_union_split_registry),
    ('typing_union_and_bool_fallback', check_typing_union_and_bool_fallback),
    ('dispatch_union_weakref_typeerror', check_dispatch_union_weakref_typeerror),
    ('dispatch_cache_and_bool_identity', check_dispatch_cache_and_bool_identity),
    ('diamond_mro_nearest_independent', check_diamond_mro_nearest_independent),
    ('sdm_first_arg_and_self_binding', check_sdm_first_arg_and_self_binding),
    ('wrapped_and_dispatch_testable', check_wrapped_and_dispatch_testable),
]

results = []
for key, fn in checks:
    ok = False
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))

if len(results) != 10 or not all(v for _, v in results):
    failed = ','.join(k for k, v in results if not v)
    sys.stderr.write('failed checks: ' + failed + '\n')
    sys.exit(1)

sys.stdout.write('\n'.join(k + '=true' for k, _ in results) + '\n')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
register_forms_dispatch=true
bare_register_no_anno_typeerror=true
invalid_register_class_typeerror=true
pep604_union_split_registry=true
typing_union_and_bool_fallback=true
dispatch_union_weakref_typeerror=true
dispatch_cache_and_bool_identity=true
diamond_mro_nearest_independent=true
sdm_first_arg_and_self_binding=true
wrapped_and_dispatch_testable=true
```

![singledispatch 联合类型与描述符分派机制实测 终端实测输出截图](/images/python-singledispatch-singledispatchmethod-mro-union-output.png)

第一段看基本注册形式与错误输入边界。`register_forms_dispatch=true` 覆盖注解装饰器、`register(str, fn)` 双参数直调、lambda 与显式传 bytes 四种注册形态，未命中注册项时统一回落到 `object` 对应的原始函数。`bare_register_no_anno_typeerror=true` 验证把无注解函数直接传给 `f.register(plain)` 的行为：当场抛 TypeError，消息以 Invalid first argument to 开头并提示可用 `@register(some_class)` 或对带注解函数裸用 register；原因是 register 收到单个非类参数时把它当作待装饰函数并读取首参注解，取不到类型便报首个参数非法。`invalid_register_class_typeerror=true` 进一步确认传字符串 `'not-a-type'` 或整数 `123` 时错误文案以 is not a class or union type. 收尾，且注册表在异常后仍只含初始 object 键，不会留下半个脏注册项。

第二段聚焦联合类型拆分、布尔回落与 dispatch 弱引用缓存。`pep604_union_split_registry=true` 断言注册 `int | float` 后 registry 键集合精确等于 `{object, int, float}`，联合类型对象本身不是键，且 int 与 float 两个键指向同一个实现函数对象；同时确认 registry 是 `types.MappingProxyType` 只读视图，外部不能绕过 register 直接改键以免分派缓存陈旧。`typing_union_and_bool_fallback=true` 表明 `typing.Union[int, float]` 拆键效果相同；未单独注册 bool 时 `True` 沿布尔 MRO 里的 int 项落入联合实现，一旦给 bool 注册专属函数，精确类型在 MRO 中更靠前，`True` 立即改走 bool 专属分支而整数和浮点仍走联合分支。`dispatch_union_weakref_typeerror=true` 对照出关键不对称：`u.dispatch(int | float)` 与 `weakref.ref(int | float)` 抛出完全相同的文本 cannot create weak reference to 'types.UnionType' object，而 `weakref.ref(typing.Union[int, float])` 却成功。查 `Lib/functools.py` 可知 dispatch 内部用 WeakKeyDictionary 做缓存键，缓存查找第一步就对传入类型建弱引用，而联合拆解只写在 register 入口、没有写在 dispatch 入口，因此注册合法不代表能直接按联合类型查询。`dispatch_cache_and_bool_identity=true` 再验证缓存一致性：同一类型两次 `dispatch(int)` 返回同一对象，重新注册后旧缓存被清空且 `dispatch(bool)` 同步指向新函数。

第三段解释 MRO、闭包绑定与 __wrapped__ 机制。`diamond_mro_nearest_independent=true` 构造菱形 `D(B, C)`，两个函数分别按 B后C 与 C后B 顺序注册，对 `D()` 的分派结果都是 B，只注册 A 与 C 时命中更近的 C，并且 `dispatch(D)` 与 `registry[B]` 是同一实现函数——`_compose_mro` 按真实继承偏序合并，与字典插入先后无关。`sdm_first_arg_and_self_binding=true` 钉死描述符调用语义：实例上 `b.m(5, 'k')` 和显式 `M.__dict__['m'].__get__(b, M)(7, 'd')` 都命中 int 分支且实现里 self 就是 `b`；但在类上写 `M.m(b, 7, 'd')` 时，`M.m` 已是 闭包里 `obj` 为 None 的闭包，首参 `b` 被当成 `args[0]` 按外层类类型分派到默认分支并返回 `('def', 'int', 'd')`；`b.m()` 不传业务参数时因闭包 `args` 为空抛 TypeError，消息精确等于 `m requires at least 1 positional argument`，说明这里检查的是 self 之后的实参。`wrapped_and_dispatch_testable=true` 最后验证 `__wrapped__` 与包装信息：普通函数和方法闭包都保留原名称与文档，普通函数 `__wrapped__` 可直接调用绕过注册表返回 base 结果，方法闭包的 `__wrapped__` 等于类字典描述符的 `func` 且闭包 `register` 与描述符 `register` 相等；`f.dispatch(int)` 返回原始实现函数，直接调用 `greet.dispatch(int)(21)` 与完整入口结果一致，适合做函数级单测。

## 常见报错与排查对照

下面这张对照表汇总 singledispatch 与 singledispatchmethod 在注册、查询、继承和装饰器叠放时最常见的报错与静默跑偏现象，每行给出触发原因与可直接落地的处理方式，便于在代码评审和单测失败时快速定位根因。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: Invalid first argument to register | 裸用 register 装饰无注解函数，或显式传入字符串、数字等非法类型 | 显式给 register 传目标类作为第一个参数，或给被装饰函数首个参数补上类注解 |
| TypeError: cannot create weak reference to 'types.UnionType' object | 对泛型函数直接调用 dispatch 并传入 PEP 604 联合类型对象触发弱引用缓存 | 改用 dispatch(int) 与 dispatch(float) 分别查询，或先用 isinstance 配合原有调用入口分派 |
| RuntimeError: Ambiguous dispatch: V1 or V2 | 实例同时匹配两个互不相关且不在真实 MRO 中的 ABC 虚拟子类注册项 | 为具体类注册精确的专属实现覆盖两个 ABC，或避免对同一层级的不相交 ABC 同时注册 |
| TypeError: m requires at least 1 positional argument | 调用 singledispatchmethod 实例方法时没传 self 之后的第一个分派实参 | 检查调用处是否漏传业务参数，或用描述符正确绑定实例后传入待分派对象 |
| TypeError: 'singledispatchmethod' object is not callable | classmethod 或 staticmethod 包在 singledispatchmethod 外层导致直接调用描述符对象 | 改为模块级普通 singledispatch 辅助函数加薄 classmethod 包装，由辅助函数执行分派 |
| 类上调用返回默认分支或报缺参 TypeError | 把 M.m(obj, x) 当普通未绑定方法调用，args[0] 变成实例 obj 触发错误分派 | 通过实例 obj.m(x) 调用，或显式用类字典里描述符的 __get__(obj, cls) 绑定实例 |
| 基类实例行为被派生类注册悄悄改变 | 子类未重写方法直接调用继承来的 Sub.m.register，写入基类共享 dispatcher | 在子类中重新用 singledispatchmethod 装饰并显式复制基类注册项，避免改共享表 |

## 继承注册表共享与类方法叠放矩阵实测

进阶脚本围绕 singledispatchmethod 的类级描述符共享模型与装饰器叠放顺序做组合实验：覆盖直接装饰 `__init__`、派生类 register 对基类的污染、子类重定义描述符后的隔离与回落差异、无关 ABC 虚拟子类歧义、classmethod 与 staticmethod 内外顺序的报错阶段、元类分派与 `__class__` 伪造以及并发读共享分派器，全部断言均在 Python 3.13.10 实跑通过。

```python
import abc
import collections.abc as cabc
import functools
import sys
import threading


def check_adv_sdm_init_decoration():
    class C:
        @functools.singledispatchmethod
        def __init__(self, v):
            self.kind = 'default:' + type(v).__name__

        @__init__.register(str)
        def _(self, v):
            self.kind = 'str:' + v.upper()

        @__init__.register(int)
        def _(self, v):
            self.kind = 'int:' + str(v + 1)

    class SubC(C):
        pass

    a = C('ab')
    b = C(5)
    c = C(1.5)
    s = SubC('xy')
    return (
        a.kind == 'str:AB'
        and b.kind == 'int:6'
        and c.kind == 'default:float'
        and s.kind == 'str:XY'
        and isinstance(C.__dict__['__init__'], functools.singledispatchmethod)
    )


def check_adv_subclass_register_pollutes_base():
    class BaseM:
        @functools.singledispatchmethod
        def handle(self, x):
            return 'base:' + type(x).__name__

        @handle.register(int)
        def _(self, x):
            return 'base-int'

    class SubM(BaseM):
        pass

    before = BaseM().handle('a')
    SubM.handle.register(str)(lambda self, x: 'sub-str:' + x)
    after_base_str = BaseM().handle('a')
    after_sub_str = SubM().handle('a')
    desc = BaseM.__dict__['handle']
    b_obj = BaseM()
    f1 = b_obj.handle
    f2 = b_obj.handle

    return (
        before == 'base:str'
        and after_base_str == 'sub-str:a'
        and after_sub_str == 'sub-str:a'
        and SubM().handle(1) == 'base-int'
        and SubM.handle.register == BaseM.handle.register
        and str in BaseM.__dict__['handle'].dispatcher.registry
        and type(desc).__name__ == 'singledispatchmethod'
        and f1 is not f2
        and callable(f1)
        and hasattr(f1, 'register')
        and not hasattr(f1, 'dispatcher')
        and f1.__wrapped__ is desc.func
    )


def check_adv_subclass_redecorated_isolated():
    class BaseM:
        @functools.singledispatchmethod
        def handle(self, x):
            return 'base:' + type(x).__name__

        @handle.register(int)
        def _(self, x):
            return 'base-int'

    class SubM2(BaseM):
        @functools.singledispatchmethod
        def handle(self, x):
            return 'sub2-def:' + type(x).__name__

        @handle.register(float)
        def _(self, x):
            return 'sub2-float'

    SubM2.handle.register(str)(lambda self, x: 'sub2-str')

    return (
        SubM2().handle(1.5) == 'sub2-float'
        and SubM2().handle(1) == 'sub2-def:int'
        and SubM2().handle('k') == 'sub2-str'
        and BaseM().handle('k') == 'base:str'
        and BaseM().handle(1) == 'base-int'
        and SubM2.__dict__['handle'].dispatcher is not BaseM.__dict__['handle'].dispatcher
    )


def check_adv_abc_ambiguous_runtime_error():
    class V1(abc.ABC):
        pass

    class V2(abc.ABC):
        pass

    class Concrete:
        pass

    V1.register(Concrete)
    V2.register(Concrete)

    f1 = functools.singledispatch(lambda x: 'base')
    f1.register(V1, lambda x: 'v1')
    f1.register(V2, lambda x: 'v2')

    f2 = functools.singledispatch(lambda x: 'base')
    f2.register(V2, lambda x: 'v2')
    f2.register(V1, lambda x: 'v1')

    msgs = []
    for f in (f1, f2):
        try:
            f(Concrete())
        except RuntimeError as exc:
            msgs.append(str(exc))

    return (
        len(msgs) == 2
        and all(m.startswith('Ambiguous dispatch:') for m in msgs)
        and all('V1' in m and 'V2' in m for m in msgs)
    )


def check_adv_abc_exact_virtual_type_wins():
    class VirtOnly:
        pass

    cabc.Sized.register(VirtOnly)

    f = functools.singledispatch(lambda x: 'base')
    f.register(cabc.Sized, lambda x: 'sized')
    f.register(VirtOnly, lambda x: 'virt-exact')

    g = functools.singledispatch(lambda x: 'base')
    g.register(list, lambda x: 'list-exact')
    g.register(cabc.Sized, lambda x: 'sized')

    return (
        f(VirtOnly()) == 'virt-exact'
        and g([1]) == 'list-exact'
        and g('abc') == 'sized'
        and f.dispatch(cabc.Sized) is f.registry[cabc.Sized]
    )


def check_adv_classmethod_outer_sdm_not_callable():
    class CM:
        @classmethod
        @functools.singledispatchmethod
        def cm(cls, x):
            return ('cm2', cls.__name__, type(x).__name__)

    has_reg = hasattr(CM.cm, 'register')
    ret = CM.cm.register(int, lambda self, x: ('cm2-int', x))
    inner = CM.__dict__['cm'].__func__
    in_reg = int in inner.dispatcher.registry

    errs = []
    for fn in (lambda: CM.cm(5), lambda: CM().cm(5)):
        try:
            fn()
        except TypeError as exc:
            errs.append(str(exc))

    return (
        type(CM.__dict__['cm']).__name__ == 'classmethod'
        and has_reg
        and callable(ret)
        and in_reg
        and errs == ["'singledispatchmethod' object is not callable"] * 2
    )


def check_adv_classmethod_inner_sdm_impl_binding():
    class CM1:
        @functools.singledispatchmethod
        @classmethod
        def cm(cls, x):
            return ('cm1-def', cls.__name__, x)

    default_via_class = CM1.cm('s')
    desc = CM1.__dict__['cm']
    desc.register(int, lambda cls, x: ('cm1-int', isinstance(cls, CM1), x))

    class_err = ''
    try:
        CM1.cm(5)
    except TypeError as exc:
        class_err = str(exc)
    inst_res = CM1().cm(5)

    desc.register(float, classmethod(lambda cls, x: ('cm1-float-cm', cls.__name__, x)))
    flt_cls = CM1.cm(1.5)
    flt_inst = CM1().cm(1.5)

    return (
        default_via_class == ('cm1-def', 'CM1', 's')
        and 'missing 1 required positional argument' in class_err
        and inst_res == ('cm1-int', True, 5)
        and flt_cls == ('cm1-float-cm', 'CM1', 1.5)
        and flt_inst == ('cm1-float-cm', 'CM1', 1.5)
    )


def check_adv_staticmethod_outer_and_inner():
    class SM1:
        @staticmethod
        @functools.singledispatchmethod
        def sm(x):
            return ('sm1', type(x).__name__)

    outer_ok = (
        type(SM1.__dict__['sm']).__name__ == 'staticmethod'
        and SM1.sm is SM1.__dict__['sm'].__func__
        and hasattr(SM1.sm, 'register')
    )
    SM1.sm.register(int, lambda x: ('sm1-int', x))
    reg_ok = int in SM1.sm.dispatcher.registry
    errs = []
    for fn in (lambda: SM1.sm(5), lambda: SM1().sm(5)):
        try:
            fn()
        except TypeError as exc:
            errs.append(str(exc))

    class SM2:
        @functools.singledispatchmethod
        @staticmethod
        def sm(x):
            return ('sm2-def', type(x).__name__)

    sd = SM2.__dict__['sm']
    def_dflt = SM2.sm(5) == ('sm2-def', 'int') and SM2().sm(5) == ('sm2-def', 'int')
    sd.register(int, lambda a: ('sm2-1arg', a))
    one_cls = SM2.sm(3)
    one_inst_err = False
    try:
        SM2().sm(3)
    except TypeError as exc:
        one_inst_err = 'takes 1 positional argument but 2 were given' in str(exc)
    sd.register(float, lambda self, x: ('sm2-2arg', x))
    two_inst = SM2().sm(2.5)
    two_cls_err = False
    try:
        SM2.sm(2.5)
    except TypeError as exc:
        two_cls_err = 'missing 1 required positional argument' in str(exc)

    return (
        outer_ok
        and reg_ok
        and errs == ["'singledispatchmethod' object is not callable"] * 2
        and def_dflt
        and one_cls == ('sm2-1arg', 3)
        and one_inst_err
        and two_inst == ('sm2-2arg', 2.5)
        and two_cls_err
    )


def check_adv_class_object_metaclass_and_spoof():
    class Meta(type):
        pass

    class K(metaclass=Meta):
        pass

    class Plain:
        pass

    f = functools.singledispatch(lambda x: 'base:' + type(x).__name__)
    f.register(type, lambda x: 'type-impl:' + x.__name__)
    f.register(Meta, lambda x: 'meta-impl:' + x.__name__)

    class Spoof:
        @property
        def __class__(self):
            return int

    fs = functools.singledispatch(lambda x: 'base:' + type(x).__name__)
    fs.register(int, lambda x: 'int-spoof')
    fs.register(Spoof, lambda x: 'spoof-cls')

    return (
        f(Plain) == 'type-impl:Plain'
        and f(K) == 'meta-impl:K'
        and f(int) == 'type-impl:int'
        and fs(Spoof()) == 'int-spoof'
        and fs.registry.get(Spoof) is not None
    )


def check_adv_concurrent_shared_dispatcher_reads():
    class C:
        @functools.singledispatchmethod
        def m(self, x):
            return ('def', type(x).__name__)

        @m.register(int)
        def _(self, x):
            return ('int', x * 2)

    @functools.singledispatch
    def u(x):
        return 'base'

    u.register(int | float, lambda x: 'u-num')

    errs = []

    def worker(n):
        try:
            inst1 = C()
            inst2 = C()
            for i in range(300):
                if inst1.m(n) != ('int', n * 2):
                    errs.append('inst1-int')
                    return
                if inst2.m('s') != ('def', 'str'):
                    errs.append('inst2-str')
                    return
                if u(n) != 'u-num' or u(float(n)) != 'u-num':
                    errs.append('union')
                    return
        except Exception:
            errs.append('exc')

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    shared_across_instances = C().m(1) == ('int', 2)
    return len(errs) == 0 and shared_across_instances


checks = [
    ('adv_sdm_init_decoration', check_adv_sdm_init_decoration),
    ('adv_subclass_register_pollutes_base', check_adv_subclass_register_pollutes_base),
    ('adv_subclass_redecorated_isolated', check_adv_subclass_redecorated_isolated),
    ('adv_abc_ambiguous_runtime_error', check_adv_abc_ambiguous_runtime_error),
    ('adv_abc_exact_virtual_type_wins', check_adv_abc_exact_virtual_type_wins),
    ('adv_classmethod_outer_sdm_not_callable', check_adv_classmethod_outer_sdm_not_callable),
    ('adv_classmethod_inner_sdm_impl_binding', check_adv_classmethod_inner_sdm_impl_binding),
    ('adv_staticmethod_outer_and_inner', check_adv_staticmethod_outer_and_inner),
    ('adv_class_object_metaclass_and_spoof', check_adv_class_object_metaclass_and_spoof),
    ('adv_concurrent_shared_dispatcher_reads', check_adv_concurrent_shared_dispatcher_reads),
]

keys = [k for k, _ in checks]
if len(keys) != 10 or len(set(keys)) != 10:
    sys.stderr.write('key count error\n')
    sys.exit(1)

results = []
for key, fn in checks:
    ok = False
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))

if not all(v for _, v in results):
    failed = ','.join(k for k, v in results if not v)
    sys.stderr.write('failed checks: ' + failed + '\n')
    sys.exit(1)

sys.stdout.write('\n'.join(k + '=true' for k, _ in results) + '\n')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_sdm_init_decoration=true
adv_subclass_register_pollutes_base=true
adv_subclass_redecorated_isolated=true
adv_abc_ambiguous_runtime_error=true
adv_abc_exact_virtual_type_wins=true
adv_classmethod_outer_sdm_not_callable=true
adv_classmethod_inner_sdm_impl_binding=true
adv_staticmethod_outer_and_inner=true
adv_class_object_metaclass_and_spoof=true
adv_concurrent_shared_dispatcher_reads=true
```

第一组看 __init__ 装饰与派生类共享/隔离两极。`adv_sdm_init_decoration=true` 确认直接把 `@singledispatchmethod` 放在 `def __init__(self, v)` 上可行，类体内 `@__init__.register` 正常注册，字符串与整数参数各进各的分支，未注册浮点走默认分支，子类 `SubC` 继承后照样按构造参数分派。`adv_subclass_register_pollutes_base=true` 证明污染机制：子类只 `pass` 继承基类方法时，访问 `SubM.handle` 仍执行基类描述符的 `__get__`，闭包的 `register` 绑定在基类描述符上，子类注册 str 分支后基类实例 `BaseM().handle('a')` 也返回子类实现。断言还确认每次访问属性生成的闭包互不相同（`f1 is not f2`）、闭包有 `register` 无 `dispatcher` 属性（`.dispatcher` 在 `BaseM.__dict__['handle']` 上）、闭包 `__wrapped__` 就是描述符的 `func`。`adv_subclass_redecorated_isolated=true` 展示另一极：子类重新装饰会生成全新描述符与 dispatcher，子类只注册 float 后传整数 `1` 不会落到基类 int 分支而走子类默认实现，子类注册 str 也不写回基类——隔离彻底了，但基类重载不自动继承，工程上需显式复制基类 `dispatcher.registry` 非 object 项。

第二组看 ABC 分派的精确命中与歧义保护。`adv_abc_ambiguous_runtime_error=true` 让普通类 `Concrete` 同时成为互不相关的 ABC 类 V1、V2 的虚拟子类，并给 V1、V2 各注册一个实现；无论先注册谁，调用 `f(Concrete())` 都抛 RuntimeError，消息以 `Ambiguous dispatch:` 开头并包含两个类名（顺序只改名字先后，不改必抛结果）。CPython `_find_impl` 对两个匹配项都不在 `cls.__mro__` 且互不继承的情形明确拒绝猜测。`adv_abc_exact_virtual_type_wins=true` 说明精确具体类型压过 ABC：即便 `VirtOnly` 是 `collections.abc.Sized` 的虚拟子类，只要 `VirtOnly` 自己也注册，`f(VirtOnly())` 仍走精确实现；list 与 Sized 同时注册时列表走 list、字符串走 Sized，交换注册先后结果不变。

第三组是 classmethod 叠放矩阵结论。`adv_classmethod_outer_sdm_not_callable=true` 对应 `@classmethod` 在外、`@singledispatchmethod` 在内：类创建后 `hasattr(CM.cm, 'register')` 为 True，`CM.cm.register(int, fn)` 也确实写进了内部 `dispatcher.registry`——因为 `CM.cm` 是绑定方法，属性查找会代理到它的 `__func__`（singledispatchmethod 实例）。但调用 `CM.cm(5)` 和 `CM().cm(5)` 都抛文本精确等于 `'singledispatchmethod' object is not callable` 的 TypeError：classmethod 的 `__get__` 用 `MethodType` 把类绑到描述符对象本身调用，而 singledispatchmethod 只有 `__get__` 没有 `__call__`。`adv_classmethod_inner_sdm_impl_binding=true` 对应反过来：默认分支 `CM1.cm('s')` 正常且 cls 绑定为类（默认实现是原始 classmethod 对象）；给 int 注册普通函数后，类上 `CM1.cm(5)` 因闭包里 `obj` 为 None 使普通函数只收到一个实参而抛含 `missing 1 required positional argument` 的 TypeError，实例上 `CM1().cm(5)` 不报错但首参收到实例而非类（断言 `isinstance(first_arg, CM1)` 为 True）。只有给实现也包 `classmethod(...)` 再注册，类调用与实例调用才都收到类 `CM1`（float 分支两条路径均已验证）。

第四组是 staticmethod 矩阵与元类/伪装及并发。`adv_staticmethod_outer_and_inner=true` 显示：`@staticmethod` 在外时 `SM1.sm` 就是内层 singledispatchmethod 对象本身，虽然 `SM1.sm.register` 能写注册表，调用 `SM1.sm(5)` 与 `SM1().sm(5)` 都报 `'singledispatchmethod' object is not callable`。反过来 `@singledispatchmethod` 在外、`@staticmethod` 在内时默认分支都能跑；注册 1 参数 lambda 在类上调用成功、实例上因 `impl.__get__(obj, cls)` 多绑实例报 `takes 1 positional argument but 2 were given`，注册 2 参数函数则在实例成功、类上缺参。`adv_class_object_metaclass_and_spoof=true` 验证传类对象按 `类.__class__`（元类）分派（普通类命中 type 分支、带元类类命中 Meta 分支），而实例用 `@property` 伪造 `__class__` 为 int 时即便真实类 `Spoof` 已注册也优先按 int 分派。`adv_concurrent_shared_dispatcher_reads=true` 用 8 线程各跑 300 次并发读取共享方法与联合类型分派零错分，说明运行期只读并发调用稳定。

## 注意事项与适用边界

- 联合类型只在 register 注册入口被拆开写入 registry，dispatch 查询入口不做拆解并直接使用弱引用字典缓存，因此传 PEP 604 联合对象给 dispatch 必抛 TypeError，按类查询请分开传具体类。
- 通过子类属性调用继承来的 `.register` 会修改基类共享的同一个 dispatcher，测试中给派生类临时加重载会污染其它测试对基类的断言，需要隔离时应在测试收尾恢复原注册表或在子类重建独立描述符。
- classmethod 或 staticmethod 外置时类体外 register 看似可写，但调用会报不可调用，必须分别实测类与实例调用验证绑定行为。
- singledispatch 依据第一个位置实参的 `__class__` 分派而非 `type()`，写类方法辅助函数或处理动态代理对象时不要把待分派对象放到第二参，也不要把期望按实例分派的类对象本身直接传进泛型入口。

