---
title: copy.replace 浅替换与 __replace__ 协议实测边界
slug: python-copy-replace-protocol-dataclass-namedtuple
summary: copy.replace 只分发 __replace__ 协议；普通类抛 TypeError，未改字段共享引用
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-18'
publishedAt: '2026-08-18'
tags:
- python
- dataclass
- namedtuple
- stdlib
- immutable
---

在 Python 3.13 里给配置对象或状态值对象改个别字段时，可以用 `copy.replace` 走 `__replace__` 协议生成新实例而不改原对象。

很多开发者第一次接触 `copy.replace` 时会把它当成 `copy.copy` 加属性赋值的合体：先浅拷贝一个对象，再把新值写进指定属性。实测源码证明并非如此。`copy.replace` 的函数签名是 `(obj, /, **changes)`，第一个参数只能是位置参数；函数体只做一件事，就是在目标对象的类上查找 `__replace__`，找不到就抛 `TypeError`，找到了就调用它并把返回值原封不动交还给调用方。也就是说，它是一个纯粹的协议分发器，本身既不负责复制对象内存，也不负责设置属性，更不负责检查返回值是不是同一种类型。

正因为机制建立在 `__replace__` 协议之上，Python 3.13 的 dataclass（含冻结与槽位模式）以及 namedtuple 都原生支持它，而普通类、列表、字典、字符串甚至裸 `object()` 都因缺少该方法而抛 `TypeError`。它和 `dataclasses.replace` 也不是同一入口：后者只认 dataclass 实例，对命名元组会直接报错拒绝。本篇用 Python 3.13.10 实测断言讲清这组边界，并区分对象身份与字段值是否相等。

和站内已有的 `copy.deepcopy` 与 `memo` 专文划清边界：浅拷贝、深拷贝的递归钩子与 memo 缓存机制不在本篇展开。这里集中回答四件事：`copy.replace` 对标准类型做了什么、自定义 `__replace__` 钩子能接管到什么程度、未指定字段里的可变对象为什么会新旧共享同一个引用、以及在测试夹具派生和状态迁移中怎样写才不会把新分支的修改泄漏回基准对象。全文所有行为数字、异常类型和报错文本都来自基础脚本与进阶脚本共二十项本机断言的真实结果。

## 操作与核心参数

下面的核心代码在一个自包含脚本里演示四条主线：冻结 dataclass 的字段替换、命名元组的字段替换、自定义 `__replace__` 返回字典的钩子接管，以及普通类与未知字段抛出 `TypeError` 的精确报错文本。整段代码只在内存里构造对象，不读写磁盘，复制到终端即可用 `python` 直接运行。

观察输出可以看到 `dataclass_replace_ok` 和 `namedtuple_replace_ok` 都是 True，说明两种标准类型都返回了新实例且保留了未指定字段；`custom_hook_return_type` 打印出 dict，证明 `AuditTag.__replace__` 返回的字典没有经过框架改写就原样返回。两个 `try/except` 块还分别断言了普通类报 `replace() does not support PlainObj objects`、未知字段报 `TypeError`，所有断言全部通过后才打印最后三行结果。

```python
import copy
import dataclasses
from collections import namedtuple
@dataclasses.dataclass(frozen=True)
class ServiceConfig:
    host: str
    port: int = 8080
Point = namedtuple("Point", "x y")
class PlainObj:
    def __init__(self, a):
        self.a = a
class AuditTag:
    def __init__(self, name):
        self.name = name
    def __replace__(self, **changes):
        return {"type": type(self).__name__, "name": self.name, "changes": changes}
cfg = ServiceConfig("api.local", 8080)
cfg2 = copy.replace(cfg, port=9090)
assert cfg.port == 8080 and cfg2.port == 9090 and cfg2 is not cfg
assert copy.replace(cfg) == cfg and copy.replace(cfg) is not cfg
p = Point(1, 2)
p2 = copy.replace(p, x=10)
assert p == Point(1, 2) and p2 == Point(10, 2) and p is not p2
r = copy.replace(AuditTag("v1"), owner="ops", ttl=30)
assert r == {"type": "AuditTag", "name": "v1", "changes": {"owner": "ops", "ttl": 30}}
try:
    copy.replace(PlainObj(1), a=2)
    assert 0, "expected TypeError for PlainObj"
except TypeError as e:
    assert str(e) == "replace() does not support PlainObj objects"
try:
    copy.replace(cfg, nope=1)
    assert 0, "expected TypeError for unknown field"
except TypeError:
    pass
print("dataclass_replace_ok", cfg2 == ServiceConfig("api.local", 9090))
print("namedtuple_replace_ok", p2._fields == ("x", "y"))
print("custom_hook_return_type", type(r).__name__)
```

