---
title: partial 参数覆盖规则与 partialmethod 描述符绑定避坑
slug: python-functools-partial-partialmethod-binding
summary: 冻结关键字可被调用覆盖、位置参数追加不可重绑；partialmethod 持有静态函数引用且继承重写不自动生效。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-19'
publishedAt: '2026-09-19'
tags:
- python
- functools
- partial
- partialmethod
---

functools 模块的 partial 与 partialmethod 用来在调用前冻结部分位置参数和关键字参数，把多参数函数收敛成更短签名的可调用对象，但在参数追加顺序、关键字覆盖、属性只读边界、序列化以及类继承行为上都有容易踩错的硬规则。

partial 的本质模型可以先写成一句话：对由 partial(f, 冻结位置参数, 冻结关键字参数) 得到的对象 p，后续执行 p(调用位置参数, 调用关键字参数) 时，CPython 实际组装给原函数 f 的是「冻结位置参数在前、调用位置参数按序追加在后」的参数元组，以及「冻结关键字字典与调用关键字字典合并、同键由调用时字典覆盖」的关键字字典。理解这个展开模型，就能直接推出两条看似矛盾实则统一的结论：预绑的关键字参数可以在调用时同名覆盖，而预绑的位置参数绝对不能再以同名关键字传入，也不能在追加位置参数时落到同一个参数槽位上。此外 partial 实例上的 func、args、keywords 三个公开属性虽然可直接读取，属性槽本身却是只读描述符，重赋值会抛 AttributeError，唯独 keywords 指向的字典内容允许原地增删改，这是内省配置时很容易误判的细节。

连续给 partial 套 partial 时，CPython 并不会生成一层层嵌套闭包，而是在构造阶段做展平：最内层原函数直接成为新对象的 func，内外位置参数拼成一个元组，内外关键字字典合并成一份新的字典，外层构造时传入的同名关键字覆盖内层冻结值，同时原 inner 对象的 keywords 不受后续修改牵连。与展平带来的「透明可内省」相反，partial 对象的相等比较仍沿用 object 的引用身份语义：参数完全相同的两个 partial 用 == 比较为 False，却可以正常计算哈希值，因此放进集合或字典会被当成两个不同键。序列化方面，pickle 对 partial 采用保存 func、args、keywords 的方案，func 必须是可按模块路径与限定名定位的函数；模块顶层函数包装后可以顺利往返，模块级匿名 lambda 与函数内部定义的局部函数（含局部 lambda）都会失败，只是前者抛 pickle.PicklingError，后两者抛 AttributeError。

partialmethod 则是专为类属性设计的描述符：它保存定义时传入的函数对象，实例访问时触发 __get__ 返回一个新的 partial 对象，绑定顺序是实例 self 最先绑定、冻结位置参数其次、本次调用位置参数最后追加，所以 c.m_add(3) 中的 3 不会覆盖冻结的 x 参数而是落到下一个位置槽位。类上访问同名属性得到的又不是 partial，而是名为 _method 的普通包装函数，没有直接的 func 属性，需要用 __partialmethod__ 或 inspect.getattr_static 才能取回描述符本体。最容易在代码评审中漏掉的是继承规则：partialmethod 内部保存的是类定义阶段的具体函数引用而非方法名字符串，子类只重写底层方法却不重新声明 partialmethod 时，继承来的包装方法依旧调用基类的旧实现，完全不走子类的虚分派。本篇基于 Python 3.13.10 实测把这三条主线一次讲透。

## 操作与核心参数

下面这段代码在 Python 3.13.10 上直接运行，先演示 partial 冻结属性与「关键字可覆盖、位置冲突抛 TypeError」的对照，再展示嵌套展平、按身份判等与哈希、十六进制解析偏应用，最后用 partialmethod 对比类访问与实例访问的类型差异。运行后观察每行标签对应的元组与布尔值，重点核对 pm_call 与 pm_types 两行。

