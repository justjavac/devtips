---
title: Python __mro_entries__ 与 new_class 实测
slug: python-types-mro-entries-new-class-orig-bases
summary: resolve_bases 单次展开、new_class 只认原地改 ns，返回字典会被忽略。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-13'
publishedAt: '2026-08-13'
tags:
- python
- pep560
- types
- mro
---

PEP 560 引入的 `__mro_entries__` 允许把非类型占位对象写进类基类列表，而 `types.resolve_bases`、`types.new_class` 与 `types.get_original_bases` 正是围绕这一协议暴露出来的底层工具链，弄清它们各自负责到哪一步、在哪一步把原始占位符信息存进 `__orig_bases__`，才能避免动态建类静默丢属性或误调构造入口。

最直观的反直觉点是「`type(name, bases, dict)` 三参调用居然不能替代 `class` 语句解析泛型基类」。本机实测直接执行 `type('RawGA', (list[int],), {})` 会抛出 `TypeError`，报错原文甚至直接点名替代方案：`type() doesn't support MRO entry resolution; use types.new_class()`。日常写 `class Foo(list[int]): ...` 之所以能工作，是因为类语句经过 Python 内建类构造辅助流程先处理了 `__mro_entries__`，再把解析后的真实基类交给元类；绕过这层辅助直接调三参 `type` 或自定义元类三参调用，就会撞上这道明确的检查。

`types.resolve_bases` 本身的行为也和不少人的想象不同：没有占位符时它原封不动返回传入容器对象本身，发生展开时却返回新 `tuple`；它只做一次线性扫描拼接，不递归展开嵌套代理，不做基类去重，也不校验返回项是不是 `type` 或 MRO 是否一致。基类重复、MRO 冲突、非类型元素和实例布局冲突全部留到后续元类实例化阶段才暴露。因此把 `resolve_bases` 的输出直接当成「已经合法可用的 `__bases__`」会在生产代码里埋下误判。

而 `types.new_class` 最容易造成线上静默 bug 的地方是 `exec_body` 回调：在 Python 3.13.10 本机实测中，框架调用 `exec_body(ns)` 后完全忽略它的返回值，无论返回字典还是整数 `42` 都照常返回一个类，只有原地修改 `ns` 写入的键才会留在最终类里。本文用两个纯内存沙盒脚本和一段精简核心代码逐字节固定这些规则，包括 `__orig_bases__` 的非继承查找、双阶段 `kwds` 传递和元类调用前后的命名空间时点。

## 操作与核心参数

下面这段核心代码完全在内存中定义三个测试类和一个轻量代理类，不依赖文件、网络或外部子进程。它依次演示四件事：`resolve_bases` 收到完整原始基类序列并做单次展开、嵌套代理不被二次展开，普通 `class` 语句下 `__bases__` 与 `__orig_bases__` 的分工以及子类回退，三参 `type()` 遇到泛型基类时的精确拒绝消息，以及 `types.new_class` 中 `exec_body` 原地修改生效而返回字典被忽略的对照。

运行时标准输出固定为四行英文标签，每行出现都代表对应的一组 `assert` 全部通过；代码没有任何随机值、内存地址打印或时间戳，连续运行输出逐字节一致。所有类对象只在当前进程内创建，不引用 `__file__`，退出后不在工作目录留下任何文件。

```python
import types
class PlainA:
    pass
class PlainB(PlainA):
    pass
class PlainC(PlainA):
    pass
class Proxy:
    def __init__(self, ret):
        self.ret = ret
        self.got = None
    def __mro_entries__(self, bases):
        self.got = tuple(bases)
        return self.ret
px = Proxy((PlainB, PlainC))
orig = (PlainA, px)
resolved = types.resolve_bases(orig)
assert resolved == (PlainA, PlainB, PlainC) and px.got == orig
plain_in = [PlainA, PlainB]
assert types.resolve_bases(plain_in) is plain_in
inner = Proxy((PlainC,))
outer_res = types.resolve_bases((Proxy((inner,)),))
assert outer_res[0] is inner
print('resolve_bases_one_pass_ok')
class Mix(list[int], PlainA):
    pass
class Child(Mix):
    pass
assert Mix.__bases__ == (list, PlainA)
assert Mix.__orig_bases__ == (list[int], PlainA)
assert types.get_original_bases(Mix) == (list[int], PlainA)
assert '__orig_bases__' not in Child.__dict__
assert types.get_original_bases(Child) == (Mix,)
print('orig_bases_own_dict_ok')
try:
    type('Raw', (list[int],), {})
    raise AssertionError('type() should reject GenericAlias base')
except TypeError as e:
    assert str(e) == "type() doesn't support MRO entry resolution; use types.new_class()"
print('type_three_args_rejected_ok')
def fill_ns(ns):
    ns['MARK'] = 42
    return {'IGNORED': True}
cls = types.new_class('DynCls', (list[int], PlainA), {}, fill_ns)
assert cls.MARK == 42 and not hasattr(cls, 'IGNORED')
assert cls.__bases__ == (list, PlainA) and cls.__module__ == 'types'
assert types.get_original_bases(cls) == (list[int], PlainA)
print('exec_body_mutate_only_ok')
```