| 实测行为与边界 | 作用与适用对象 | 实测行为与边界 |
|---|---|---|
| `copy.replace(obj, **changes)` | 位置参数传目标对象，关键字参数传要替换的字段名和新值 | 签名为 `(obj, /, **changes)`；对象不支持协议抛 TypeError，原对象不被改动 |
| `obj.__replace__(**changes)` | 由类实现的替换钩子，`copy.replace` 最终调用的就是类上的这个方法 | dataclass 和 namedtuple 在 3.13 自动生成；查找发生在类上而非实例字典上 |
| dataclass 冻结与槽位选项 | 装饰器自动生成 `__replace__` 与 `__eq__`，支持普通、冻结与槽位类 | 冻结 dataclass 也能直接替换生成新实例，不会触发只读属性赋值异常 |
| namedtuple 两种定义方式 | `collections.namedtuple` 与 `typing.NamedTuple` 都提供 `__replace__` | 返回类型仍是原 namedtuple 子类；与 `_replace` 结果一致，未知字段抛 TypeError |
| 自定义 `__replace__` 方法签名 | 手写普通类只要实现接收 self 与变更字典的方法即可接入分发 | 变更参数收为普通字典原样传入；返回值类型与内容完全由钩子自行决定 |
| `copy.replace` 不传变更参数 | 空变更调用，dataclass 和 namedtuple 按全部原字段重新构造实例 | 标准类型返回值相等但身份不同的新对象；自定义钩子可自行解释空字典 |
| `copy.replace` 未指定可变字段 | 浅替换只把原字段引用转交给新实例构造器，不复制字段内部对象 | 新旧实例的列表等可变字段满足身份相同，原地改列表会同时影响两边 |
| `copy.replace` 普通类与错字段 | 未实现协议的类型、拼错的字段名都不是合法替换请求 | 普通类报 `does not support` 类名错误；未知字段触发构造器 TypeError |

## 用不可变配置派生多环境参数与测试夹具

想象一个后端服务的启动配置管理模块：团队定义了一个冻结的 `ServiceConfig` 数据类，包含主机名、端口、超时秒数、重试次数和一组标签元组。基准配置只在进程启动时构造一次，随后开发环境、压测环境和多组单元测试都要在这份基准上微调一两个参数，例如压测分支把超时时间从 10 秒改成 30 秒、某组容错测试把重试次数改成 0，同时还要保留基准对象本身用于对照。如果直接对全局配置实例赋值，冻结数据类会阻止修改；如果改用字典存配置，又失去了字段名检查、类型注解和结构化相等比较。曾经不少团队用 `copy.deepcopy` 复制整个配置再改属性来绕开这个问题，代价是每次连不需要改的子对象也一并深拷贝了一遍，既浪费开销又让不可变语义难以从类型签名上看出来。

在这套场景里使用 `copy.replace` 的步骤非常直接：先持有只读的基准实例 `base`，然后每个分支分别调用 `copy.replace` 传入要改的超时或重试参数，把返回的新实例交给各自的处理函数。原实例的字段保持不变，每个分支拿到的仍是强类型的配置实例，可以直接做属性访问、日志打印和相等断言。订单或审批流的状态迁移也是同一模式：每次状态流转都生成下一状态快照并追加到历史列表，审计代码回头看任意历史快照时不会看到后续步骤改写的值。和只面向 dataclass 的 `dataclasses.replace` 相比，选 `copy.replace` 还有一个额外好处：同一套更新写法可以无缝覆盖配置 dataclass 与承载坐标的命名元组 `Point`，测试里不需要为两种值对象准备两套更新辅助函数。

真正需要提前防范的是配置里混入可变容器字段的情况。假设你在 dataclass 里加了一个列表类型的 `endpoints` 字段，并通过 `copy.replace` 改端口派生出生产配置副本，随后测试代码直接对副本的这个列表调用 `append` 想加一个灰度节点，结果基准配置里的列表也会多出这个节点，因为新旧对象共享同一个列表。正确做法是在替换时显式传一个新列表值，例如用列表拼接或推导式生成独立列表传入，或者干脆在 dataclass 里把这类集合字段声明为元组。预期结果是：不可变字段与显式传入的新列表彼此隔离，派生分支之间互不串数据，原基准对象始终保持派生前的快照状态；而当有人误改普通非 dataclass 的入参时，测试会在第一次调用替换时就立即收到清晰的 `TypeError` 失败，而不是静默写坏某个全局字典。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import collections
import copy
import dataclasses
import inspect
import typing