```python
from functools import partial, partialmethod


def fmt(a, b, c=10, *, d=100):
    return (a, b, c, d)


class Calc:
    base = 10

    def op(self, x, y=0, factor=1):
        return (self.base, x, y, factor)

    m_add = partialmethod(op, 5, factor=2)


p = partial(fmt, 1, 2, c=20)
print('frozen:', p.args, p.keywords)
print('default_call:', p())
print('kw_override:', p(c=99, d=5))

for label, call in [
    ('pos_after_kw_collides', lambda: p(99)),
    ('pos_bound_kw_clash', lambda: partial(fmt, 1)(a=99)),
]:
    try:
        call()
    except TypeError as exc:
        print(label, type(exc).__name__, 'multiple values' in str(exc))

inner = partial(fmt, 1, c=50)
outer = partial(inner, 2, d=7)
print('flatten:', outer.func is fmt, outer.args, outer.keywords)

pa = partial(fmt, 1)
pb = partial(fmt, 1)
print('identity_eq:', pa == pb, 'set_len:', len({pa, pb}))

hex2int = partial(int, base=16)
print('map_hex:', list(map(hex2int, ['ff', '0a', '10'])))

c = Calc()
print('pm_call:', c.m_add(3), 'pm_kw_override:', c.m_add(3, factor=5))
print('pm_types:', type(Calc.m_add).__name__, type(c.m_add).__name__, 'new_each_time:', c.m_add is c.m_add)
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `func` 位置参数（底层被包装函数对象） | 被包装的原可调用对象，决定底层调用目标与 pickle 引用路径 | 嵌套 partial 展平后 `.func` 直接指向最内层原函数；模块顶层函数才可被 pickle 按限定名定位 |
| 冻结位置参数 `*args` 有序元组列表项 | 在每次调用最前面按顺序摆放的预置位置实参 | 调用时传入的新位置参数追加在它们之后；若落到已预绑同名参数的槽位再配关键字会报重复绑定错误 |
| 冻结关键字 `**keywords` 字典映射 | 调用时以关键字形式合并并补充给原函数的参数映射字典 | 调用时传入同名关键字直接覆盖旧值不报错；`.keywords` 属性本身只读但字典内容可原地修改 |
| 只读实例属性 `.func` 底层函数引用 | 暴露底层原函数引用，常用于确认嵌套展平后的真实目标 | 用 `p.func = 新函数` 重赋值抛 `AttributeError`（提示只读属性），读取则用 `p.func is f` 判断 |
| 只读实例属性 `.args` 位置参数元组 | 返回冻结位置参数的元组快照引用，类型为 `tuple` | 属性槽不可重赋值；展平后内外位置参数已合并为单一元组，不含实例 self |
| 只读实例属性 `.keywords` 字典成员 | 返回内部关键字字典，类型为 `dict` | 重赋值属性抛只读错误，但执行字典键值修改会改变后续每次调用结果，不宜当不可变配置对待 |
| 类描述符 `partialmethod` 构造器 | 类体中创建描述符，实例访问返回绑定 self 的新 `partial` | 类访问返回普通包装函数；子类仅重写底层 `func` 方法时不会动态改调子类新实现 |

## 为单参数接口预绑进制解析与批量参数化任务

在数据清洗脚本里经常遇到内置 `int` 需要转成单参数解析函数的场景：`map`、`sorted` 的 `key` 参数以及许多回调注册接口只接收一个位置实参，而 `int` 的进制参数默认是十进制，直接传 `int` 无法解析十六进制文本。用 `partial(int, base=16)` 冻结 `base` 关键字后得到单参数函数，传给 `map` 就能批量把十六进制字符串转成整数列表，同时对象自带 `.func` 与 `.keywords` 便于在调试时确认当前进制。

另一条常见用法是在类里提供预设模式的便捷方法，例如固定某个缩放系数或排序方向，用 `partialmethod` 声明一次即可让实例直接调用。这里必须提前规划好底层方法签名：被冻结的参数最好放在显式命名的靠后位置并配合关键字参数，或者调用方只使用关键字覆盖同名参数，避免后续位置实参误入下一个槽位。若方法还涉及继承扩展，子类要么不重写底层实现，要么连同 partialmethod 一起重新定义。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import functools
import pickle
import warnings
from functools import partial, partialmethod


def f(a, b, c=10, *, d=100):
    return (a, b, c, d)


PICKLE_BASE = partial(f, 1, 2, c=20)


class Calc:
    base = 10

    def op(self, x, y=0, factor=1):
        return (self.base, x, y, factor)

    m_add = partialmethod(op, 5, factor=2)


def expect_exc(exc_type, needle, fn, *args, **kwargs):
    try:
        fn(*args, **kwargs)
    except exc_type as e:
        return needle in str(e)
    except Exception:
        return False
    return False


def run_checks():
    checks = []

    def c_partial_attrs_and_call():
        p = partial(f, 1, 2, c=20)
        return (
            p.func is f
            and type(p.args) is tuple
            and p.args == (1, 2)
            and type(p.keywords) is dict
            and p.keywords == {'c': 20}
            and p() == (1, 2, 20, 100)
        )

    def c_kw_override_and_pos_collision():
        p = partial(f, 1, 2, c=20)
        p3 = partial(f, 1)
        return (
            p(c=99, d=5) == (1, 2, 99, 5)
            and expect_exc(TypeError, "got multiple values for argument 'c'", p, 99)
            and expect_exc(TypeError, "f() got multiple values for argument 'a'", p3, a=99)
        )

    def c_readonly_slots_mutable_kw_dict():
        p = partial(f, 1, 2, c=20)
        r_kw = expect_exc(AttributeError, 'readonly attribute', setattr, p, 'keywords', {'c': 1})
        r_args = expect_exc(AttributeError, 'readonly attribute', setattr, p, 'args', (9,))
        r_func = expect_exc(AttributeError, 'readonly attribute', setattr, p, 'func', print)
        p.keywords['c'] = 77
        return r_kw and r_args and r_func and p() == (1, 2, 77, 100) and p.keywords == {'c': 77}

    def c_hex_int_single_arg_callable():
        hex2int = partial(int, base=16)
        return (
            hex2int('ff') == 255
            and hex2int('10') == 16
            and list(map(hex2int, ['ff', '0a', '10'])) == [255, 10, 16]
            and max(['ff', '0a'], key=hex2int) == 'ff'
            and hex2int.keywords == {'base': 16}
        )

    def c_nested_partial_flatten_merges():
        inner = partial(f, 1, c=50)
        outer = partial(inner, 2, d=7)
        return (
            outer.func is f
            and outer.args == (1, 2)
            and type(outer.args) is tuple
            and outer.keywords == {'c': 50, 'd': 7}
            and outer() == (1, 2, 50, 7)
            and outer(d=9) == (1, 2, 50, 9)
        )

    def c_flatten_kw_override_dict_isolated():
        inner_k = partial(f, 1, c=50)
        outer_k = partial(inner_k, 2, c=60, d=7)
        kw_before = dict(outer_k.keywords)
        inner_k.keywords['c'] = 999
        inner_k.keywords['extra'] = 1
        lam_wrap = partial(lambda x, y: f(x, y, c=5), 1)
        return (
            kw_before == {'c': 60, 'd': 7}
            and outer_k.keywords == {'c': 60, 'd': 7}
            and outer_k.keywords is not inner_k.keywords
            and inner_k.keywords['c'] == 999
            and outer_k() == (1, 2, 60, 7)
            and lam_wrap.func is not f
        )

    def c_partial_identity_eq_and_hash():
        pa = partial(f, 1)
        pb = partial(f, 1)
        rep = repr(pa)
        return (
            (pa == pb) is False
            and (pa == pa) is True
            and len({pa, pb}) == 2
            and len({pa, pa}) == 1
            and isinstance(hash(pa), int)
            and rep.startswith('functools.partial(')
            and '0x' in rep
        )

    def c_pickle_top_func_roundtrip():
        pl = pickle.loads(pickle.dumps(PICKLE_BASE))
        pl_hi = pickle.loads(pickle.dumps(PICKLE_BASE, protocol=pickle.HIGHEST_PROTOCOL))
        return (
            pl.func is f
            and pl.args == PICKLE_BASE.args
            and pl.keywords == PICKLE_BASE.keywords
            and pl() == PICKLE_BASE()
            and pl_hi() == PICKLE_BASE()
        )

    def c_partialmethod_order_and_kw_conflict():
        c = Calc()
        return (
            c.m_add(3) == (10, 5, 3, 2)
            and c.m_add(3, factor=5) == (10, 5, 3, 5)
            and expect_exc(TypeError, "multiple values for argument 'x'", c.m_add, x=99)
            and c.m_add() == (10, 5, 0, 2)
        )

    def c_partialmethod_new_partial_each_access():
        c = Calc()
        m1 = c.m_add
        m2 = c.m_add
        return (
            type(Calc.m_add).__name__ == 'function'
            and type(m1).__name__ == 'partial'
            and isinstance(m1, partial)
            and (m1 is m2) is False
            and (m1 == m2) is False
            and [m(3) for m in (m1, m2)] == [(10, 5, 3, 2), (10, 5, 3, 2)]
        )

    checks.extend([
        ('partial_attrs_and_call', c_partial_attrs_and_call),
        ('kw_override_and_pos_collision', c_kw_override_and_pos_collision),
        ('readonly_slots_mutable_kw_dict', c_readonly_slots_mutable_kw_dict),
        ('hex_int_single_arg_callable', c_hex_int_single_arg_callable),
        ('nested_partial_flatten_merges', c_nested_partial_flatten_merges),
        ('flatten_kw_override_dict_isolated', c_flatten_kw_override_dict_isolated),
        ('partial_identity_eq_and_hash', c_partial_identity_eq_and_hash),
        ('pickle_top_func_roundtrip', c_pickle_top_func_roundtrip),
        ('partialmethod_order_and_kw_conflict', c_partialmethod_order_and_kw_conflict),
        ('partialmethod_new_partial_each_access', c_partialmethod_new_partial_each_access),
    ])

    results = []
    failed = []
    for key, fn in checks:
        try:
            with warnings.catch_warnings():
                warnings.simplefilter('error')
                ok = bool(fn()) is True
        except Exception as e:
            ok = False
            failed.append(f'{key}: {type(e).__name__}: {e}')
        if not ok:
            failed.append(f'{key}: returned false')
        results.append((key, ok))

    if len(results) != 10 or not all(ok for _, ok in results):
        import pathlib
        pathlib.Path('D:/tmp/bf/subagent_0919/debug').mkdir(parents=True, exist_ok=True)
        pathlib.Path('D:/tmp/bf/subagent_0919/debug/partial_basic_fail.txt').write_text(
            '\n'.join(failed), encoding='utf-8'
        )
        raise SystemExit(1)

    for key, _ in results:
        print(f'{key}=true')


if __name__ == '__main__':
    run_checks()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
partial_attrs_and_call=true
kw_override_and_pos_collision=true
readonly_slots_mutable_kw_dict=true
hex_int_single_arg_callable=true
nested_partial_flatten_merges=true
flatten_kw_override_dict_isolated=true
partial_identity_eq_and_hash=true
pickle_top_func_roundtrip=true
partialmethod_order_and_kw_conflict=true
partialmethod_new_partial_each_access=true
```