| 本机实测精确契约 | 协议角色与默认值 | 本机实测精确契约 |
|---|---|---|
| `types.resolve_bases(bases)` | 解析基类序列中的 `__mro_entries__` 占位项，返回基类序列 | 无占位符时返回输入对象本身；有展开时返回新 `tuple`；单次扫描不去重 |
| `obj.__mro_entries__(bases)` | 占位对象实现的钩子，`bases` 为完整原始基类序列内容 | 返回值必须是 `tuple`，否则 `resolve_bases` 与 `new_class` 都抛 `TypeError` |
| `list[int]` 等泛型别名 | 内置泛型别名实例，不是 `type` 实例，带 `__mro_entries__` | 直接调用其钩子无论上下文如何都返回原始类单元素元组，如 `(list,)` |
| `types.new_class(...)` | 签名 `(name, bases=(), kwds=None, exec_body=None)` | 无基类默认继承 `object`，默认建出类 `__module__` 实测为 `'types'` |
| `exec_body(ns)` | 建类前用于填充类命名空间的回调，默认 `None` 表示不执行额外填充 | `ns` 原地修改生效；返回字典或标量均被忽略，不产生异常也不替换命名空间 |
| `kwds` 中的 `'metaclass'` | 从关键字字典里选出自定义元类，剩余键继续向后传递 | 传给 `__prepare__` 和元类调用的 kwargs 都不含 `'metaclass'`，基类已解析 |
| `__orig_bases__` 属性 | 发生 PEP 560 解析时写入类自身字典的原始基类记录 | 普通可写可删属性；纯普通类基类建类时不会写入该键 |
| `types.get_original_bases(cls)` | 读取类的原始基类，供需要还原参数化基类的工具使用 | 只查 `cls` 自有 `__orig_bases__`，缺失时回退 `cls.__bases__`，不读继承值 |

## 插件系统动态拼装泛型基类时的丢属性排查

设想一个插件框架允许用户在配置里声明「基类占位符」，框架在运行时调用 `types.new_class` 拼出具体插件类。为了支持类似 `list[int]` 这样的参数化类型占位，框架作者先用 `types.resolve_bases` 把基类列表展开成真实基类，再写一个 `exec_body` 函数把方法表和标记位塞进返回字典里返回，满心期待 `new_class` 会像某些模板引擎一样用返回的映射作为类字典。代码跑完没有报任何异常，打印类名和 `__bases__` 也看似正常，但运行到插件注册阶段时却发现标记位和方法全部找不到。

我们在本机用最小实验复现了这个静默故障：回调里往 `ns` 写入 `'only_in_ns'` 设为 `'NS_VAL'`，同时 `return {'only_in_ret': 'RET_VAL', 'shared_key': 'RET_MAP_VAL'}`。结果建出的类上 `only_in_ns` 存在且值是 `'NS_VAL'`，`only_in_ret` 属性完全不存在，`'shared_key'` 也不在类的 `__dict__` 里；再让回调直接 `return 42` 也照样返回类型为 `type` 的类，非双下划线自有键列表为空。这说明 bug 不在用户类语法或元类报错，而是调用契约本身就只看原地写入。修复只需把所有 `ns[k] = v` 留在回调里执行，最后返回 `None`，属性立即全部生效。

第二个典型事故出在构造入口选择上。框架如果为了省事直接写 `type(name, bases, ns)`，当用户基类里包含 `list[int]` 或其他带 `__mro_entries__` 的对象时会立刻抛 `TypeError: type() doesn't support MRO entry resolution; use types.new_class()`；就算换成自定义元类 `MyMeta(name, bases, ns)` 三参直调，错误原文也一字不差。正确做法是统一走 `types.new_class`，把 `metaclass` 放进 `kwds` 字典而不是混进类命名空间，同时把自定义元类的 `__prepare__(mcls, name, bases, **kwds)` 写成能接受剩余关键字参数，因为框架传进 `new_class` 的额外 `kwds` 会同时传给 `__prepare__` 和元类调用。

第三个容易忽视的细节是反射工具读 `__orig_bases__` 的方式。假设序列化器想判断一个子类最初的基类写法，直接写 `getattr(cls, '__orig_bases__', cls.__bases__)`：对 `class InheritSub(SubProxy): pass` 这种自己没有 PEP 560 基类、但父类 `SubProxy` 有 `__orig_bases__` 的子类，`getattr` 会沿继承链把父类的 `(proxy_inst,)` 拿回来，导致序列化器误以为 `InheritSub` 当初也直接继承了那个代理对象。改用 `types.get_original_bases(InheritSub)` 则返回 `(SubProxy,)`，与该类真实的定义基类一致。这个差异在实现类扫描器、文档生成器或 ORM 模型继承分析时尤为关键。

落地排障时建议按四步核对：先打印或断言 `types.get_original_bases(cls)` 与 `cls.__bases__` 是否不同，区分原始占位基类与真实解析基类；再检查所有 `exec_body` 回调是否只原地改 `ns` 而不依赖返回值；接着确认没有绕过 `types.new_class` 直接三参调 `type`；最后检查自定义元类的 `__new__` 是否把业务自定义关键字参数原样透传给了 `super().__new__` 触发的 `__init_subclass__` 检查。按这条链路排查，能把「类型没报错但属性丢了」这类最隐蔽的问题在几分钟内定位到具体阶段。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import types


class PlainA:
    pass


class PlainB(PlainA):
    pass


class PlainC(PlainA):
    pass


class CustomProxy:
    def __init__(self, tag, ret):
        self.tag = tag
        self._ret = ret
        self.received_bases = None

    def __repr__(self):
        return 'ProxyRepr(' + self.tag + ')'

    def __mro_entries__(self, bases):
        self.received_bases = tuple(bases)
        return self._ret


class ListRetProxy:
    def __mro_entries__(self, bases):
        return [PlainB, PlainC]


prep_seen = []
new_seen = []
ns_types = []


class TrackMeta(type):
    @classmethod
    def __prepare__(mcls, name, bases, **kwds):
        prep_seen.append((name, tuple(bases), dict(kwds)))
        d = super().__prepare__(name, bases, **kwds)
        ns_types.append(type(d).__name__)
        return d

    def __new__(mcls, name, bases, ns, **kwds):
        new_seen.append((name, tuple(bases), dict(kwds), '__orig_bases__' in ns))
        return super().__new__(mcls, name, bases, ns)


results = []

ga = list[int]
ok1 = (not isinstance(ga, type) and type(ga).__name__ == 'GenericAlias'
       and callable(getattr(ga, '__mro_entries__', None))
       and ga.__mro_entries__((ga,)) == (list,)
       and ga.__mro_entries__((ga, PlainA)) == (list,))
results.append(('generic_alias_mro_entries', ok1))