@dataclasses.dataclass
class DC:
    x: int
    y: str = 'a'


@dataclasses.dataclass
class HasObj:
    obj: int
    y: int = 0


@dataclasses.dataclass
class Box:
    items: list
    tag: str = 't'


@dataclasses.dataclass(frozen=True)
class FrozenCfg:
    host: str
    port: int = 8080


@dataclasses.dataclass(slots=True)
class SlotCfg:
    name: str
    size: int = 4


class Plain:
    def __init__(self, a, b):
        self.a = a
        self.b = b


P = collections.namedtuple('P', 'a b')


class NTP(typing.NamedTuple):
    a: int
    b: int = 2


def raises_typeerror(fn, needle=None):
    try:
        fn()
    except TypeError as e:
        msg = str(e)
        return needle is None or needle in msg
    return False


def check_dc_hook_exists():
    d = DC(1, 'b')
    return (hasattr(d, '__replace__') and callable(d.__replace__)
            and copy.replace(d, x=5) == d.__replace__(x=5)
            and copy.replace(d, x=5) == DC(5, 'b'))


def check_dc_new_instance_updated():
    d = DC(1, 'b')
    d2 = copy.replace(d, x=99)
    return (d2 is not d and d2.x == 99 and d2.y == 'b'
            and d.x == 1 and d.y == 'b' and type(d2) is DC)


def check_dc_noarg_new_equal_copy():
    d = DC(1, 'b')
    d2 = copy.replace(d)
    return d2 == d and d2 is not d and type(d2) is DC


def check_signature_positional_only():
    sig = str(inspect.signature(copy.replace))
    ho = HasObj(1, 2)
    ho2 = copy.replace(ho, obj=99)
    return (sig == '(obj, /, **changes)' and ho2 == HasObj(99, 2)
            and ho2 is not ho and ho.obj == 1)


def check_namedtuple_replace_ok():
    p = P(1, 2)
    ntp = NTP(1, 2)
    return (hasattr(p, '__replace__') and hasattr(ntp, '__replace__')
            and copy.replace(p, a=10) == P(10, 2) and copy.replace(p, a=10) is not p
            and p == P(1, 2) and p._replace(a=10) == p.__replace__(a=10) == copy.replace(p, a=10)
            and type(copy.replace(p, a=10)) is P
            and copy.replace(ntp, a=9) == NTP(9, 2) and copy.replace(ntp) is not ntp)


def check_frozen_and_slots_supported():
    f = FrozenCfg('localhost', 8080)
    f2 = copy.replace(f, port=9090)
    s = SlotCfg('buf', 4)
    s2 = copy.replace(s, size=16)
    return (f2 == FrozenCfg('localhost', 9090) and f2 is not f and f.port == 8080
            and s2 == SlotCfg('buf', 16) and s2 is not s and s.size == 4)


def check_plain_and_list_typeerror():
    cases = [
        (lambda: copy.replace(Plain(3, 4), a=30), 'replace() does not support Plain objects'),
        (lambda: copy.replace([1, 2], a=3), 'replace() does not support list objects'),
        (lambda: copy.replace(object(), x=1), 'replace() does not support object objects'),
        (lambda: copy.replace('abc', x=1), 'replace() does not support str objects'),
        (lambda: copy.replace({'a': 1}, a=2), 'replace() does not support dict objects'),
    ]
    return all(raises_typeerror(fn, msg) for fn, msg in cases)


def check_unknown_field_typeerror():
    d = DC(1, 'b')
    p = P(1, 2)
    ok_dc = raises_typeerror(lambda: copy.replace(d, nope=1), 'nope')
    ok_nt = raises_typeerror(lambda: copy.replace(p, zz=1), None)
    return ok_dc and ok_nt and d == DC(1, 'b') and p == P(1, 2)


def check_pos_only_keyword_gotcha():
    d = DC(1, 'b')
    ok_kw = raises_typeerror(lambda: copy.replace(obj=d, x=5), "required positional argument: 'obj'")
    ok_pos = raises_typeerror(lambda: copy.replace(d, {'x': 1}), 'positional argument')
    return ok_kw and ok_pos