![partial 参数覆盖规则与 partialmethod 描述符绑定避坑 终端实测输出截图](/images/python-functools-partial-partialmethod-binding-output.png)

先看前三个结果。`partial_attrs_and_call=true` 验证了基础内省契约：对 def f(a, b, c=10, *, d=100) 创建 p 为冻结位置参数 `(1, 2)` 与冻结关键字 `c` 值 `20` 后，`.func is f` 为真、`.args` 是元组、`.keywords` 是字典，直接调用 `p()` 得到四元组 `(1, 2, 20, 100)`，说明冻结的位置参数原样补齐前两个形参，关键字参数补给了 c。紧接着 `kw_override_and_pos_collision=true` 把最容易混淆的三组调用放在一起对照：`p(c=99, d=5)` 返回 `(1, 2, 99, 5)`，证明调用时的同名关键字覆盖预绑关键字是 Python 明确支持的正常行为，不会报重复关键字错误；而 `p(99)` 把 `99` 追加到 `(1, 2)` 后面形成位置序列 `(1, 2, 99)`，`99` 去绑第三个形参 c 时撞上关键字里的 `c`，于是抛出 `TypeError`，消息正是 `f() got multiple values for argument 'c'`。同理，预绑了第一个位置参数后，用 `partial(f, 1)(a=99)` 对已按位置绑定的 `a` 再传同名关键字，也会得到关于形参 `a` 的同名 TypeError。记法很简单：关键字对关键字走字典合并，位置对位置走元组拼接，拼接后若与字典抢同一个形参就报错。