inp_list = [PlainA, PlainB]
rb_list = types.resolve_bases(inp_list)
inp_tup = (PlainA,)
rb_tup = types.resolve_bases(inp_tup)
ok2 = (type(rb_list).__name__ == 'list' and rb_list is inp_list and inp_list == [PlainA, PlainB]
       and rb_tup is inp_tup and types.resolve_bases([]) == [] and type(types.resolve_bases([])).__name__ == 'list'
       and types.resolve_bases(()) == ())
results.append(('resolve_plain_identity_and_empty', ok2))

cp1 = CustomProxy('p1', (PlainB, PlainC))
r_cp = types.resolve_bases((PlainA, cp1, PlainB))
cp_inner = CustomProxy('inner', (PlainB, PlainC))
cp_outer = CustomProxy('outer', (cp_inner,))
r_nested = types.resolve_bases((cp_outer,))
ok3 = (r_cp == (PlainA, PlainB, PlainC, PlainB) and type(r_cp).__name__ == 'tuple'
       and cp1.received_bases == (PlainA, cp1, PlainB)
       and r_nested == (cp_inner,) and len(r_nested) == 1 and type(r_nested[0]).__name__ == 'CustomProxy'
       and r_nested[0] is cp_inner and cp_inner.received_bases is None)
results.append(('resolve_proxy_expand_once_tuple', ok3))

try:
    r_non_type = types.resolve_bases((42, PlainA))
    nt_ok = r_non_type == (42, PlainA) and type(r_non_type) is tuple
except Exception:
    nt_ok = False
lr_errs = []
for fn in (lambda: types.resolve_bases((ListRetProxy(),)), lambda: types.new_class('LRClass', (ListRetProxy(),))):
    try:
        fn()
        lr_errs.append(None)
    except TypeError as e:
        lr_errs.append((type(e).__name__, str(e)))
try:
    type('DupBase', (PlainA, PlainA), {})
    dup_err = None
except TypeError as e:
    dup_err = str(e)
ok4 = (nt_ok and lr_errs == [('TypeError', '__mro_entries__ must return a tuple')] * 2 and dup_err == 'duplicate base class PlainA')
results.append(('resolve_non_type_and_list_return_err', ok4))

raw_errs = []
for fn in (lambda: type('RawGA', (list[int],), {}), lambda: TrackMeta('DirectMetaGA', (list[int],), {})):
    try:
        fn()
        raw_errs.append(None)
    except TypeError as e:
        raw_errs.append(str(e))
expected_type_err = "type() doesn't support MRO entry resolution; use types.new_class()"
try:
    types.new_class('MroBad', (PlainA, PlainB))
    mro_err = None
except TypeError as e:
    mro_err = str(e)
ok5 = (raw_errs == [expected_type_err, expected_type_err]
       and mro_err == 'Cannot create a consistent method resolution order (MRO) for bases PlainA, PlainB')
results.append(('type_three_args_rejects_mro', ok5))


class MixD(list[int], PlainA):
    pass


ok6 = (MixD.__bases__ == (list, PlainA) and MixD.__orig_bases__ == (list[int], PlainA)
       and types.get_original_bases(MixD) == (list[int], PlainA) and issubclass(MixD, list)
       and MixD.__mro__[1:4] == (list, PlainA, object))
results.append(('class_stmt_bases_orig_mro', ok6))

proxy_inst = CustomProxy('cp_cls', (PlainB, PlainC))


class SubProxy(proxy_inst):
    pass


ok7 = (SubProxy.__bases__ == (PlainB, PlainC) and SubProxy.__orig_bases__ == (proxy_inst,)
       and SubProxy.__orig_bases__[0] is proxy_inst and types.get_original_bases(SubProxy) == (proxy_inst,))
results.append(('class_proxy_orig_identity', ok7))


class InheritSub(SubProxy):
    pass


ok8 = ('__orig_bases__' not in InheritSub.__dict__
       and InheritSub.__orig_bases__ == (proxy_inst,)
       and types.get_original_bases(InheritSub) == (SubProxy,)
       and not hasattr(PlainB, '__orig_bases__') and types.get_original_bases(PlainB) == (PlainA,))
results.append(('get_original_bases_own_dict_only', ok8))


class MutOrig(list[int]):
    pass


o0 = types.get_original_bases(MutOrig)
MutOrig.__orig_bases__ = (PlainA, PlainB)
o1 = types.get_original_bases(MutOrig)
del MutOrig.__orig_bases__
o2 = types.get_original_bases(MutOrig)
ok9 = o0 == (list[int],) and o1 == (PlainA, PlainB) and o2 == MutOrig.__bases__ == (list,)
results.append(('orig_bases_mutable_fallback', ok9))

sig = inspect.signature(types.new_class)
pnames = list(sig.parameters.keys())
pdefs = {k: (str(v.default) if v.default is not inspect.Parameter.empty else 'EMPTY') for k, v in sig.parameters.items()}
nc_simple = types.new_class('SimpleNC')
nc_plain_base = types.new_class('NCPlainBase', (PlainB, PlainC))
ok10 = (pnames == ['name', 'bases', 'kwds', 'exec_body']
        and pdefs == {'name': 'EMPTY', 'bases': '()', 'kwds': 'None', 'exec_body': 'None'}
        and nc_simple.__name__ == 'SimpleNC' and nc_simple.__bases__ == (object,)
        and nc_simple.__module__ == 'types' and nc_simple.__qualname__ == 'SimpleNC' and nc_simple.__doc__ is None
        and '__orig_bases__' not in nc_simple.__dict__
        and hasattr(nc_plain_base, '__orig_bases__') is False and types.get_original_bases(nc_plain_base) == (PlainB, PlainC))
results.append(('new_class_signature_defaults', ok10))