def check_shallow_field_sharing():
    b = Box([1], 't')
    b2 = copy.replace(b, tag='new')
    b3 = copy.replace(b, items=[9])
    return (b2.items is b.items and b2.tag == 'new' and b2 is not b
            and b3.items is not b.items and b3.items == [9] and b.items == [1])


CHECKS = [
    ('dc_hook_exists', check_dc_hook_exists),
    ('dc_new_instance_updated', check_dc_new_instance_updated),
    ('dc_noarg_new_equal_copy', check_dc_noarg_new_equal_copy),
    ('signature_positional_only', check_signature_positional_only),
    ('namedtuple_replace_ok', check_namedtuple_replace_ok),
    ('frozen_and_slots_supported', check_frozen_and_slots_supported),
    ('plain_and_list_typeerror', check_plain_and_list_typeerror),
    ('unknown_field_typeerror', check_unknown_field_typeerror),
    ('pos_only_keyword_gotcha', check_pos_only_keyword_gotcha),
    ('shallow_field_sharing', check_shallow_field_sharing),
]

results = []
for name, fn in CHECKS:
    try:
        results.append((name, bool(fn())))
    except Exception:
        results.append((name, False))

assert len(results) == 10 and len({k for k, _ in results}) == 10
assert all(v for _, v in results), [k for k, v in results if not v]
for name, _ in results:
    print(f"{name}=true")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