`readonly_slots_mutable_kw_dict=true` 验证了一个常被文档省略的属性细节。很多读者看到 `.keywords` 是字典，就以为 `p.keywords = 新字典` 也能像普通实例属性那样整体替换；实测对 `p.keywords`、`p.args`、`p.func` 三个属性分别执行 `setattr` 都会抛 `AttributeError` 且消息含 `readonly attribute`，因为它们由 C 扩展类型的只读成员描述符提供，实例字典里不存同名槽位。但 `p.keywords` 返回的确实是内部那本字典本身而不是副本，所以原地执行字典项赋值 `p.keywords['c'] = 77` 立即生效，随后调用结果从 c 值 20 变成 `(1, 2, 77, 100)`，字典本身也还是原来的那本。工程上不建议依赖这种原地改字典的做法去动态改参数，因为它绕过了显式的函数签名语义；真要替换关键字配置，重新构造一个 `partial` 更安全。与之对照的 `hex_int_single_arg_callable=true` 展示正面用法：`partial(int, base=16)` 把 `int` 收敛成单参数解析器，`hex2int('ff')` 得 `255`、`hex2int('10')` 得 `16`，交给 `map` 处理列表得到 `[255, 10, 16]`，作 `max` 的 `key` 也能正确按数值大小挑出 `ff`。

中间两组结果解释嵌套展平规则。`nested_partial_flatten_merges=true` 中 inner 冻结了位置参数 `1` 和关键字 `c` 值 50，outer 在 inner 外再冻结位置参数 `2` 与关键字 `d` 值 7；实测 `outer.func is f` 为真，说明 `.func` 穿过 inner 直接指向原始函数 `f` 而不是中间那层 partial 对象，`.args` 合并为单一元组 `(1, 2)`，`.keywords` 合并为 `{'c': 50, 'd': 7}`，直接调用 `outer()` 返回 `(1, 2, 50, 7)`。`flatten_kw_override_dict_isolated=true` 进一步验证同键冲突与字典隔离：内外都冻结 `c` 时外层构造传入的新值 `60` 覆盖内层的 `50`；合并后的 outer 持有的是一本新建字典而非引用 inner 的字典（两者身份不同），随后故意修改 inner 字典里的值并塞入额外键，outer 的 `.keywords` 纹丝不动。脚本还顺手确认普通 lambda 包装函数不会被展平：如果中间隔了一层 lambda 闭包，外层 partial 的 `.func` 就是那个 lambda，不会穿透到原函数 f。