assert len(results) == 10 and len({k for k, _ in results}) == 10 and all(v is True for _, v in results), results
import sys
sys.stdout.write(''.join(k + '=true\n' for k, _ in results))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
generic_alias_mro_entries=true
resolve_plain_identity_and_empty=true
resolve_proxy_expand_once_tuple=true
resolve_non_type_and_list_return_err=true
type_three_args_rejects_mro=true
class_stmt_bases_orig_mro=true
class_proxy_orig_identity=true
get_original_bases_own_dict_only=true
orig_bases_mutable_fallback=true
new_class_signature_defaults=true
```

![Python __mro_entries__ 与 new_class 实测 终端实测输出截图](/images/python-types-mro-entries-new-class-orig-bases-output.png)

basic 第一行 `generic_alias_mro_entries=true` 确认了泛型别名的基本身份：`list[int]` 的 `isinstance(ga, type)` 为假，类型名是 `'GenericAlias'`，但 `getattr(ga, '__mro_entries__', None)` 可调用。更特别的是直接调用 `ga.__mro_entries__((ga,))` 和 `ga.__mro_entries__((ga, PlainA))` 返回值都精确等于 `(list,)`——内置泛型别名的钩子并不关心你传进来的其余 `bases` 里还有什么，它只负责声明「把我替换成原始未参数化类 `list`」。正因为返回值是一个元素类元组，展开阶段可以用它无缝替换占位项。

第二行 `resolve_plain_identity_and_empty=true` 揭示了一个很少被注意到的对象身份细节：传入普通列表 `inp_list = [PlainA, PlainB]` 时，`types.resolve_bases(inp_list)` 的类型名仍是 `'list'`，并且 `rb_list is inp_list` 为真——函数发现没有任何元素需要展开时，直接把原容器对象原样返回，连浅拷贝都不做，原列表内容也没被修改。传入单元素元组 `(PlainA,)` 时 `rb_tup is inp_tup` 同样为真；空列表返回 `[]`、空元组返回 `()`。注意拿列表 `rb_list` 去和元组 `(PlainA, PlainB)` 用 `==` 比较会得到假，因为 Python 序列相等性要求类型相容，测契约时应像脚本一样先区分「是否同一对象」与「内容序列是否相等」。

第三行 `resolve_proxy_expand_once_tuple=true` 用三组精确值证明了单次线性扫描语义。代理 `cp1` 预设返回 `(PlainB, PlainC)`，放进 `(PlainA, cp1, PlainB)` 后结果是 `(PlainA, PlainB, PlainC, PlainB)`：展开出的 `PlainB` 和末尾原有的 `PlainB` 重复保留，函数不去重；结果类型名是 `'tuple'`，哪怕输入原本带有元组项也统一产出元组。`cp1.received_bases` 等于完整原始序列 `(PlainA, cp1, PlainB)`，包含代理自身和前后的类，不是剔除自己后的列表。最有说服力的是嵌套代理 `cp_outer` 返回 `(cp_inner,)` 时，`r_nested` 里剩下的那个元素仍然是 `CustomProxy` 实例且 `r_nested[0] is cp_inner` 为真，`cp_inner.received_bases` 保持 `None`（内层钩子根本没被调用）——`resolve_bases` 不会迭代解析到不动点。

第四行 `resolve_non_type_and_list_return_err=true` 划出了解析层的宽容边界。对 `(42, PlainA)` 调用 `resolve_bases` 正常返回元组 `(42, PlainA)`，整数 `42` 既没有 `__mro_entries__` 也不是 `type`，照样原样保留，说明这一层不做元素类型合法性检查。但钩子自身的返回类型卡得很死：返回列表 `[PlainB, PlainC]` 的代理无论传给 `types.resolve_bases` 还是 `types.new_class`，都抛 `TypeError` 且消息精确为 `'__mro_entries__ must return a tuple'`。而把重复基类 `(PlainA, PlainA)` 直接传给三参 `type('DupBase', ...)` 则在建类阶段抛 `TypeError`（消息 `'duplicate base class PlainA'`），再次说明重复检查属于后续元类职责。

第五行 `type_three_args_rejects_mro=true` 验证了构造入口边界与 MRO 检查时机。直接 `type('RawGA', (list[int],), {})` 和直接调用自定义元类 `TrackMeta('DirectMetaGA', (list[int],), {})` 都抛 `TypeError`，消息一字不差是 `"type() doesn't support MRO entry resolution; use types.new_class()"`——官方错误文本直接给出了正确替代函数。把违反父子顺序的 `(PlainA, PlainB)` 交给 `types.new_class('MroBad', ...)` 时，`resolve_bases` 先原样放行，进入建类阶段才抛 `TypeError`，精确消息为 `Cannot create a consistent method resolution order (MRO) for bases PlainA, PlainB`。这完整展示了「先占位解析，后元类校验 C3」的两段式流程。

第六、七行 `class_stmt_bases_orig_mro=true` 与 `class_proxy_orig_identity=true` 对照了 `class` 语句里两种基类写法留下的痕迹。`class MixD(list[int], PlainA)` 的 `__bases__` 是 `(list, PlainA)`，`__orig_bases__` 是 `(list[int], PlainA)`，`types.get_original_bases(MixD)` 与后者相等，`issubclass(MixD, list)` 为真，且 `MixD.__mro__[1:4]` 精确为 `(list, PlainA, object)`——MRO 里只有解析后的真实类，不含 `GenericAlias`。自定义代理 `proxy_inst` 一项扩两项时，`SubProxy.__bases__` 是 `(PlainB, PlainC)`，`SubProxy.__orig_bases__` 是单元素元组 `(proxy_inst,)` 且第 0 个元素就是原代理实例本身（`is` 成立），证明 `__orig_bases__` 记录的是展开前传入的原始对象。

第八行 `get_original_bases_own_dict_only=true` 是全篇最容易和普通属性访问混淆的实测结论。`class InheritSub(SubProxy): pass` 自身 `__dict__` 里没有 `'__orig_bases__'` 键（检查为假），但用普通点号访问 `InheritSub.__orig_bases__` 会沿 MRO 继承读到父类的值，所以 `InheritSub.__orig_bases__ == (proxy_inst,)` 为真。然而 `types.get_original_bases(InheritSub)` 返回的是 `(SubProxy,)`——即 `InheritSub.__bases__` 本身，它完全无视了继承来的父类 `__orig_bases__`！普通子类 `PlainB` 既没有 `__orig_bases__` 属性，`get_original_bases` 同样回退返回 `(PlainA,)`。写反射代码时绝不能把 `getattr(cls, '__orig_bases__')` 与这个 API 画等号。

第九行 `orig_bases_mutable_fallback=true` 进一步证明 `__orig_bases__` 不是什么只读计算属性或描述符，而只是建类流程按规则写进类字典的一个普通字符串键。对 `class MutOrig(list[int])` 初始读取得到 `(list[int],)`；手动执行赋值把它改成 `(PlainA, PlainB)` 后，`get_original_bases` 立刻返回新的 `(PlainA, PlainB)`；再执行 `del MutOrig.__orig_bases__` 删除该自有键后，函数回退返回 `MutOrig.__bases__`，也就是 `(list,)`。每一步都是按当前类自身字典动态读取，没有缓存旧结果。

第十行 `new_class_signature_defaults=true` 固定了函数签名与基础默认产物。`inspect.signature(types.new_class)` 的参数键顺序精确是 `['name', 'bases', 'kwds', 'exec_body']`，四个默认值标签分别为 `'EMPTY'`、`'()'`、`'None'`、`'None'`。`types.new_class('SimpleNC')` 建出的类 `__name__` 为 `'SimpleNC'`、`__bases__` 为 `(object,)`、`__qualname__` 为 `'SimpleNC'`、`__doc__` 为 `None`，且没有 `__orig_bases__`；尤其要注意 `__module__` 实测是 `'types'` 而不是调用方的 `'__main__'`，因为建类动作发生在 `types` 模块函数内部，跨模块搬运动态类做 pickle 或按模块查找时必须留意这一点。纯普通基类 `(PlainB, PlainC)` 走 `new_class` 也不会写入 `__orig_bases__`，`get_original_bases` 此时回退为 `__bases__`。

## 常见报错与排查对照

这张排查表聚焦 PEP 560 解析和 `types.new_class` 动态建类时最常见的报错与静默异常现象。表中覆盖了 `__mro_entries__` 返回值类型错误、三参 `type` 入口拒绝、C3 线性化冲突、实例内存布局冲突以及回调写法导致的属性丢失等场景。每行给出对应的实测报错标识、触发机理和可落地的修正方式，方便在框架开发或重构类构造逻辑时逐项对照。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `TypeError` 提示 `type() doesn't support MRO entry resolution` | 直接三参调用 `type()` 或自定义元类处理带 `__mro_entries__` 的基类，绕过了类语句的解析流程 | 改用 `types.new_class(name, bases, kwds, exec_body)` 建类，让辅助函数先调 `resolve_bases` |
| `TypeError` 提示 `'__mro_entries__ must return a tuple'` | 自定义代理的钩子返回了列表、生成器或单个类对象而不是元组 | 把返回值包成元组再返回，哪怕只替换一个类也写 `(Base,)` 而不是 `Base` |
| `exec_body` 里返回了属性字典但类上没有这些属性 | 误以为 `new_class` 会采用回调返回的 mapping 作为类命名空间；本机实测返回值被忽略 | 只在回调内原地写 `ns[key] = value` 并返回 `None`，不要返回字典替代 `ns` |
| `TypeError` 提示 `Cannot create a consistent method resolution order` | 展开后的基类顺序违反 C3 线性化，例如把父类 `PlainA` 排在子类 `PlainB` 前面 | 调整真实基类顺序使子类在前父类在后；先用 `resolve_bases` 看清展开后的元组顺序 |
| `TypeError` 提示 `duplicate base class` | 代理展开出的类与原序列里已有的类重复，或多个代理返回了同一个类 | 在自定义包装层去重并检查 `resolve_bases` 的输出元组；注意 `resolve_bases` 本身不会去重 |
| `TypeError` 提示 `multiple bases have instance lay-out conflict` | 把解析结果直接实例化时混入了多个不兼容的 C 内存布局基类，如 `list`、`str` 加普通 Python 类 | 设计基类时避免多重继承不兼容的内置 C 类型布局；不要把仅做拼接的解析结果盲目用于建类 |
| `getattr(cls, '__orig_bases__')` 读到父类原始基类 | 普通属性访问沿继承链查找，而子类自身字典并没有 `__orig_bases__` | 改用 `types.get_original_bases(cls)`，它只查类自身字典并在缺失时回退到 `cls.__bases__` |
| 动态类 `__module__` 是 `'types'` 或 `__init_subclass__` 拒收关键字 | 在 `types` 函数内部建类导致默认 `__module__` 落在 `'types'`；自定义元类把业务 kwargs 透传给 `type.__new__` | 建类后在 `exec_body` 或元类内显式设置所需 `__module__`；自定义元类 `__new__` 只向 `super().__new__` 传必要参数或受支持的类关键字 |