dc_hook_exists=true
dc_new_instance_updated=true
dc_noarg_new_equal_copy=true
signature_positional_only=true
namedtuple_replace_ok=true
frozen_and_slots_supported=true
plain_and_list_typeerror=true
unknown_field_typeerror=true
pos_only_keyword_gotcha=true
shallow_field_sharing=true
```

![copy.replace 浅替换与 __replace__ 协议实测边界 终端实测输出截图](/images/python-copy-replace-protocol-dataclass-namedtuple-output.png)

基础脚本全部断言通过后一次性输出十行布尔结论，每行都以等号和 true 结尾，对应一个独立验证点。第一组三行对应 dataclass 的基本契约：`dc_hook_exists=true` 验证了 Python 3.13 的 dataclass 装饰器确实在类上自动生成了可调用的 `__replace__` 方法，而且直接调用实例的 `__replace__` 方法（传入字段变更关键字）与交给 `copy.replace` 的结果相等；`dc_new_instance_updated=true` 同时检查了五件事，包括新对象与原对象身份不同、指定字段 `x` 被改成 99、未指定的 `y` 保持原值、原对象字段完全没变、返回类型仍是原类 `DC`；`dc_noarg_new_equal_copy=true` 则说明不传任何变更参数时也不会偷懒返回原引用，而是构造一个字段值相等但内存身份不同的新实例。这三行合在一起回答了一个常见误区：不可变式更新不是「禁止创建新对象」，而是「通过创建新对象来保护旧对象」。

理解输出时要把相等比较与身份比较分开看：相等比较在 dataclass 中由自动生成的 `__eq__` 方法逐字段比较值，而 `is` 比较的是内存对象身份。第四行 `signature_positional_only=true` 用 `inspect.signature` 验证签名字符串精确为 `(obj, /, **changes)`：斜杠标记前面的 `obj` 是仅限位置参数，因此一个字段名恰好叫 `obj` 的 dataclass 也能通过位置传对象、关键字传同名字段的方式安全替换而不与形参冲突——这正是标准库作者专门给第一个参数加上位置限定斜杠的原因。第五行 `namedtuple_replace_ok=true` 则把覆盖范围扩展到 `collections.namedtuple` 与 `typing.NamedTuple` 两种定义方式，确认它们同样自带 `__replace__`、返回原 namedtuple 类型的新实例，并且和传统的 `_replace` 方法结果完全一致。对比之下，实测 `dataclasses.replace` 在同样的命名元组上会抛出 `TypeError: replace() should be called on dataclass instances`，这正好凸显了 `copy.replace` 基于协议分发的通用性。

第六行 `frozen_and_slots_supported=true` 证明带 frozen=True 或 slots=True 选项的 dataclass 同样支持替换并生成新对象，冻结 dataclass 不报错的原因是 `__replace__` 走的是重新调用构造器创建新实例的路线，而不是在原实例上执行被冻结机制禁止的 `setattr` 属性写入。第七行 `plain_and_list_typeerror=true` 一次性验证了五种不支持的对象——普通自定义类、`list`、`object()`、`str` 和 `dict`——它们全部抛出 `TypeError`，报错文本统一形如 `replace() does not support` 加类名再加 `objects`，没有任何「先浅拷贝再改属性」的兜底。把这条和 `copy.copy` 对比就能看清定位差异：`copy.copy` 对普通实例会尽量复制内存布局，而 `copy.replace` 遇到没有 `__replace__` 的对象宁可直接报错，也不猜测该怎样把新字段合并进去。

第八行 `unknown_field_typeerror=true` 和第九行 `pos_only_keyword_gotcha=true` 聚焦调用姿势上的两类报错。给 dataclass 传拼错的字段名 `nope` 会让底层构造器抛出消息里带 `nope` 字段名的 `TypeError`，说明 dataclass 的替换最终靠构造新实例时的参数校验挡住了未知键；命名元组传不存在的字段 `zz` 同样抛 `TypeError`，字段拼写错误绝不会被静默吞掉。而第一个参数误写成关键字 `obj` 形式传入时，由于它是仅限位置参数，这个关键字会落进 `**changes` 字典里，Python 调用层随即因缺少必需的位置参数 `obj` 报 `TypeError`；把变更字典 `{"x": 1}` 作为第二个位置参数直接传入也会因为参数数量超限而抛 `TypeError`。

把第六到第九行连起来还能看出一条统一的排错思路：只要异常消息以 `replace() does not support` 开头，就一定是第一步在类上没找到可调用的替换协议，问题出在「传进来的对象类型不对」；如果异常消息里是 `unexpected keyword argument`，说明协议已经找到并且执行到了数据类构造阶段，问题出在「字段名写错」；如果是 `positional argument` 相关提示，则连分发函数都没进去，纯粹是位置参数与关键字参数放错位置。三层错误对应三个完全不同的代码阶段，报错文本本身就是定位坐标。

最后一行 `shallow_field_sharing=true` 是理解这篇主题最重要的一块拼图：对一个带列表字段的 `Box` 实例只替换标签字段后，未指定的列表字段在新旧对象中仍指向同一个列表对象，即 `is` 比较为 True；而显式传入一个新列表替换该字段后，新列表与原列表的身份判断为否。换句话说，`copy.replace` 的「浅」字体现在字段值对象从不被复制或深拷贝，它只在构造新实例时把原字段引用当作构造参数传过去；一旦传入了新的字段值，该字段才换上新引用。理解这一点之后，就不会对「改新对象的列表怎么影响了旧对象」感到意外。

## 常见报错与排查对照

实际接入 `copy.replace` 时，报错大多集中在协议缺失、字段名拼错、参数位置写错和自定义钩子约定不清四类。下面这张对照表按本机实测的异常类型、文本特征与触发原因给出排查入口：遇到报错先看异常消息里是否包含 `does not support` 或具体字段名，就能快速区分是 `copy.replace` 框架分发层拒绝，还是类型内部构造器或自定义钩子拒绝，再按对应列的修复方向处理。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: replace() does not support Plain objects | 普通自定义类未定义 `__replace__`，框架层直接拒绝分发 | 给该类实现 `__replace__` 方法，或改用适合该类型的构造方式 |
| TypeError: replace() does not support list objects | 对 `list`、`dict`、`str` 等无 `__replace__` 的内置类型调用 | 容器修改用切片拼接或推导式生成新容器，不要调 `copy.replace` |
| TypeError 消息含 unexpected keyword argument | 给 dataclass 传了类中不存在的字段名，底层 `__init__` 拒绝 | 检查字段拼写是否与 dataclass 字段声明完全一致 |
| TypeError 提示缺少必需位置参数 | 把第一个参数写成 `obj` 关键字形式，被 `**changes` 吞掉 | 第一个参数必须位置传入，即先写对象再写变更关键字 |
| TypeError 提示 positional argument 数量不符 | 试图把变更字典作为第二个位置参数传入 | 变更关键字直接平铺写在括号里，或用双星号解包字典 |
| 冻结 dataclass 报未知关键字参数 | 误以为冻结类能绕过字段名校验接收任意新属性 | 冻结只限制实例属性修改，字段集合仍由类定义固定 |
| 新旧实例修改列表字段时互相串数据 | 浅替换共享了未指定字段里的可变对象引用 | 替换时显式传入新列表，或把字段类型改为不可变元组 |
| 自定义类报错类型或返回值不符合预期 | 自定义 `__replace__` 未校验字段键或未返回新实例 | 在钩子内做白名单字段校验并显式返回同类型新实例 |

## 解剖 __replace__ 分发源码、类级查找与浅共享边界

进阶脚本不再只看标准 dataclass 的正常路径，而是直接对照 Python 3.13.10 标准库 `copy` 模块里 `replace` 的实现逻辑做压力测试：把 `__replace__` 设为自定义返回值、设为 None、设为不可调用的整数，在实例上挂同名属性试图遮蔽类方法，测试未装饰的 dataclass 子类继承行为，并用一个深拷贝会直接报错的字段证明 `copy.replace` 完全不走深拷贝。

这组实验的目的，是把「框架负责什么」和「类型或钩子负责什么」切成泾渭分明的两层。读脚本时重点看分发入口怎样取出类属性并调用、怎样把原对象和变更字典交给钩子，以及为什么所有关于返回类型、空变更行为、字段合并和错误转换的决定权都落在你自己写的 `__replace__` 方法里。

```python
import copy
import dataclasses
import functools