最后三组结果把「对象身份、序列化、描述符实例化」三件事区分开。`partial_identity_eq_and_hash=true` 实测两个配置完全相同的 `partial(f, 1)` 用 `==` 比较为 False，放入集合得到长度为 2 的集合（放入同一个引用两次才是 1），而 `hash` 正常返回整数、`repr` 以 `functools.partial(` 开头且含每次运行都变的十六进制内存地址——所以不要在测试里比较 partial 的完整 `repr` 文本，也不要指望用 set 按参数内容给 partial 去重。`pickle_top_func_roundtrip=true` 确认模块顶层函数 `f` 的 partial 经默认协议与最高协议序列化再反序列化后，`.func` 仍是原 `f`、参数保留、调用结果一致。`partialmethod_order_and_kw_conflict=true` 与 `partialmethod_new_partial_each_access=true` 验证描述符侧行为：实例调 `c.m_add(3)` 得到 `(10, 5, 3, 2)` 而不是覆盖 x 值，传 `x` 关键字会报 `x` 重复绑定，每次读取实例属性都产生新的 `partial` 实例，`is` 与 `==` 都为 False，但多次调用结果稳定一致；类上直接读 `Calc.m_add` 的类型则是普通函数。

## 常见报错与排查对照

下表汇总 partial 与 partialmethod 在参数展开、内省、比较、序列化和继承五个维度最常见的报错与静默偏差，左列给出典型现象或异常类型，中列说明触发原因，右列给出可直接执行的修复方式。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: f() got multiple values for argument 'c' | 位置参数元组拼接后撞上已冻结的关键字同名形参 | 改用关键字覆盖预绑关键字，或减少预绑的位置参数个数 |
| TypeError: int() takes at most 2 arguments | 对 C 内置函数 `int` 同时给两个位置参数与 `base` 关键字 | 预绑用关键字参数，调用时也只传一个位置实参并需覆盖走关键字 |
| AttributeError: readonly attribute | 试图整体重赋值 `p.args`、`p.keywords` 或 `p.func` 属性 | 需要变更绑定时新建 `partial` 对象，不要改属性槽 |
| 配置相同的两个 partial 放进集合出现两份 | partial 未实现按内容比较的 `__eq__`，沿用对象身份比较 | 自定义去重键时改用函数对象、冻结元组与排序后关键字元组组合 |
| pickle.PicklingError 或 AttributeError 序列化失败 | `.func` 是匿名 lambda 或函数内部局部函数，无法按限定名定位 | 改为模块顶层命名函数做 `.func`，或改用可 pickle 的类实例 callable |
| 子类重写底层方法后 `partialmethod` 行为不变 | 描述符保存定义期函数对象，直接调用旧引用不走方法名查找 | 在子类中用子类方法函数重新声明同名 `partialmethod` |
| 断言 `Calc.m_add.func` 报 AttributeError | 类上访问触发描述符返回 `_method` 普通函数而非 partial | 用 `Calc.m_add.__partialmethod__` 或 `inspect.getattr_static` 取描述符 |

## partialmethod 描述符协议与继承绑定深坑

基础脚本验证了调用层规则，进阶脚本进一步拆开描述符黑盒：分别读取类访问、实例访问与 `inspect.getattr_static` 的结果，追踪实例绑定后 `.func`、`.args` 与 `__self__` 的真实指向；同时构造子类重写、子类重声明、嵌套 partialmethod、classmethod 叠放与三类局部可调用对象的 pickle 对照，确认哪些组合有展平、哪些组合有隐式陷阱。下面 10 行输出中的每个键都对应一组精确断言。