## 命名空间时点、关键字双阶段传递与元类协作

进阶脚本聚焦 `types.new_class` 内部流水线各阶段的精确交接顺序：命名空间从哪里来、何时放进 `__orig_bases__`、标准双下划线属性何时补齐、`kwds` 中的 `'metaclass'` 如何被剥离，以及自定义 `__prepare__` 预填的键如何流入 `exec_body`。同时补充了空元组返回代理（用于有条件地省略某个基类）、`resolve_bases` 对合法与非法 MRO 序列一视同仁的边界对照。

下面所有数字、布尔值和列表内容都来自进阶脚本中的硬断言，尤其注意「回调里看到的 `ns` 键集合」与「最终类 `__dict__` 里的键集合」是两个不同时点的快照，不能拿最终类的结果倒推回调时点已经存在 `__module__` 或 `__orig_bases__`。

```python
import types


class PlainA:
    pass


class PlainB(PlainA):
    pass


class PlainC(PlainA):
    pass


class CustomProxy:
    def __init__(self, tag, ret):
        self.tag = tag
        self._ret = ret
        self.received_bases = None

    def __repr__(self):
        return 'ProxyRepr(' + self.tag + ')'

    def __mro_entries__(self, bases):
        self.received_bases = tuple(bases)
        return self._ret


results = []

seen_arg_types = []


def eb_mutate(ns):
    seen_arg_types.append(type(ns).__name__)
    ns['from_eb_mutate'] = 111
    ns['shared_key'] = 'IN_PLACE'
    return None


nc_eb1 = types.new_class('EBMut', (PlainA,), {}, eb_mutate)
ok1 = (seen_arg_types == ['dict'] and nc_eb1.from_eb_mutate == 111 and nc_eb1.shared_key == 'IN_PLACE' and issubclass(nc_eb1, PlainA))
results.append(('exec_body_mutate_ns_dict', ok1))


def eb_return_map(ns):
    ns['only_in_ns'] = 'NS_VAL'
    return {'only_in_ret': 'RET_VAL', 'shared_key': 'RET_MAP_VAL'}


nc_eb2 = types.new_class('EBMap', (PlainA,), {}, eb_return_map)


def eb_bad_ret(ns):
    return 42


nc_eb_bad = types.new_class('EBBad', (), {}, eb_bad_ret)
non_dunder_bad = [k for k in nc_eb_bad.__dict__ if not k.startswith('__')]
ok2 = (nc_eb2.only_in_ns == 'NS_VAL' and not hasattr(nc_eb2, 'only_in_ret')
       and 'shared_key' not in nc_eb2.__dict__ and non_dunder_bad == [] and nc_eb_bad.__bases__ == (object,))
results.append(('exec_body_return_map_ignored', ok2))

eb_snap = {}


def eb_observe(ns):
    eb_snap['has_module'] = '__module__' in ns
    eb_snap['has_orig'] = '__orig_bases__' in ns
    eb_snap['custom_keys'] = sorted(k for k in ns if not k.startswith('__'))
    ns['custom_x'] = 5
    return None


nc_eb3 = types.new_class('EBObs', (list[int], PlainA), {}, eb_observe)
ok3 = (eb_snap == {'has_module': False, 'has_orig': False, 'custom_keys': []}
       and nc_eb3.__bases__ == (list, PlainA) and nc_eb3.custom_x == 5
       and nc_eb3.__orig_bases__ == (list[int], PlainA) and types.get_original_bases(nc_eb3) == (list[int], PlainA))
results.append(('exec_body_timing_clean_ns', ok3))

mod_in_new_plain = []
mod_in_new_ga = []


class TrackMeta2(type):
    def __new__(mcls, name, bases, ns, **kwds):
        rec = ('__module__' in ns, '__orig_bases__' in ns, '__qualname__' in ns,
               sorted(k for k in ns if not k.startswith('__')))
        if name == 'TMPlain':
            mod_in_new_plain.append(rec)
        else:
            mod_in_new_ga.append(rec)
        return super().__new__(mcls, name, bases, ns)


nc_tm_plain = types.new_class('TMPlain', (PlainA,), {'metaclass': TrackMeta2}, lambda ns: ns.update(custom_x=5))
nc_tm_ga = types.new_class('TMGA', (list[int], PlainA), {'metaclass': TrackMeta2}, lambda ns: ns.update(custom_x=6))
ok4 = (mod_in_new_plain == [(False, False, False, ['custom_x'])]
       and mod_in_new_ga == [(False, True, False, ['custom_x'])]
       and nc_tm_plain.__qualname__ == 'TMPlain' and nc_tm_plain.custom_x == 5
       and not hasattr(nc_tm_plain, '__orig_bases__')
       and nc_tm_ga.__orig_bases__ == (list[int], PlainA))
results.append(('metaclass_new_ns_timing', ok4))

prep_seen = []
new_seen = []
ns_type_seen = []


class TrackMeta(type):
    @classmethod
    def __prepare__(mcls, name, bases, **kwds):
        prep_seen.append((name, tuple(bases), dict(kwds)))
        d = super().__prepare__(name, bases, **kwds)
        ns_type_seen.append(type(d).__name__)
        return d

    def __new__(mcls, name, bases, ns, **kwds):
        new_seen.append((name, tuple(bases), dict(kwds), 'in_prepare_dict' in ns, '__orig_bases__' in ns))
        d = dict(ns)
        d['captured_custom_kw'] = kwds.get('custom_flag', 'MISSING')
        return super().__new__(mcls, name, bases, d)


nc_tm = types.new_class(
    'TMClass',
    (list[int], PlainA),
    {'metaclass': TrackMeta, 'custom_flag': 'KW_SENT'},
    lambda ns: ns.update(in_prepare_dict='YES_IN_NS'),
)
ok5 = (prep_seen == [('TMClass', (list, PlainA), {'custom_flag': 'KW_SENT'})]
       and new_seen == [('TMClass', (list, PlainA), {'custom_flag': 'KW_SENT'}, True, True)]
       and ns_type_seen == ['dict'] and nc_tm.captured_custom_kw == 'KW_SENT'
       and type(nc_tm).__name__ == 'TrackMeta' and type(nc_tm) is TrackMeta
       and nc_tm.__bases__ == (list, PlainA) and nc_tm.__orig_bases__ == (list[int], PlainA))


class DirectGA(list[int], PlainA, metaclass=type):
    pass


ok5 = ok5 and (DirectGA.__bases__ == (list, PlainA) and DirectGA.__orig_bases__ == (list[int], PlainA) and 'metaclass' not in DirectGA.__dict__)
results.append(('kwds_metaclass_stripped_dual_pass', ok5))

cp_mix = CustomProxy('mix', (PlainB, PlainC))
r_mix = types.resolve_bases((PlainA, cp_mix, 42))
cp_empty = CustomProxy('empty', ())
r_empty = types.resolve_bases((PlainA, cp_empty, PlainB))
ok6 = (r_mix == (PlainA, PlainB, PlainC, 42) and cp_mix.received_bases == (PlainA, cp_mix, 42)
       and r_empty == (PlainA, PlainB) and type(r_empty) is tuple)
results.append(('mro_entries_context_and_empty_ret', ok6))

proxy_new = CustomProxy('ncp', (PlainB, PlainC))
nc_proxy = types.new_class('NCProxy', (proxy_new,))
nc_a = types.new_class('SameD', (), {}, None)
nc_b = types.new_class('SameD', (), None, None)
keys_a = sorted(k for k in nc_a.__dict__ if not k.startswith('__'))
keys_b = sorted(k for k in nc_b.__dict__ if not k.startswith('__'))
ok7 = (nc_proxy.__bases__ == (PlainB, PlainC) and nc_proxy.__orig_bases__ == (proxy_new,)
       and types.get_original_bases(nc_proxy) == (proxy_new,)
       and nc_a.__bases__ == (object,) and nc_b.__bases__ == (object,) and keys_a == [] and keys_b == [])
results.append(('new_class_proxy_and_kw_defaults', ok7))

plain_tup = (PlainA, PlainB)
r_plain_tup = types.resolve_bases(plain_tup)
try:
    type('DupB2', (PlainB, PlainB), {})
    dup2_err = None
except TypeError as e:
    dup2_err = (type(e).__name__, str(e))
try:
    types.new_class('MroBad2', (PlainA, PlainB))
    mro2_err = None
except TypeError as e:
    mro2_err = (type(e).__name__, 'Cannot create a consistent method resolution order' in str(e))
ok8 = (r_plain_tup is plain_tup and dup2_err == ('TypeError', 'duplicate base class PlainB')
       and mro2_err is not None and mro2_err[0] == 'TypeError' and mro2_err[1] is True)
results.append(('mro_consistency_deferred_check', ok8))

cp_combo = CustomProxy('combo', (PlainB, PlainC))
r_combo = types.resolve_bases((list[int], cp_combo, str))
nc_combo = types.new_class('ComboC', (cp_combo,))
ok9 = (r_combo == (list, PlainB, PlainC, str) and type(r_combo) is tuple and all(isinstance(x, type) for x in r_combo)
       and nc_combo.__bases__ == (PlainB, PlainC) and types.get_original_bases(nc_combo) == (cp_combo,))
results.append(('resolve_one_pass_mix_custom_ga', ok9))


class RichMeta(type):
    @classmethod
    def __prepare__(mcls, name, bases, **kwds):
        return {'from_prepare': kwds.get('tag', 'NONE')}

    def __new__(mcls, name, bases, ns, **kwds):
        return super().__new__(mcls, name, bases, ns)


def eb_rich(ns):
    ns['after_eb'] = ns.get('from_prepare', 'MISSING') + '_PLUS_EB'
    return {'after_eb': 'SHOULD_BE_IGNORED'}


nc_rich = types.new_class('RichNC', (PlainA,), {'metaclass': RichMeta, 'tag': 'T1'}, eb_rich)
ok10 = (type(nc_rich) is RichMeta and nc_rich.after_eb == 'T1_PLUS_EB'
        and '__orig_bases__' not in nc_rich.__dict__ and types.get_original_bases(nc_rich) == (PlainA,))
results.append(('custom_prepare_dict_and_exec_body', ok10))

assert len(results) == 10 and len({k for k, _ in results}) == 10 and all(v is True for _, v in results), results
import sys
sys.stdout.write(''.join(k + '=true\n' for k, _ in results))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
exec_body_mutate_ns_dict=true
exec_body_return_map_ignored=true
exec_body_timing_clean_ns=true
metaclass_new_ns_timing=true
kwds_metaclass_stripped_dual_pass=true
mro_entries_context_and_empty_ret=true
new_class_proxy_and_kw_defaults=true
mro_consistency_deferred_check=true
resolve_one_pass_mix_custom_ga=true
custom_prepare_dict_and_exec_body=true
```