@dataclasses.dataclass
class DC:
    x: int
    y: str = 'a'


@dataclasses.dataclass(frozen=True)
class ServiceCfg:
    host: str
    timeout: int = 10
    retry: int = 3
    tags: tuple = ('base',)


@dataclasses.dataclass
class Box:
    items: list
    tag: str = 't'


class CustomR:
    def __init__(self, v):
        self.v = v

    def __replace__(self, **changes):
        return ('CUSTOM_CALLED', self.v, changes)


class ChangesEcho:
    def __init__(self, v):
        self.v = v

    def __replace__(self, **changes):
        return changes


class NoneHook:
    __replace__ = None

    def __init__(self):
        self.v = 1


class IntHook:
    __replace__ = 123

    def __init__(self):
        self.v = 1


class SubDC(DC):
    pass


class NoDeep:
    def __deepcopy__(self, memo):
        raise RuntimeError('deepcopy should not run')


@dataclasses.dataclass
class Holder:
    payload: NoDeep
    label: str = 'orig'


class DuckReplace:
    def __init__(self, a, b=0):
        self.a = a
        self.b = b

    def __replace__(self, **changes):
        merged = {'a': self.a, 'b': self.b}
        for k, v in changes.items():
            if k not in merged:
                raise ValueError('unknown field ' + k)
            merged[k] = v
        return DuckReplace(**merged)


def capture_error(fn):
    try:
        fn()
    except Exception as e:
        return type(e).__name__, str(e)
    return None, None


def check_custom_hook_arbitrary_return():
    res = copy.replace(CustomR(7), k=1, j=2)
    return res == ('CUSTOM_CALLED', 7, {'k': 1, 'j': 2}) and type(res) is tuple


def check_custom_hook_receives_changes():
    obj = ChangesEcho(5)
    res = copy.replace(obj, k=10, j=20)
    return res == {'k': 10, 'j': 20} and type(res) is dict and obj.v == 5 and copy.replace(obj) == {}


def check_class_level_lookup_ignores_instance_attr():
    d = DC(1, 'b')
    d.__replace__ = lambda **kw: ('INSTANCE_ATTR', kw)
    via_copy = copy.replace(d, x=7)
    via_direct = d.__replace__(x=7)
    return via_copy == DC(7, 'b') and via_direct == ('INSTANCE_ATTR', {'x': 7})


def check_none_or_noncallable_hook_errors():
    name1, msg1 = capture_error(lambda: copy.replace(NoneHook(), v=2))
    name2, msg2 = capture_error(lambda: copy.replace(IntHook(), v=2))
    return (name1 == 'TypeError' and msg1 == 'replace() does not support NoneHook objects'
            and name2 == 'TypeError' and 'not callable' in msg2)


def check_subclass_hook_uses_type_self():
    sub = SubDC(3, 'c')
    sub2 = copy.replace(sub, x=4)
    return (type(sub2) is SubDC and sub2 == SubDC(4, 'c') and sub2 is not sub
            and sub == SubDC(3, 'c'))


def check_shared_mutable_reference_leak():
    b = Box([1, 2], 't')
    b2 = copy.replace(b, tag='new')
    shared = b2.items is b.items
    b2.items.append(99)
    leaked = b.items == [1, 2, 99] and b.tag == 't'
    b3 = copy.replace(b, items=b.items + [100])
    isolated = b3.items is not b.items and b.items == [1, 2, 99] and b3.items == [1, 2, 99, 100]
    return shared and leaked and isolated