```python
import functools
import inspect
import pathlib
import pickle
import warnings
from functools import partial, partialmethod


def f(a, b, c=10, *, d=100):
    return (a, b, c, d)


MOD_LAMBDA = lambda x: x + 1


class Calc:
    base = 10

    def op(self, x, y=0, factor=1):
        return (self.base, x, y, factor)

    m_add = partialmethod(op, 5, factor=2)


class Sub(Calc):
    def op(self, x, y=0, factor=1):
        return 'SUB_OVERRIDE'


class Sub2(Calc):
    def op(self, x, y=0, factor=1):
        return ('SUB2', x, y, factor)

    m_add = partialmethod(op, 7, factor=3)


class NM:
    def op(self, x, y=0, factor=1):
        return (x, y, factor)

    pm1 = partialmethod(op, 10)
    pm2 = partialmethod(pm1, 20, factor=3)


class CC:
    def cm(cls, x, y=0):
        return (cls.__name__, x, y)

    cm = classmethod(cm)
    pcm = partialmethod(cm, 9)


def make_local_partial():
    def local_fn(x):
        return x + 1
    return partial(local_fn, 10)


def expect_exc(exc_type, needle, fn, *args, **kwargs):
    try:
        fn(*args, **kwargs)
    except exc_type as e:
        return needle in str(e)
    except Exception:
        return False
    return False


def run_checks():
    c = Calc()

    def c_adv_unbound_wrapper_fields():
        um = Calc.m_add
        return (
            type(um).__name__ == 'function'
            and not isinstance(um, partial)
            and not hasattr(um, 'func')
            and um.__name__ == '_method'
            and um.__doc__ is None
            and um(c, 3) == (10, 5, 3, 2)
        )

    def c_adv_partialmethod_dunder_pointer():
        pm_desc = Calc.__dict__['m_add']
        pm_static_cls = inspect.getattr_static(Calc, 'm_add')
        pm_static_inst = inspect.getattr_static(c, 'm_add')
        return (
            hasattr(Calc.m_add, '__partialmethod__')
            and Calc.m_add.__partialmethod__ is pm_desc
            and pm_desc.func is Calc.op
            and pm_desc.args == (5,)
            and pm_desc.keywords == {'factor': 2}
            and pm_static_cls is pm_desc
            and pm_static_inst is pm_desc
        )

    def c_adv_instance_partial_bound_func():
        m = c.m_add
        return (
            type(m).__name__ == 'partial'
            and isinstance(m, partial)
            and m.func.__self__ is c
            and m.func.__func__ is Calc.op
            and m.args == (5,)
            and m.keywords == {'factor': 2}
            and getattr(m, '__self__', None) is c
            and m(3) == (10, 5, 3, 2)
        )

    def c_adv_subclass_override_no_virtual_dispatch():
        s = Sub()
        return (
            s.m_add(3) == (10, 5, 3, 2)
            and s.op(5, 3, factor=2) == 'SUB_OVERRIDE'
            and Sub.m_add.__name__ == '_method'
            and Sub.m_add.__partialmethod__.func is Calc.op
            and Sub.__dict__.get('m_add') is None
        )

    def c_adv_subclass_redeclare_partialmethod():
        s2 = Sub2()
        return (
            s2.m_add(4) == ('SUB2', 7, 4, 3)
            and Sub2.__dict__['m_add'].func is Sub2.op
            and Sub2.m_add.__partialmethod__.args == (7,)
            and s2.m_add(4, factor=9) == ('SUB2', 7, 4, 9)
        )

    def c_adv_nested_partialmethod_flattens():
        d = NM.__dict__['pm2']
        inst = NM()
        return (
            d.func is NM.op
            and d.args == (10, 20)
            and d.keywords == {'factor': 3}
            and inst.pm2() == (10, 20, 3)
            and inst.pm2(factor=8) == (10, 20, 8)
            and type(inst.pm2).__name__ == 'partial'
        )

    def c_adv_pickle_lambda_vs_local_error_types():
        mod_lam_p = partial(MOD_LAMBDA, 1)
        inner_lam_p = partial(lambda x: x + 1, 1)
        loc_p = make_local_partial()
        try:
            pickle.dumps(mod_lam_p)
            mod_lam_ok = False
        except pickle.PicklingError as e:
            mod_lam_ok = 'attribute lookup' in str(e)
        except Exception:
            mod_lam_ok = False
        try:
            pickle.dumps(inner_lam_p)
            inner_lam_ok = False
        except AttributeError as e:
            inner_lam_ok = 'local object' in str(e)
        except Exception:
            inner_lam_ok = False
        try:
            pickle.dumps(loc_p)
            loc_ok = False
        except AttributeError as e:
            loc_ok = 'local object' in str(e)
        except Exception:
            loc_ok = False
        top_p = partial(f, 1, 2, c=9)
        top_rt = pickle.loads(pickle.dumps(top_p))
        return mod_lam_ok and inner_lam_ok and loc_ok and top_rt() == top_p() and top_rt.keywords == {'c': 9}

    def c_adv_builtin_kw_override_sorted():
        p_sort = partial(sorted, reverse=True)
        hex2int = partial(int, base=16)
        return (
            p_sort([3, 1, 2]) == [3, 2, 1]
            and p_sort([3, 1, 2], reverse=False) == [1, 2, 3]
            and p_sort.keywords == {'reverse': True}
            and hex2int('10') == 16
            and expect_exc(TypeError, 'takes at most 2 arguments', hex2int, '10', 16)
        )

    def c_adv_partialmethod_over_classmethod():
        return (
            CC().pcm() == ('CC', 9, 0)
            and CC.pcm() == ('CC', 9, 0)
            and type(CC.pcm).__name__ == 'partial'
            and CC.__dict__['pcm'].args == (9,)
        )

    def c_adv_partial_no_self_binding_on_call():
        raw_p = partial(Calc.op, 5)
        return (
            expect_exc(AttributeError, 'base', raw_p, 3)
            and partial(Calc.op, c, 5, factor=2)(3) == (10, 5, 3, 2)
            and partial(c.op, 5, factor=2)(3) == (10, 5, 3, 2)
            and raw_p.args == (5,)
        )

    checks = [
        ('adv_unbound_wrapper_fields', c_adv_unbound_wrapper_fields),
        ('adv_partialmethod_dunder_pointer', c_adv_partialmethod_dunder_pointer),
        ('adv_instance_partial_bound_func', c_adv_instance_partial_bound_func),
        ('adv_subclass_override_no_virtual_dispatch', c_adv_subclass_override_no_virtual_dispatch),
        ('adv_subclass_redeclare_partialmethod', c_adv_subclass_redeclare_partialmethod),
        ('adv_nested_partialmethod_flattens', c_adv_nested_partialmethod_flattens),
        ('adv_pickle_lambda_vs_local_error_types', c_adv_pickle_lambda_vs_local_error_types),
        ('adv_builtin_kw_override_sorted', c_adv_builtin_kw_override_sorted),
        ('adv_partialmethod_over_classmethod', c_adv_partialmethod_over_classmethod),
        ('adv_partial_no_self_binding_on_call', c_adv_partial_no_self_binding_on_call),
    ]

    results = []
    failed = []
    for key, fn in checks:
        try:
            with warnings.catch_warnings():
                warnings.simplefilter('error')
                ok = bool(fn()) is True
        except Exception as e:
            ok = False
            failed.append(f'{key}: {type(e).__name__}: {e}')
        if not ok:
            failed.append(f'{key}: returned false')
        results.append((key, ok))

    if len(results) != 10 or not all(ok for _, ok in results):
        pathlib.Path('D:/tmp/bf/subagent_0919/debug').mkdir(parents=True, exist_ok=True)
        pathlib.Path('D:/tmp/bf/subagent_0919/debug/partial_adv_fail.txt').write_text(
            '\n'.join(failed), encoding='utf-8'
        )
        raise SystemExit(1)

    for key, _ in results:
        print(f'{key}=true')


if __name__ == '__main__':
    run_checks()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_unbound_wrapper_fields=true
adv_partialmethod_dunder_pointer=true
adv_instance_partial_bound_func=true
adv_subclass_override_no_virtual_dispatch=true
adv_subclass_redeclare_partialmethod=true
adv_nested_partialmethod_flattens=true
adv_pickle_lambda_vs_local_error_types=true
adv_builtin_kw_override_sorted=true
adv_partialmethod_over_classmethod=true
adv_partial_no_self_binding_on_call=true
```