第一、二行 `exec_body_mutate_ns_dict=true` 与 `exec_body_return_map_ignored=true` 构成了最硬的正反对照。在正确写法中，`exec_body` 收到的参数 `type(ns).__name__` 是 `'dict'`，原地写入 `from_eb_mutate = 111` 和 `shared_key = 'IN_PLACE'` 并返回 `None` 后，类属性全部按值生效且正常继承 `PlainA`。而在对照写法里，回调既改了 `ns['only_in_ns'] = 'NS_VAL'`，又返回了含 `only_in_ret` 和 `shared_key` 的字典：最终类只有 `only_in_ns` 存活，返回字典里的两个键一个都没进类 `__dict__`；返回整数 `42` 时也正常建出继承 `(object,)` 的类，非双下划线自有键列表为 `[]`。这证明 `types.new_class` 对 `exec_body` 返回值采取的是完全丢弃策略，不校验可映射性、不合并也不替换。

第三行 `exec_body_timing_clean_ns=true` 固定了默认路径下 `exec_body` 执行瞬间的命名空间快照。在 `types.new_class('EBObs', (list[int], PlainA), {}, eb_observe)` 中，`eb_observe` 刚被调用时观察到三个事实：`'__module__' in ns` 为假、`'__orig_bases__' in ns` 也为假、去掉双下划线键后的自定义键列表是 `[]`。回调里写入的 `custom_x = 5` 随后保留到了最终类上；建出的类 `__bases__` 为 `(list, PlainA)`，同时 `__orig_bases__` 与 `get_original_bases` 都等于原始 `(list[int], PlainA)`。也就是说 `__orig_bases__` 不是 `exec_body` 写入的，而是在它之后由建类辅助流程补进去的。