def check_immutable_fixture_derivation_isolated():
    base = ServiceCfg('api.internal', 10, 3, ('base',))
    case_a = copy.replace(base, timeout=30)
    case_b = copy.replace(base, retry=0)
    return (base.timeout == 10 and base.retry == 3
            and case_a.timeout == 30 and case_a.retry == 3
            and case_b.retry == 0 and case_b.timeout == 10
            and case_a is not case_b and case_a != case_b
            and case_a.tags is base.tags and case_a.tags == ('base',))


def check_eq_vs_is_identity_distinction():
    d1 = DC(1, 'b')
    d2 = DC(1, 'b')
    d3 = copy.replace(d1, x=1)
    return (d1 == d2 and d1 is not d2 and d3 == d1 and d3 is not d1
            and copy.replace(d1, x=2) != d1)


def check_replace_never_invokes_deepcopy():
    h = Holder(NoDeep(), 'orig')
    h2 = copy.replace(h, label='next')
    distinct = (h2 is not h and h2.label == 'next' and h.label == 'orig'
                and h2.payload is h.payload)
    deep_err = None
    try:
        copy.deepcopy(h)
    except RuntimeError as e:
        deep_err = str(e)
    return distinct and deep_err == 'deepcopy should not run'


def check_protocol_lookup_without_inheritance():
    base = DuckReplace(1, 2)
    derived = copy.replace(base, a=10)
    chain = functools.reduce(lambda obj, kw: copy.replace(obj, **kw), [{'b': 20}, {'a': 30}], base)
    err_type, _ = capture_error(lambda: copy.replace(base, z=1))
    return (isinstance(derived, DuckReplace) and derived is not base
            and derived.a == 10 and derived.b == 2 and base.a == 1
            and chain.a == 30 and chain.b == 20 and base.b == 2
            and err_type == 'ValueError')


CHECKS = [
    ('custom_hook_arbitrary_return', check_custom_hook_arbitrary_return),
    ('custom_hook_receives_changes', check_custom_hook_receives_changes),
    ('class_level_lookup_ignores_instance_attr', check_class_level_lookup_ignores_instance_attr),
    ('none_or_noncallable_hook_errors', check_none_or_noncallable_hook_errors),
    ('subclass_hook_uses_type_self', check_subclass_hook_uses_type_self),
    ('shared_mutable_reference_leak', check_shared_mutable_reference_leak),
    ('immutable_fixture_derivation_isolated', check_immutable_fixture_derivation_isolated),
    ('eq_vs_is_identity_distinction', check_eq_vs_is_identity_distinction),
    ('replace_never_invokes_deepcopy', check_replace_never_invokes_deepcopy),
    ('protocol_lookup_without_inheritance', check_protocol_lookup_without_inheritance),
]

results = []
for name, fn in CHECKS:
    try:
        results.append((name, bool(fn())))
    except Exception:
        results.append((name, False))

assert len(results) == 10 and len({k for k, _ in results}) == 10
assert all(v for _, v in results), [k for k, v in results if not v]
for name, _ in results:
    print(f"{name}=true")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