先解开类属性与实例属性的形态差异。`adv_unbound_wrapper_fields=true` 确认在类上访问 `Calc.m_add` 得到的是普通函数（类型名为 `function`，不是 partial 实例），没有 `.func` 属性，`__name__` 实测是字符串 `_method` 而非原方法名 `op`，`__doc__` 为 `None`；不过把它当普通函数显式传入实例 `Calc.m_add(c, 3)` 仍能正确执行返回 `(10, 5, 3, 2)`。`adv_partialmethod_dunder_pointer=true` 给出了内省描述符的正确入口：包装函数上挂着 `__partialmethod__` 属性，直接指回类字典里的原始描述符对象（与 `Calc.__dict__` 中的对象是同一个），而 `inspect.getattr_static` 无论传类还是传实例都不会触发 `__get__`，都原样返回类型为 `partialmethod` 的描述符本体，从它身上读取 `.func is Calc.op`、`.args` 与 `.keywords` 完全稳定。`adv_instance_partial_bound_func=true` 揭示实例侧的内部组装：实例访问返回类型为 `partial` 的对象，它的 `.func` 是已经绑定到实例 `c` 的绑定方法（`__self__` 是 `c`、`__func__` 是 `Calc.op`），所以它的 `.args` 只有 `(5,)` 不再包含实例本身，同时 `partialmethod.__get__` 还给结果设置了 `__self__` 属性指向实例。这也解释了为什么两次访问得到不同 partial 对象——每次属性访问都重新执行一次 `__get__` 并新建包装。