第四行 `metaclass_new_ns_timing=true` 把镜头再往后推到元类 `__new__` 入口。对纯普通基类 `(PlainA,)` 建类时，`TrackMeta2.__new__` 里检查得到的元组精确为 `(False, False, False, ['custom_x'])`——`__module__`、`__orig_bases__`、`__qualname__` 三个键此刻都还没放进 `ns`，只有 `exec_body` 写进去的 `custom_x` 在。而对含 PEP 560 展开的基类 `(list[int], PlainA)`，同一元类 `__new__` 看到的元组变成 `(False, True, False, ['custom_x'])`：只有 `'__orig_bases__'` 已经为真，其余两个仍待后续建类阶段补齐。最终类上 `__qualname__` 分别是 `'TMPlain'` 和对应名称，纯普通基类那个类仍然没有 `__orig_bases__`，而 `list[int]` 建出的类 `__orig_bases__` 等于 `(list[int], PlainA)`。整条时序因此非常清楚：先 `resolve_bases`，再 `__prepare__`，再 `exec_body`，随后仅在发生 PEP 560 展开时补 `__orig_bases__`，然后调元类建类并补齐标准属性。

第五行 `kwds_metaclass_stripped_dual_pass=true` 把 `kwds` 的双阶段流向钉死了。传入 `{'metaclass': TrackMeta, 'custom_flag': 'KW_SENT'}` 时，`'metaclass'` 键被单独取出用于选定元类，最终 `type(nc_tm) is TrackMeta` 且类型名 `'TrackMeta'`；在传给 `__prepare__` 的 kwargs 和传给 `__new__` 的 kwargs 里，`'metaclass'` 都已消失，两处记录到的 kwargs 字典精确只有 `{'custom_flag': 'KW_SENT'}`。两处收到的 `bases` 参数也都已经是解析后的真实基类元组 `(list, PlainA)` 而非 `(list[int], PlainA)`，`__prepare__` 返回的命名空间类型是 `'dict'`，`__new__` 里同时看到了 `exec_body` 写入的标记和已补入的 `__orig_bases__`。脚本还对照了 `class DirectGA(list[int], PlainA, metaclass=type): pass`，普通 `class` 语句里的 `'metaclass'` 同样不会作为键留在 `__dict__` 中，其 `__bases__` 和 `__orig_bases__` 与不带 `metaclass` 的写法一致。