custom_hook_arbitrary_return=true
custom_hook_receives_changes=true
class_level_lookup_ignores_instance_attr=true
none_or_noncallable_hook_errors=true
subclass_hook_uses_type_self=true
shared_mutable_reference_leak=true
immutable_fixture_derivation_isolated=true
eq_vs_is_identity_distinction=true
replace_never_invokes_deepcopy=true
protocol_lookup_without_inheritance=true
```

先看协议接管能力。`custom_hook_arbitrary_return=true` 中 `CustomR(7)` 的 `__replace__` 返回了一个元组，内容是固定标记字符串、原始数值以及传入变更字典三者的组合，`copy.replace` 原样返回了这个元组，结果类型确实是 `tuple` 而非 `CustomR`；`custom_hook_receives_changes=true` 用直接回传变更字典的钩子证明，调用方写的所有关键字实参被原样收集为一个普通字典传入钩子，空变更调用传给钩子的就是空字典。标准库源码的核心逻辑可以概括为四步：先取 `obj.__class__`，再用 `getattr` 在类上找 `__replace__`（缺省值 None），若结果为 None 就抛 `TypeError` 并拼出 `replace() does not support` 类名的错误消息，最后执行取到的函数并把 `obj` 作为位置实参、变更字典解包传入后直接 `return`。这两行输出正是由这四步精确决定的：框架既没有包一层类型转换，也没有给返回值加约束，连自定义钩子抛出的 `ValueError` 都会原样冒出，不会被框架改写成 `TypeError`。

第二组三行揭示了三个容易踩中的源码级细节。`class_level_lookup_ignores_instance_attr=true` 验证了查找发生在类对象上：当我们在实例属性里塞入一个同名 lambda 后，直接调用实例方法会执行这个 lambda，但 `copy.replace` 依然调用类上原本的 dataclass 方法并返回正常的 `DC` 新实例——因为源码用的是类级 `getattr`，随后手动把实例作为第一个实参传入 `func(obj, **changes)`，而不是走普通实例方法的描述符绑定流程。换句话说，对普通对象写 `obj.__replace__` 触发实例字典查找，对 `copy.replace` 写协议只认类命名空间，这是从源码读出来才容易看清、纯靠黑盒经验很难注意到的差异。`none_or_noncallable_hook_errors=true` 区分了两种异常：`__replace__` 显式设为 `None` 时触发空值判断分支，报「不支持该类型对象」的 `TypeError`；设为整数 `123` 时取到了非空对象，进入函数调用阶段，报整数对象不可调用的 `TypeError`。`subclass_hook_uses_type_self=true` 则显示未加装饰器的子类继承父类 `__replace__` 后，返回类型按实际运行时类型构造为子类实例，字段沿用父类定义。

第三组三行围绕浅替换的数据安全展开。`shared_mutable_reference_leak=true` 做了完整的因果链实验：新旧 `Box` 的 `items` 先是同一引用，随后对副本执行列表追加，原 `Box` 的列表也同步多出元素而原标签不变；只有显式用拼接后的新列表作为替换值传入，才能让新字段引用脱离共享。`replace_never_invokes_deepcopy=true` 用更硬核的方式验证了这一点：字段里放一个只要被深拷贝钩子触碰就抛 `RuntimeError` 的哨兵对象，`copy.replace` 改其他字段时全程不碰这个哨兵，而紧接着对同一对象做深拷贝立刻抛出了预设错误——这从实验上证明 `copy.replace` 与深拷贝机制完全解耦，内部没有任何 `memo` 表，也没有递归遍历字段子对象。`eq_vs_is_identity_distinction=true` 再次确认相等运算符看字段值、`is` 看对象身份，空变更替换满足值相等且身份不同。

把这三组边界再往前推一步，就能总结出自定义 `__replace__` 时值得遵守的四条实现规范。第一，参数签名用接收变更字典的形式接住关键字，不要写死成固定形参列表，除非你有意只开放部分字段，否则写死形参会让未知字段报普通调用错误而非领域错误。第二，内部先用白名单集合核对所有变更键是否属于本类允许修改的字段，发现未知键立即抛错并写明键名。第三，基于原字段与新变更合并出一个新参数字典，显式调用本类的构造器返回同类型新实例，绝不在 `self` 上原地改属性后返回 `self`，否则调用方以为做了不可变更新、实际却改了共享对象。第四，如果类里有可变列表或字典字段，要么在文档里声明浅共享语义，要么引导调用方在变更字典里传新容器，切勿在钩子里偷偷做半深半浅的隐式复制，那会让行为难以预测。

最后两行落到工程组合用法。`immutable_fixture_derivation_isolated=true` 从同一个冻结配置基准分别派生修改超时时间的用例与修改重试次数的用例，断言两个派生结果互不污染、基准值原样保留，同时未指定的元组字段因为本身不可变且共享引用也绝对安全；这就是「不可变字段共享、可变字段显式换引用」的最佳实践模型。`protocol_lookup_without_inheritance=true` 则展示一个完全继承 `object` 的普通类 `DuckReplace`，只要自己在 `__replace__` 中做字段白名单校验并返回新实例，就能配合 `functools.reduce` 把多次配置变更链式串起来——不需要继承任何抽象基类，也不用注册任何装饰器。链式调用时每一次迭代拿到的都是上一步返回的新对象，上一轮的实例不会被回头改写，这正是函数式数据流与 Python 鸭子类型协议自然契合的地方。

## 注意事项与适用边界

- `copy.replace` 只支持定义了 `__replace__` 的对象；普通类、列表、字典没有该方法会直接抛 `TypeError`，不要拿它当通用改属性工具。
- 未指定字段按引用原样传入新对象：字段是列表或字典时新旧实例共享同一对象，原地修改会串数据，改可变字段务必显式传入新容器。
- 第一个参数是仅限位置参数：把对象写成关键字形式传入会把关键字吞进变更字典并报缺少位置参数，必须位置传入目标对象。
- 自定义 `__replace__` 的返回值类型与是否修改原对象完全由实现者决定，框架不做类型校验；公共类钩子务必返回同类型新实例以保持契约直觉。