接着看继承与多层声明的四组实验。`adv_subclass_override_no_virtual_dispatch=true` 是全篇最值得贴在团队文档里的结论：子类 `Sub` 只把普通方法 `op` 重写为返回 `SUB_OVERRIDE` 的函数，自己没有在类字典里定义 `m_add`（断言类字典中该键不存在），但调用 `Sub().m_add(3)` 得到的仍是基类旧结果 `(10, 5, 3, 2)`，而同实例直接调 `s.op(5, 3, factor=2)` 确实返回 `SUB_OVERRIDE`。根本原因在于描述符在类定义时就把基类函数对象存进了 `.func`，后续无论走包装函数还是 partial 都直接调用这个保存的函数引用，不会按 `op` 名字在实例上重新查找。`adv_subclass_redeclare_partialmethod=true` 给出正解：子类显式写 `m_add = partialmethod(op, 7, factor=3)` 后，新描述符保存的是 `Sub2.op` 函数引用，调用 `s2.m_add(4)` 得到 `('SUB2', 7, 4, 3)`，同名关键字 `factor` 也能按规则覆盖。`adv_nested_partialmethod_flattens=true` 补充一层展平机制：在 partialmethod 外层再套 partialmethod 时，底层函数同为 partialmethod 会触发内部合并分支，合成后的描述符 `.func` 是最底层方法、`.args` 拼成 `(10, 20)`、`.keywords` 合并，实例调用时参数顺序依然整齐且支持关键字覆盖。`adv_partialmethod_over_classmethod=true` 验证了叠放描述符的另一条分支：底层传 `classmethod` 对象时，它的 `__get__` 先返回绑定到类的新方法对象，外层描述符据此生成 `partial`，因此类与实例两种访问 `pcm()` 都得到 `('CC', 9, 0)`，且类上读到的类型也是 `partial`。

`adv_pickle_lambda_vs_local_error_types=true` 把 pickle 失败细分成两种异常类型，纠正「lambda 一律抛 PicklingError」的笼统记忆。在模块顶层写的 lambda 表达式，其函数限定名 `__qualname__` 是字面量 `<lambda>`，pickle 尝试在所属模块命名空间里查找名为 `<lambda>` 的属性自然找不到，于是抛 `pickle.PicklingError`，错误消息含 `attribute lookup`；而如果 lambda 或普通 `def` 定义在函数体内部，它们的限定名里带有 `<locals>`，pickle 的 find_class 流程会直接以 `AttributeError` 报 `Can't get local object`。两条路径虽然异常类不同，结论一致：只有模块顶层可导入的命名函数才能稳定作为 partial 的 `.func` 被序列化，模块顶层普通函数的 partial 往返后 `.func` 仍是原函数且参数完整。`adv_builtin_kw_override_sorted=true` 则把关键字覆盖推广到标准库内置函数：`partial(sorted, reverse=True)` 冻结排序方向后，默认输出降序 `[3, 2, 1]`，调用时传同名关键字改为 `False` 就能覆盖成升序 `[1, 2, 3]`，`.keywords` 本身仍保持构造时的配置；但内置 `int` 以位置参数追加第二个实参时会报 `takes at most 2 arguments` 而不是 Python 函数的 `multiple values` 文案，说明内置函数的 C 参数解析器有自己的报错格式。

最后 `adv_partial_no_self_binding_on_call=true` 划清普通 `partial` 与绑定方法的职责边界。把未绑定形态类方法 `Calc.op` 用 `partial(Calc.op, 5)` 包起来存入普通变量，调用时它只会老老实实把 `5` 当作第一个位置实参传给底层函数——对签名 `op(self, x, ...)` 来说 `5` 落到了 `self` 位置，函数体内访问实例属性 `self.base` 自然抛 `AttributeError` 且消息指出整型没有 `base` 属性。一旦显式把实例 `c` 放进冻结参数（或先取绑定方法 `c.op` 再包 partial），同样的调用立即返回正确四元组 `(10, 5, 3, 2)`。这与 `partialmethod` 每次由 `__get__` 负责注入实例形成鲜明分工：在模块或函数里组合普通函数用 `partial` 即可，在类定义体里预绑方法参数才用 `partialmethod`，不要混用两者的内省属性假设。

## 注意事项与适用边界

- partial 的 `func`、`args`、`keywords` 属性槽只读，但 `keywords` 字典内容可原地修改；共享引用时原地改字典会影响所有调用方，建议把 partial 当只读配置快照使用。
- partial 的 `==` 比较是引用身份比较而非参数内容比较，`hash` 也按身份计算；放进集合、当字典键或作为自定义缓存的键时，两次分别构造的相同配置会被视为不同对象。
- 局部函数、闭包与 lambda 包装的 partial 无法直接 pickle；函数内 lambda 抛 `AttributeError`、模块级 lambda 抛 `PicklingError`，都应改用模块顶层命名函数。
- partialmethod 静态绑定定义时的函数引用，子类重写底层方法名不会改变已继承的 partialmethod 行为；涉及继承定制的方法务必在子类同步重声明对应 partialmethod。