第六行 `mro_entries_context_and_empty_ret=true` 展示了钩子的两个实用技巧。`cp_mix` 返回 `(PlainB, PlainC)` 放在 `(PlainA, cp_mix, 42)` 中时，输出为 `(PlainA, PlainB, PlainC, 42)`——代理项在原位置被原位替换展开，前后的普通项和非类型项保持相对位置不动，同时 `received_bases` 仍等于完整原始输入 `(PlainA, cp_mix, 42)`，钩子可以据此判断兄弟基类上下文。另一个代理 `cp_empty` 返回空元组 `()` 时，`resolve_bases((PlainA, cp_empty, PlainB))` 得到 `(PlainA, PlainB)` 且类型为 `tuple`：返回空元组可以把占位项从基类列表里彻底抹掉。这个特性非常适合写「满足某条件才插入某个 mixin 基类」的动态声明对象，返回 `()` 表示不注入，返回 `(Mixin,)` 表示注入，无需调用方手工删列表元素。

第七行 `new_class_proxy_and_kw_defaults=true` 验证了自定义代理走 `new_class` 时的记录保留以及参数默认值等价性。把 `(proxy_new,)` 传给 `types.new_class('NCProxy', ...)` 后，类 `__bases__` 是 `(PlainB, PlainC)`，`__orig_bases__` 是 `(proxy_new,)`，`get_original_bases` 也返回原代理元组。而在默认参数侧，`types.new_class('SameD', (), {}, None)` 与 `types.new_class('SameD', (), None, None)` 建出的两个类 `__bases__` 都是 `(object,)`，非双下划线自有键列表都为空——`kwds` 传空字典或 `None`、`exec_body` 传 `None` 都被等价处理，默认继承 `object` 的行为稳定一致。

第八行 `mro_consistency_deferred_check=true` 再次强化职责分界：对纯普通类元组 `(PlainA, PlainB)` 调用 `resolve_bases` 时，虽然这个顺序对建类来说是父类在子类前的非法 MRO，函数依然原样返回同一个元组对象（`r_plain_tup is plain_tup` 为真），不抛任何错误。随后 `type('DupB2', (PlainB, PlainB), {})` 在建类时抛 `TypeError: duplicate base class PlainB`，`types.new_class('MroBad2', (PlainA, PlainB))` 抛出的 `TypeError` 消息也包含 `'Cannot create a consistent method resolution order'`。第九行 `resolve_one_pass_mix_custom_ga=true` 则验证了混合输入 `(list[int], cp_combo, str)` 的单次拼接结果精确为 `(list, PlainB, PlainC, str)`、元素全部满足 `isinstance(x, type)`；但把这类含多个 C 布局类型的混合基类直接交给 `new_class` 建类时，底层还会做实例内存布局兼容性检查（本机调试混合 C 布局时实测遇到 `TypeError: multiple bases have instance lay-out conflict`），再次说明 `resolve_bases` 的成功绝不等于多重继承类一定能建出来。

最后一行 `custom_prepare_dict_and_exec_body=true` 补上了 `__prepare__` 自定义命名空间这一环。`RichMeta.__prepare__` 返回预置了 `'from_prepare': 'T1'` 的普通字典，随后 `exec_body` 收到的 `ns` 里就能读到 `from_prepare` 并写入 `'after_eb' = 'T1_PLUS_EB'`；即使 `exec_body` 最后 `return {'after_eb': 'SHOULD_BE_IGNORED'}`，最终类上的值仍是原地改出的 `'T1_PLUS_EB'` 而不是返回字典里的字符串。这说明 `exec_body` 拿到的 `ns` 并非被强制清空的新字典，而是元类 `__prepare__` 产出的那份命名空间本身——前面默认 `__prepare__` 路径下看到空字典，只是因为默认 `type.__prepare__` 返回的是空字典。同时这个纯普通基类示例再次确认最终类没有 `__orig_bases__`，`type(nc_rich)` 正是 `RichMeta`，`get_original_bases` 回退为 `(PlainA,)`。

## 注意事项与适用边界

- Python 3.13.10 实测 `new_class` 会忽略 `exec_body` 返回值，返回字典也不报错却静默丢属性；属性与函数都必须原地写进 `ns`。
- `types.get_original_bases(cls)` 只读 `cls` 自有字典的 `__orig_bases__`，缺失时回退 `cls.__bases__`，不会像 `getattr` 那样沿继承链读父类值。
- `resolve_bases` 只做单次展开拼接，不递归展开内层代理、不去重也不查 MRO；嵌套代理返回的占位符需要自己处理。
- 额外 `kwds` 会同时传给 `__prepare__` 和元类调用；自定义元类 `__new__` 若把业务 `kwds` 透传给 `type.__new__`，需留意 `__init_subclass__` 参数报错。

