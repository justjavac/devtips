---
title: decimal Context 实战：舍入矩阵、粘滞旗标与浮点护栏
slug: python-decimal-context-traps-flags-rounding-modes
summary: 舍入先分清方向族与半数族，精度损失用粘滞旗标整批检查，防浮点混入要开 FloatOperation 陷阱。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-20'
publishedAt: '2026-09-20'
tags:
- python
- decimal
- rounding
- stdlib
---

本文聚焦 Python 标准库 decimal 模块的 `Context` 上下文对象本身，拆解精度与指数边界、8 种舍入模式全矩阵、`traps` 异常开关与 `flags` 粘滞旗标分离模型，以及 `localcontext` 嵌套和多线程环境下的真实行为边界。

网上讲十进制精度的文章大多停留在浮点数误差启蒙，而工程里真正难查的问题都出在上下文对象细节上：`ctx.traps` 与 `ctx.flags` 并不是以字符串为键的普通字典，键是 9 个信号异常类对象，底层类型是实现了 `MutableMapping` 接口的 `SignalDict`。`prec` 控制算术结果保留的总有效位数，既不是构造 `Decimal` 字面量时的截断位数，也不等同于 `quantize` 指定的小数位数，混为一谈就会写出看似精确实则漏精度的代码。

舍入模式的名字更是误读重灾区：`ROUND_UP` 并不是数值意义上的向上取整，而是远离零方向进位，遇到负数会比 `ROUND_FLOOR` 更靠负；`ROUND_CEILING` 才是朝正无穷靠拢。`ROUND_HALF_EVEN` 在 `2.5` 和 `3.5` 上分别得到 `2` 和 `4`，而最冷门的第 8 种 `ROUND_05UP` 既不是四舍五入也不是半数舍入，它的规则要看朝零截断后结果系数的末位数字是不是 `0` 或 `5`。

读懂 `traps` 与 `flags` 的分离设计，才能把十进制计算从步步包异常的写法升级为整批核算：默认只开 `DivisionByZero`、`InvalidOperation`、`Overflow` 三个陷阱，`Inexact` 与 `Rounded` 默认只置旗标不抛异常，且旗标粘滞，后续精确运算也不会自动复位。同时 `FloatOperation` 只拦浮点构造入口而管不到二元混算，线程池工作线程也不继承提交者的 `localcontext`，这些边界都在正文用本机实测钉死。

## 操作与核心参数

下面这段核心代码依次演示 8 种舍入模式对 `2.5`、`3.5`、`-2.5` 的量化结果、`ROUND_05UP` 与 `ROUND_DOWN` 的分歧，以及粘滞旗标在精确运算后仍保留、`clear_flags` 后才清零的过程。后半段对照字面量不受 `prec` 截断而一元正号会应用舍入的现象，并实测打开 `Inexact` 与 `FloatOperation` 陷阱后抛出的异常类型。

```python
from decimal import Decimal, Context, localcontext, Inexact, FloatOperation, ROUND_05UP, ROUND_DOWN

def quant_str(val, exp, rounding):
    ctx = Context(prec=28, rounding=rounding)
    return str(ctx.quantize(Decimal(val), Decimal(exp)))

for mode in ('ROUND_CEILING', 'ROUND_FLOOR', 'ROUND_DOWN', 'ROUND_UP',
             'ROUND_HALF_UP', 'ROUND_HALF_DOWN', 'ROUND_HALF_EVEN', 'ROUND_05UP'):
    const = getattr(__import__('decimal'), mode)
    print(f'{mode:17s} 2.5->{quant_str("2.5", "1", const):>3} 3.5->{quant_str("3.5", "1", const):>3} -2.5->{quant_str("-2.5", "1", const):>3}')

ctx05 = Context(rounding=ROUND_05UP)
print('05UP 1.04 ->', ctx05.quantize(Decimal('1.04'), Decimal('0.1')),
      '| DOWN ->', Context(rounding=ROUND_DOWN).quantize(Decimal('1.04'), Decimal('0.1')))

batch = Context(prec=3)
batch.clear_flags()
part = batch.divide(Decimal(1), Decimal(3))
batch.add(Decimal('1.0'), Decimal('2.0'))
print('batch result:', part, '| Inexact still set after exact step:', batch.flags[Inexact])
batch.clear_flags()
print('after clear_flags Inexact:', batch.flags[Inexact])

batch.traps[Inexact] = True
try:
    batch.divide(Decimal(1), Decimal(3))
except Inexact as e:
    print('Inexact trap raised:', type(e).__name__, 'is ArithmeticError:', isinstance(e, ArithmeticError))

d = Decimal('123456789.123456')
with localcontext(Context(prec=4)):
    rounded_d = +d
print('literal untouched:', str(d), '| unary + at prec=4:', str(rounded_d), 'fixed-point:', format(rounded_d, 'f'))

guard = Context()
guard.traps[FloatOperation] = True
try:
    guard.create_decimal(0.1)
except FloatOperation as e:
    print('FloatOperation guard caught:', type(e).__name__)
try:
    _ = Decimal('1.1') + 0.1
except TypeError as e:
    print('Decimal + float always TypeError:', type(e).__name__)
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `prec` 上下文有效数字总位数上限参数 | 有效数字总位数上限，`Context()` 默认 28 | 只约束算术与一元正号结果，不截断构造字面量；舍入后常用科学计数法表示结果 |
| `Emax` 与 `Emin` 指数上下边界字段 | 可表示数量级指数边界，默认 `999999` 与 `-999999` | 超上限默认抛 `Overflow`；低于下限进次正规数区，精确时只置 `Subnormal` 旗标 |
| `rounding` 上下文舍入模式常量字段 | 舍入模式常量，默认 `ROUND_HALF_EVEN` | 8 种常量分方向族与半数族；`ROUND_UP` 是远离零，不等于数值朝正方向进位 |
| `traps` 信号异常陷阱布尔开关映射字典 | 信号异常类到布尔值的陷阱开关表，共 9 个键 | 默认仅 `DivisionByZero`、`InvalidOperation`、`Overflow` 为 `True`，其余只置旗标 |
| `flags` 信号粘滞状态布尔映射表对象 | 信号异常类到布尔值的粘滞状态表，初始全 `False` | 置位后跨多次运算保持 `True`，必须显式 `clear_flags` 或单独赋 `False` 才会复位 |
| `quantize(exp)` 指数位量化方法 | 按目标指数位量化，如保留两位小数传 `0.01` 的 `Decimal` | 小数位数由参数指数决定，但结果有效总位数若超 `ctx.prec` 会抛 `InvalidOperation` |
| `clear_flags()` 清空全部旗标方法 | 把当前上下文全部 9 个旗标复位为 `False` | 只清状态标志，不改动 `prec`、`rounding` 或 `traps` 开关，适合每批任务前后调用 |
| `localcontext(ctx)` 局部上下文管理器 | 上下文管理器，进入时复制上下文并在退出时恢复 | 传入 `ctx` 时块内修改的是副本；线程池任务必须在工作函数内部包裹才生效 |

## 电商结算批量计算中的精度损失审计

想象一个日结批处理服务，需要从订单表读取上万条以字符串形式存储的商品单价、汇率与税费率，用 `Decimal` 做多步乘除和分位量化。如果每一步除法都包 `try` 检查是否除不尽，代码既臃肿又会把可接受的中间舍入与真正的数值异常混在一起。更贴合业务的做法是用 `localcontext` 包出一段专属计算上下文，按业务规则设好 `prec` 与 `rounding`，先调用 `clear_flags()` 清零，再整批跑完计算，最后统一检查一次 `flags` 里的 `Inexact` 与 `Rounded`，就能知道这批账目在过程中有没有丢掉过非零数字。

这里最容易被忽略的细节是 `Inexact` 与 `Rounded` 并不等价：把 `1.2300` 量化到两位小数得到 `1.23` 时，只删掉了末尾的零，数值完全没有变化，本机实测结果是 `Rounded` 为 `True` 而 `Inexact` 为 `False`。因此审计逻辑应当把 `Rounded` 单独出现视为无害的格式规整，把 `Inexact` 置位视为真实的精度截断信号；一旦发现 `Inexact`，就对这些标记为存疑的批次启用更细粒度的复核上下文，把 `Inexact` 陷阱临时打开重跑子批次，借异常栈定位到具体是哪一笔订单参与了无限循环小数除法。

上游脏数据与并发执行是两个配套防线。对缺失或解析失败的输入字段，可以先植入 `Decimal('sNaN')` 信令非数作为毒丸哨兵：它不污染正常加载流程，但一旦下游误把它拿去做算术运算，默认 `InvalidOperation` 陷阱就会立刻报警。用 `ThreadPoolExecutor` 并发加速时，切记在提交给线程池的工作函数内部写 `with localcontext(预设 Context):`，不要只在提交任务的外层包 `localcontext`；同时在该上下文里打开 `FloatOperation` 陷阱，防止有人图省事把上游 `float` 直接传给 `create_decimal` 悄悄截断精度，最后对外输出金额时统一用 `format` 的定点 `f` 格式避免科学计数法字符串。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
import sys
import traceback
from decimal import (
    Decimal, Context, localcontext, getcontext, DecimalException,
    Inexact, Rounded, FloatOperation, DivisionByZero, InvalidOperation,
    Overflow, Underflow, Subnormal, Clamped, Rounded as _R,
)
import decimal

ROUNDS = {
    '05UP': decimal.ROUND_05UP,
    'CEILING': decimal.ROUND_CEILING,
    'DOWN': decimal.ROUND_DOWN,
    'FLOOR': decimal.ROUND_FLOOR,
    'HALF_DOWN': decimal.ROUND_HALF_DOWN,
    'HALF_EVEN': decimal.ROUND_HALF_EVEN,
    'HALF_UP': decimal.ROUND_HALF_UP,
    'UP': decimal.ROUND_UP,
}

def q(val, exp, mode):
    return str(Context(rounding=ROUNDS[mode]).quantize(Decimal(val), Decimal(exp)))

def run_safe(fn):
    try:
        return bool(fn()), ''
    except Exception:
        return False, traceback.format_exc(limit=4).replace('\n', ' | ')

def raised_is(fn, name, msg_sub=None, check_base=True):
    try:
        fn()
        return False
    except Exception as e:
        ok = type(e).__name__ == name
        if msg_sub is not None:
            ok = ok and msg_sub in str(e)
        if check_base:
            ok = ok and isinstance(e, ArithmeticError) and isinstance(e, DecimalException)
        return ok

def check_context_defaults():
    c = Context()
    round_names = sorted(n for n in dir(decimal) if n.startswith('ROUND_'))
    expected_rounds = sorted(ROUNDS.values())
    assert c.prec == 28 and c.Emax == 999999 and c.Emin == -999999
    assert c.rounding == 'ROUND_HALF_EVEN' and c.rounding == decimal.ROUND_HALF_EVEN
    assert round_names == sorted(expected_rounds) and len(round_names) == 8
    assert len(c.traps) == 9 and len(c.flags) == 9 and set(c.traps) == set(c.flags)
    sig_names = sorted(k.__name__ for k in c.traps)
    assert sig_names == sorted([
        'Clamped', 'DivisionByZero', 'FloatOperation', 'Inexact',
        'InvalidOperation', 'Overflow', 'Rounded', 'Subnormal', 'Underflow',
    ])
    assert all(isinstance(k, type) and issubclass(k, DecimalException) for k in c.traps)
    true_traps = sorted(k.__name__ for k, v in c.traps.items() if v)
    assert true_traps == ['DivisionByZero', 'InvalidOperation', 'Overflow']
    assert sum(1 for v in c.flags.values() if v) == 0
    assert getcontext().prec == 28
    try:
        _ = c.flags['Inexact']
        return False
    except KeyError:
        return True

def check_direction_rounding_family():
    expected = {
        ('2.1', 'CEILING'): '3', ('2.1', 'FLOOR'): '2', ('2.1', 'DOWN'): '2', ('2.1', 'UP'): '3',
        ('2.4', 'CEILING'): '3', ('2.4', 'FLOOR'): '2', ('2.4', 'DOWN'): '2', ('2.4', 'UP'): '3',
        ('-2.1', 'CEILING'): '-2', ('-2.1', 'FLOOR'): '-3', ('-2.1', 'DOWN'): '-2', ('-2.1', 'UP'): '-3',
        ('2.5', 'CEILING'): '3', ('2.5', 'FLOOR'): '2', ('2.5', 'DOWN'): '2', ('2.5', 'UP'): '3',
        ('-2.5', 'CEILING'): '-2', ('-2.5', 'FLOOR'): '-3', ('-2.5', 'DOWN'): '-2', ('-2.5', 'UP'): '-3',
    }
    return all(q(v, '1', m) == exp for (v, m), exp in expected.items())

def check_half_rounding_family():
    cases = {
        '2.5': {'HALF_UP': '3', 'HALF_DOWN': '2', 'HALF_EVEN': '2'},
        '3.5': {'HALF_UP': '4', 'HALF_DOWN': '3', 'HALF_EVEN': '4'},
        '-2.5': {'HALF_UP': '-3', 'HALF_DOWN': '-2', 'HALF_EVEN': '-2'},
        '-3.5': {'HALF_UP': '-4', 'HALF_DOWN': '-3', 'HALF_EVEN': '-4'},
        '2.1': {'HALF_UP': '2', 'HALF_DOWN': '2', 'HALF_EVEN': '2'},
        '2.4': {'HALF_UP': '2', 'HALF_DOWN': '2', 'HALF_EVEN': '2'},
        '2.6': {'HALF_UP': '3', 'HALF_DOWN': '3', 'HALF_EVEN': '3'},
    }
    for val, modes in cases.items():
        for mode, exp in modes.items():
            if q(val, '1', mode) != exp:
                return False
    d = Context().quantize(Decimal('2.5'), Decimal('1'))
    return str(d) == '2' and str(Context().quantize(Decimal('3.5'), Decimal('1'))) == '4'

def check_round_05up_rule():
    direct = [
        ('2.5', '1', '2'), ('3.5', '1', '3'), ('-2.5', '1', '-2'),
        ('0.5', '1', '1'), ('-0.5', '1', '-1'),
        ('1.04', '0.1', '1.1'), ('1.05', '0.1', '1.1'),
        ('1.14', '0.1', '1.1'), ('1.15', '0.1', '1.1'),
        ('0.04', '0.1', '0.1'), ('0.05', '0.1', '0.1'), ('-1.05', '0.1', '-1.1'),
        ('10.4', '1', '11'), ('10.5', '1', '11'), ('15.5', '1', '16'),
    ]
    for val, exp, out in direct:
        if q(val, exp, '05UP') != out or q(val, exp, 'DOWN') == out and val in ('1.04', '0.04', '10.4'):
            return False
    c05 = Context(rounding=decimal.ROUND_05UP)
    if str(c05.quantize(Decimal('15'), Decimal('1E+1'))) != '1E+1':
        return False
    if str(c05.quantize(Decimal('51'), Decimal('1E+1'))) != '6E+1':
        return False
    for v100 in range(-60, 61):
        val = Decimal(v100) / Decimal(100)
        for exp in (Decimal('1'), Decimal('0.1'), Decimal('0.01')):
            down_ctx = Context(rounding=decimal.ROUND_DOWN, prec=28)
            down_v = down_ctx.quantize(val, exp)
            last_digit = down_v.as_tuple().digits[-1]
            model = Context(rounding=decimal.ROUND_UP, prec=28).quantize(val, exp) if last_digit in (0, 5) else down_v
            actual = Context(rounding=decimal.ROUND_05UP, prec=28).quantize(val, exp)
            if actual != model:
                return False
    return True

def check_inexact_sticky_flags():
    ctx = Context(prec=3)
    ctx.clear_flags()
    r = ctx.divide(Decimal(1), Decimal(3))
    if str(r) != '0.333' or not ctx.flags[Inexact] or not ctx.flags[Rounded]:
        return False
    if sum(1 for v in ctx.flags.values() if v) != 2:
        return False
    exact = ctx.add(Decimal('1.0'), Decimal('2.0'))
    if str(exact) != '3.0' or not ctx.flags[Inexact]:
        return False
    ctx.clear_flags()
    if ctx.flags[Inexact] or any(ctx.flags.values()):
        return False
    qres = ctx.quantize(Decimal('1.2300'), Decimal('0.01'))
    return str(qres) == '1.23' and not ctx.flags[Inexact] and ctx.flags[Rounded]

def check_default_traps_and_inexact_trap():
    c_def = Context()
    a1 = raised_is(lambda: c_def.sqrt(Decimal(-1)), 'InvalidOperation')
    a2 = raised_is(lambda: c_def.divide(Decimal(1), Decimal(0)), 'DivisionByZero')
    a3 = raised_is(lambda: Context(prec=3, Emax=2).power(Decimal(10), Decimal(10)), 'Overflow')
    try:
        with localcontext(Context(prec=3, Emax=2)):
            _ = Decimal(10) ** Decimal(10)
        a3b = False
    except Overflow:
        a3b = True
    ctx = Context(prec=3)
    ctx.traps[Inexact] = True
    a4 = raised_is(lambda: ctx.divide(Decimal(1), Decimal(3)), 'Inexact')
    flag_after_trap = ctx.flags[Inexact] and ctx.flags[Rounded]
    ctx.traps[Inexact] = False
    back = str(ctx.divide(Decimal(1), Decimal(3))) == '0.333'
    return all([a1, a2, a3, a3b, a4, flag_after_trap, back])

def check_division_by_zero_trap_off():
    ctx = Context()
    ctx.traps[DivisionByZero] = False
    ctx.clear_flags()
    pos = ctx.divide(Decimal(1), Decimal(0))
    neg = ctx.divide(Decimal(-1), Decimal(0))
    return (
        str(pos) == 'Infinity' and pos.is_infinite() and not pos.is_signed() and pos > 0
        and str(neg) == '-Infinity' and neg.is_infinite() and neg.is_signed() and neg < 0
        and ctx.flags[DivisionByZero] is True
    )

def check_invalid_op_and_snan():
    c1 = Context()
    c1.traps[InvalidOperation] = False
    c1.clear_flags()
    nanv = c1.sqrt(Decimal(-1))
    ok_sqrt = nanv.is_nan() and not nanv.is_snan() and str(nanv) == 'NaN' and repr(nanv) == "Decimal('NaN')" and c1.flags[InvalidOperation]
    s = Decimal('sNaN')
    ok_s_ctor = s.is_snan() and s.is_nan()
    ok_s_trap = raised_is(lambda: Context().add(s, Decimal('1')), 'InvalidOperation')
    c2 = Context()
    c2.traps[InvalidOperation] = False
    c2.clear_flags()
    quieted = c2.add(s, Decimal('1'))
    ok_quiet = quieted.is_nan() and not quieted.is_snan() and str(quieted) == 'NaN' and c2.flags[InvalidOperation]
    c3 = Context()
    c3.clear_flags()
    qnan = c3.add(Decimal('NaN'), Decimal('1'))
    ok_qnan = qnan.is_nan() and not qnan.is_snan() and not c3.flags[InvalidOperation]
    return all([ok_sqrt, ok_s_ctor, ok_s_trap, ok_quiet, ok_qnan])

def check_prec_vs_literal_quantize():
    d = Decimal('123456789.123456')
    c4 = Context(prec=4)
    pd = c4.plus(d)
    with localcontext(c4):
        up = +d
        add_op = Decimal('12345') + Decimal('1')
    ok_lit = str(d) == '123456789.123456' and len(str(d)) == 16 and len(d.as_tuple().digits) == 15
    ok_plus = str(pd) == '1.235E+8' and str(up) == '1.235E+8' and format(up, 'f') == '123500000'
    ok_add = str(add_op) == '1.235E+4'
    c3 = Context(prec=3)
    ok_prec3 = str(c3.add(Decimal('12345'), Decimal('1'))) == '1.23E+4'
    ok_q = str(c3.quantize(Decimal('1.23456'), Decimal('0.01'))) == '1.23'
    ok_q_over = raised_is(lambda: Context(prec=2).quantize(Decimal('2'), Decimal('0.01')), 'InvalidOperation')
    return all([ok_lit, ok_plus, ok_add, ok_prec3, ok_q, ok_q_over])

def check_localcontext_nesting_restore():
    g0 = getcontext().prec
    with localcontext() as outer:
        outer.prec = 10
        with localcontext() as inner:
            inner.prec = 2
            in_p = getcontext().prec
        out_p = outer.prec
    global_after = getcontext().prec
    custom = Context(prec=7)
    with localcontext(custom) as cc:
        cc.prec = 3
        cc.traps[Inexact] = True
        in_custom = getcontext().prec
    custom_untouched = custom.prec == 7 and custom.traps[Inexact] is False
    return g0 == 28 and in_p == 2 and out_p == 10 and global_after == 28 and in_custom == 3 and custom_untouched

checks = [
    ('context_defaults', check_context_defaults),
    ('direction_rounding_family', check_direction_rounding_family),
    ('half_rounding_family', check_half_rounding_family),
    ('round_05up_rule', check_round_05up_rule),
    ('inexact_sticky_flags', check_inexact_sticky_flags),
    ('default_traps_and_inexact_trap', check_default_traps_and_inexact_trap),
    ('division_by_zero_trap_off', check_division_by_zero_trap_off),
    ('invalid_op_and_snan', check_invalid_op_and_snan),
    ('prec_vs_literal_quantize', check_prec_vs_literal_quantize),
    ('localcontext_nesting_restore', check_localcontext_nesting_restore),
]
if __name__ == '__main__':
    results = []
    failures = []
    for key, fn in checks:
        ok, detail = run_safe(fn)
        results.append((key, ok))
        if not ok:
            failures.append(key + ': ' + detail)
    assert len(results) == 10
    assert all(all(ch == '_' or 'a' <= ch <= 'z' or '0' <= ch <= '9' for ch in k) and k[0].islower() and k[0].isalpha() for k, _ in results)
    if not all(v is True for _, v in results):
        for f in failures:
            sys.stderr.write(f + '\n')
        sys.exit(1)
    for k, _ in results:
        sys.stdout.write(k + '=true\n')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
context_defaults=true
direction_rounding_family=true
half_rounding_family=true
round_05up_rule=true
inexact_sticky_flags=true
default_traps_and_inexact_trap=true
division_by_zero_trap_off=true
invalid_op_and_snan=true
prec_vs_literal_quantize=true
localcontext_nesting_restore=true
```

![decimal Context 实战：舍入矩阵、粘滞旗标与浮点护栏 终端实测输出截图](/images/python-decimal-context-traps-flags-rounding-modes-output.png)

先看上下文默认模型与精度参数的两组边界证据。`context_defaults=true` 确认本机 Python 3.13.10 中 `Context()` 初始 `prec` 为 `28`、`Emax` 为 `999999`、`Emin` 为 `-999999`、`rounding` 为常量 `ROUND_HALF_EVEN`；以 `ROUND_` 开头的常量恰好 8 个。`traps` 与 `flags` 各有 9 个键且键集合一致，9 个名字排序后是 `Clamped`、`DivisionByZero`、`FloatOperation`、`Inexact`、`InvalidOperation`、`Overflow`、`Rounded`、`Subnormal`、`Underflow`，键全部是 `DecimalException` 子类对象；默认只有 `DivisionByZero`、`InvalidOperation`、`Overflow` 三个陷阱为 `True`，初始非 `False` 旗标数为 `0`。用字符串索引 `ctx.flags` 实测抛 `KeyError`，所以方括号里必须传类名。`prec_vs_literal_quantize=true` 则厘清了 `prec` 的职责：`prec` 为 4 下 `123456789.123456` 构造后字符串长度仍是 16、系数 15 位完全没被截断，而在 `localcontext` 里对它做一元正号 `+d` 或用 `ctx.plus` 才应用上下文舍入得到 `1.235E+8`，用 `format` 加 `f` 格式输出才是定点串 `123500000`。`prec` 管总有效数字位数而 `quantize` 管目标指数位：`prec` 为 3 下 `12345` 加 `1` 得 `1.23E+4`，`quantize` 到 `0.01` 保留两位小数得 `1.23`；但 `prec` 为 2 下量化 `2` 到 `0.01` 因结果 `2.00` 需 3 位有效数字超过 `prec` 而抛 `InvalidOperation`，这是大金额配小精度上下文量化的常见暗坑。

8 种舍入模式的结果矩阵最能纠正望文生义的直觉。`direction_rounding_family=true` 验证了方向族四个常量只看方向不看离中点多近：`2.1` 在 `CEILING`、`FLOOR`、`DOWN`、`UP` 下分别得 `3`、`2`、`2`、`3`；负数 `-2.1` 则分别是 `-2`、`-3`、`-2`、`-3`。`CEILING` 永远朝正无穷靠拢，所以负数 `-2.1` 靠到 `-2`；`FLOOR` 朝负无穷掉到 `-3`；`DOWN` 是朝零截断成 `-2`；`UP` 是远离零进位到 `-3`，把 `ROUND_UP` 理解成中文的向上四舍五入在负数上会直接差一档。`half_rounding_family=true` 显示半数族在 `2.1`、`2.4` 等非中点上三者都正常按距离最近处理得到 `2`，区别只在恰好卡中点：`2.5` 下 `HALF_UP`、`HALF_DOWN`、`HALF_EVEN` 分别为 `3`、`2`、`2`，`3.5` 下变成 `4`、`3`、`4`，`-2.5` 下为 `-3`、`-2`、`-2`，`-3.5` 下为 `-4`、`-3`、`-4`。`HALF_EVEN` 在 `2.5` 取偶数 `2` 而在 `3.5` 取偶数 `4`，奇偶交替让中点舍入长期累加时不偏向单一方向，这也是 `Context` 默认选它的原因。`round_05up_rule=true` 则实测钉死了最冷门的第 8 种模式：`3.5` 的 `05UP` 结果是 `3` 而不是直觉猜测的 `2`，`2.5` 是 `2`，`-2.5` 是 `-2`；`1.04` 量化到 `0.1` 得 `1.1`（`DOWN` 得 `1.0`），`1.14` 与 `1.15` 量化到 `0.1` 都得 `1.1`，`0.04` 得 `0.1`，`10.4` 到个位甚至也得 `11`。它的真实规则是先用 `DOWN` 朝零舍入，再看这个中间结果 `digits` 的最后一位数字，是 `0` 或 `5` 就改走远离零的 `UP` 结果，否则保留 `DOWN`。脚本用整百刻度从 `-0.60` 到 `0.60` 的输入在三种量化指数下共 363 组值把规则模型与真实 `ROUND_05UP` 逐格对比全部吻合；`digits` 末位是结果系数末位而非数值个位，所以 `15` 量化到 `1E+1` 位朝零结果是系数为 `1` 的 `1E+1` 得保持 `10`，而 `51` 朝零得系数为 `5` 的 `5E+1` 会进成 `60`。

`flags` 与 `traps` 的分离设计是 `Context` 的灵魂，三组输出把它的状态机演示得很完整。`inexact_sticky_flags=true` 显示 `prec` 为 3 下 `1` 除以 `3` 正常返回 `0.333` 不抛异常，但 `Inexact` 与 `Rounded` 两个旗标同时变 `True`，非零旗标数恰好为 `2`；随后做完全精确的 `1.0` 加 `2.0` 得到 `3.0`，`Inexact` 依然保持 `True`，这就是粘滞语义——它记录的是自上次清零以来这段时间窗内是否发生过信号，而不是仅反映最后一次运算；调用 `clear_flags()` 后两个旗标才一起复位。把 `1.2300` 量化到 `0.01` 得 `1.23` 的对照则再次证明只删尾零时 `Rounded` 为 `True` 而 `Inexact` 为 `False`。`default_traps_and_inexact_trap=true` 验证了默认三个陷阱各自触发对应的 `InvalidOperation`（负数开方）、`DivisionByZero`（除以零）和 `Overflow`（`prec` 为 3、`Emax` 为 2 下 `10` 的 `10` 次幂，无论 `ctx.power` 还是 `localcontext` 里的乘方运算符），且这些异常既是 `ArithmeticError` 子类也是 `DecimalException` 子类；手动把 `Inexact` 陷阱设为 `True` 后 `1` 除以 `3` 立即抛 `Inexact` 异常而不返回近似值，同时 `Inexact` 和 `Rounded` 旗标也被同步置位，把陷阱关回 `False` 后相同计算立即恢复返回 `0.333`。`localcontext_nesting_restore=true` 补充了上下文生命周期保证：全局 `prec` 基准 `28`，外层设 `10`、内层设 `2`，退出内层恢复外层 `10`，全部退出恢复全局 `28`；把自定义 `prec` 为 7 的 `custom` 传给 `localcontext` 时，块内 `cc` 是副本，块内把 `cc.prec` 改成 `3`、`traps` 里的 `Inexact` 开关打开后，退出块再查原 `custom` 仍是 `prec` 为 `7` 且 `Inexact` 陷阱为 `False`，不会污染外部对象。

最后一组基础检查把视野放到非有限特殊值与 IEEE 语义上。`division_by_zero_trap_off=true` 证明关掉 `DivisionByZero` 陷阱后，`ctx.divide(Decimal(1), Decimal(0))` 返回正无穷 `Infinity`，满足 `is_infinite()` 且大于 `0`，而 `Decimal(-1)` 除以 `0` 返回负无穷 `-Infinity`，两种情况都会把 `flags` 里的 `DivisionByZero` 置为 `True`，说明关陷阱只是把异常报告换成了 IEEE 特殊值加状态旗标，并没有让信号凭空消失。`invalid_op_and_snan=true` 则完整对照了静默 NaN 与信令 NaN 的行为差异：在关闭 `InvalidOperation` 陷阱的上下文里负数开方返回 `repr` 为 `Decimal('NaN')` 的静默结果，`is_nan` 为 `True` 而 `is_snan` 为 `False`，同时 `InvalidOperation` 旗标置 `True`；`Decimal('sNaN')` 光构造本身完全合法不报错，`is_snan` 为 `True`，但一旦放进 `ctx.add` 参与算术，默认陷阱下立刻抛 `InvalidOperation`，关掉 `InvalidOperation` 陷阱后则被静音成普通 NaN（`is_snan` 变 `False`）并置起 `InvalidOperation` 旗标。相反用字面量 `NaN` 构造的静默非数做同样加法，在默认陷阱开启下既不抛异常也不置 `InvalidOperation` 旗标（顺带提醒：静默非数字面量是 `NaN`，写成 `qNaN` 字符串构造在本机实测会因解析语法错误抛 `InvalidOperation`）。这组差异正好解释了 `sNaN` 的工程用途：把它当作数据加载阶段的污染哨兵植入，让任何意外使用在默认策略下立刻报警，或在宽容策略下留下 `InvalidOperation` 旗标供事后追踪，而普通 `NaN` 只负责安静传播已有的未知值。

## 常见报错与排查对照

`Context` 相关报错表面上都是异常，根因却分属信号陷阱、类型系统、映射协议和精度宽度四类。下面这张对照表把最常踩的几类异常现象、触发机制与可操作的修复方向整理在一起，帮助你在看到报错名时先判断该调参数、改键的写法还是改数据入口，而不是盲目关掉全部陷阱让脏结果静默流入下游。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| InvalidOperation（负数开方或量化） | 默认 InvalidOperation 陷阱开启，负数开方或 quantize 结果有效总位数超过 ctx.prec | 检查数值合法性并给量化上下文留足 prec；非致命分支才考虑关陷阱并改查 NaN 与旗标 |
| TypeError（Decimal 与 float 相加） | 二元算术运算符从不隐式转换 float，报错类型与 FloatOperation 陷阱开关无关 | 在数据入口用字符串或整数构造 Decimal，禁止把未经转换的 float 带进十进制公式 |
| KeyError（索引 ctx.flags 或 traps） | 把信号名写成字符串键，或试图给映射赋一个缺键的字典，SignalDict 拒绝非法键 | 索引时传信号类对象如 Inexact；构造时传全部 9 键字典或用列表指定开启的陷阱 |
| ValueError（对 flags 调 clear） | SignalDict 继承 MutableMapping，clear 逐键删除触发不可删键保护 | 复位状态标志一律调用 ctx.clear_flags()，不要用 flags.clear() 或 del 删除信号键 |
| Inexact 异常中断循环批处理 | 显式打开了 ctx.traps 里的 Inexact 开关，导致任何非精确除法直接抛异常而不返回近似值 | 批处理优先让 Inexact 陷阱保持 False 用 flags 整批检查，仅复核子批次时临时开陷阱 |
| 金额字符串出现 E 科学计数法 | 按 prec 舍入后有效位数对齐到较高指数位，str 默认以科学计数法输出结果 | 对外展示或写入接口文本时改用 format(d, "f") 固定点格式输出，保留实际数值 |
| 线程池里精度退回默认 28 位 | 线程池工作线程的 decimal 上下文独立初始化，不会继承提交任务线程的 localcontext | 把 with localcontext(预设上下文) 写进工作函数内部，不要在提交方外层单独包裹 |
| 构造 Decimal 后有效数字超长或变 28 位 | 直接 Decimal(float) 保留完整二进制展开而 ctx.create_decimal(float) 按 prec 舍入 | 统一改用字符串构造入口；开启 FloatOperation 陷阱可在 float 构造混入时直接抛错 |

## FloatOperation 护栏盲区与并发上下文隔离

进阶脚本压测 `Context` 的底层映射协议与多线程边界：`SignalDict` 实时视图与不可删键约束、`Context` 构造器 `traps` 参数整体替换默认陷阱的副作用、`FloatOperation` 护栏的拦截路径与盲区、`Overflow` 与 `Underflow` 开关陷阱后的回报、`Clamped` 表示调整信号、`DefaultContext` 模板对新线程的作用，以及 `ThreadPoolExecutor` 的上下文传递方案。

```python
import sys
import sys
import threading
import traceback
from concurrent.futures import ThreadPoolExecutor
from decimal import (
    Decimal, Context, localcontext, getcontext, DefaultContext, DecimalException,
    Inexact, Rounded, FloatOperation, DivisionByZero, InvalidOperation,
    Overflow, Underflow, Subnormal, Clamped,
)
import decimal

def run_safe(fn):
    try:
        return bool(fn()), ''
    except Exception:
        return False, traceback.format_exc(limit=4).replace('\n', ' | ')

def check_ctx_dict_live_and_key_rules():
    ctx = Context(prec=3)
    ctx.divide(Decimal(1), Decimal(3))
    if not ctx.flags[Inexact] or not ctx.flags[Rounded]:
        return False
    ctx.flags[Inexact] = False
    if ctx.flags[Inexact] or not ctx.flags[Rounded]:
        return False
    saved = ctx.flags
    saved[Inexact] = True
    if not ctx.flags[Inexact]:
        return False
    try:
        ctx.flags.clear()
        return False
    except ValueError as e:
        if 'signal keys cannot be deleted' not in str(e):
            return False
    try:
        ctx.traps.clear()
        return False
    except ValueError:
        pass
    try:
        ctx.flags = {}
        return False
    except KeyError:
        pass
    all_false = {k: False for k in ctx.traps}
    ctx.traps = all_false
    return sum(1 for v in ctx.traps.values() if v) == 0 and len(ctx.traps) == 9

def check_traps_ctor_list_replaces_defaults():
    c_list = Context(traps=[Inexact, DivisionByZero])
    true_names = sorted(k.__name__ for k, v in c_list.traps.items() if v)
    replaced_ok = true_names == ['DivisionByZero', 'Inexact'] and len(c_list.traps) == 9
    c_dict = Context(traps={k: (k is Inexact) for k in c_list.traps})
    dict_ok = [k.__name__ for k, v in c_dict.traps.items() if v] == ['Inexact']
    partial_rejected = False
    try:
        Context(traps={Inexact: True})
    except KeyError:
        partial_rejected = True
    inexact_still_trapped = False
    try:
        c_list.divide(Decimal(1), Decimal(3))
    except Inexact:
        inexact_still_trapped = True
    nan_no_raise = c_list.sqrt(Decimal(-1))
    c_dz_only = Context(traps=[DivisionByZero])
    div_13_ok = str(c_dz_only.divide(Decimal(1), Decimal(3))) == '0.3333333333333333333333333333'
    special_ok = inexact_still_trapped and nan_no_raise.is_nan() and c_list.flags[InvalidOperation] and div_13_ok and c_dz_only.traps[InvalidOperation] is False
    c_copy_src = Context(prec=7)
    c_copy = Context(prec=7, traps=c_copy_src.traps)
    c_copy.traps[Inexact] = True
    indep = not c_copy_src.traps[Inexact] and c_copy.traps[Inexact]
    c_method_copy = c_copy_src.copy()
    c_method_copy.prec = 11
    copy_method_ok = c_copy_src.prec == 7 and c_method_copy.prec == 11
    return all([replaced_ok, dict_ok, partial_rejected, special_ok, indep, copy_method_ok])

def check_float_operation_guard_matrix():
    c_off = Context()
    c_off.traps[FloatOperation] = False
    c_off.clear_flags()
    d_cre = c_off.create_decimal(0.1)
    cre_ok = str(d_cre) == '0.1000000000000000055511151231' and len(d_cre.as_tuple().digits) == 28 and c_off.flags[FloatOperation] is True
    c_on = Context()
    c_on.traps[FloatOperation] = True
    cre_err = False
    try:
        c_on.create_decimal(0.1)
    except FloatOperation as e:
        cre_err = isinstance(e, ArithmeticError) and isinstance(e, DecimalException)
    with localcontext() as lc:
        lc.traps[FloatOperation] = False
        lc.clear_flags()
        d_dir = Decimal(0.1)
        dir_ok = len(d_dir.as_tuple().digits) == 55 and lc.flags[FloatOperation] is True and str(d_dir).startswith('0.10000000000000000555')
        lc.traps[FloatOperation] = True
        ctor_trap_err = False
        try:
            Decimal(0.1)
        except FloatOperation:
            ctor_trap_err = True
    expected_from_float = str(Decimal(0.1))
    with localcontext() as lc2:
        lc2.traps[FloatOperation] = True
        mix_t = False
        try:
            _ = Decimal('1.1') + 0.1
        except TypeError as e:
            mix_t = 'unsupported operand type(s) for +' in str(e)
        float_ok_under_trap = float(Decimal('1.1')) == 1.1
        from_float_ok_under_trap = str(Decimal.from_float(0.1)) == expected_from_float
    int_mix_ok = Decimal('1.1') + 1 == Decimal('2.1')
    lc3_off = Context()
    lc3_off.traps[FloatOperation] = False
    mix_f = False
    try:
        with localcontext(lc3_off):
            _ = Decimal('1.1') + 0.1
    except TypeError:
        mix_f = True
    return all([cre_ok, cre_err, dir_ok, ctor_trap_err, mix_t, float_ok_under_trap, from_float_ok_under_trap, int_mix_ok, mix_f])

def check_exponent_bounds_overflow_underflow():
    c_ov = Context(prec=3, Emax=2)
    ov_err = False
    try:
        c_ov.power(Decimal(10), Decimal(10))
    except Overflow:
        ov_err = True
    c_ov_off = Context(prec=3, Emax=2)
    c_ov_off.traps[Overflow] = False
    c_ov_off.clear_flags()
    ov_val = c_ov_off.power(Decimal(10), Decimal(10))
    ov_off_ok = ov_val.is_infinite() and str(ov_val) == 'Infinity' and c_ov_off.flags[Overflow] is True
    cu_exact = Context(prec=3, Emin=-2)
    cu_exact.clear_flags()
    r_exact = cu_exact.multiply(Decimal('0.001'), Decimal('0.1'))
    exact_sub_ok = str(r_exact) == '0.0001' and cu_exact.flags[Subnormal] and not cu_exact.flags[Underflow] and not cu_exact.flags[Inexact]
    cu_inex = Context(prec=3, Emin=-2)
    cu_inex.clear_flags()
    r_inex = cu_inex.multiply(Decimal('0.001234'), Decimal('0.1'))
    inex_sub_ok = str(r_inex) == '0.0001' and cu_inex.flags[Underflow] and cu_inex.flags[Subnormal] and cu_inex.flags[Inexact] and cu_inex.flags[Rounded]
    cu_trap = Context(prec=3, Emin=-2, traps=[Underflow])
    und_trap_err = False
    try:
        cu_trap.multiply(Decimal('0.001234'), Decimal('0.1'))
    except Underflow:
        und_trap_err = True
    return all([ov_err, ov_off_ok, exact_sub_ok, inex_sub_ok, und_trap_err])

def check_clamped_signal_and_representation():
    c_def = Context()
    default_clamp_zero = c_def.clamp == 0 and not c_def.flags[Clamped]
    cc = Context(prec=3, Emax=5, clamp=1)
    cc.clear_flags()
    v = cc.power(Decimal('1E+2'), Decimal('2'))
    v_eq = v == Decimal('10000') and str(v) == '1.0E+4' and v.as_tuple().exponent == 3
    flags_set = [k.__name__ for k, fl in cc.flags.items() if fl]
    only_clamped = flags_set == ['Clamped'] and not cc.flags[Inexact]
    cc_plain = Context(prec=3, Emax=5, clamp=0)
    cc_plain.clear_flags()
    v_plain = cc_plain.power(Decimal('1E+2'), Decimal('2'))
    plain_no_flag = str(v_plain) == '1E+4' and v_plain.as_tuple().exponent == 4 and not any(cc_plain.flags.values())
    return default_clamp_zero and v_eq and only_clamped and plain_no_flag

def check_defaultcontext_template_vs_threads():
    g_before = getcontext().prec
    orig_def = DefaultContext.prec
    out = []
    try:
        DefaultContext.prec = 9
        t = threading.Thread(target=lambda: out.append(getcontext().prec))
        t.start()
        t.join()
        thread_init_prec = out[0]
        main_prec_unchanged = getcontext().prec == g_before == 28
    finally:
        DefaultContext.prec = orig_def
    new_t2 = []
    t2 = threading.Thread(target=lambda: new_t2.append(getcontext().prec))
    t2.start()
    t2.join()
    restored_for_later_threads = new_t2[0] == orig_def
    with ThreadPoolExecutor(max_workers=1) as ex:
        with localcontext(Context(prec=15)):
            pool_init = ex.submit(getcontext).result().prec
    pool_independent = pool_init == 28
    return thread_init_prec == 9 and main_prec_unchanged and restored_for_later_threads and pool_independent

def check_thread_local_precision_isolation():
    results = {}
    lock = threading.Lock()
    def worker(p):
        with localcontext(Context(prec=p)) as c:
            val = str(c.divide(Decimal(1), Decimal(7)))
            tname_differs = getcontext() is not Context()
            with lock:
                results[p] = val
    threads = [threading.Thread(target=worker, args=(p,)) for p in (4, 12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    sorted_list = sorted(results.items())
    expected_list = [(4, '0.1429'), (12, '0.142857142857')]
    same_obj_isolated = (Context(prec=3) is not Context(prec=3))
    return sorted_list == expected_list and getcontext().prec == 28 and same_obj_isolated

def check_threadpool_localcontext_propagation():
    def calc_with_prec(p):
        with localcontext(Context(prec=p)) as c:
            q_val = str(c.divide(Decimal(1), Decimal(7)))
            g_prec = getcontext().prec
            return (q_val, g_prec)
    with ThreadPoolExecutor(max_workers=2) as ex:
        f1 = ex.submit(calc_with_prec, 5)
        f2 = ex.submit(calc_with_prec, 10)
        r1 = f1.result()
        r2 = f2.result()
    ok_vals = r1 == ('0.14286', 5) and r2 == ('0.1428571429', 10)
    main_untouched = getcontext().prec == 28
    return ok_vals and main_untouched

def check_decimal_exception_hierarchy_arithmetic_catch():
    classes = [Inexact, Rounded, FloatOperation, DivisionByZero, InvalidOperation, Overflow, Underflow, Subnormal, Clamped]
    all_sub = all(issubclass(c, DecimalException) and issubclass(c, ArithmeticError) for c in classes)
    caught = []
    ctx = Context(prec=3)
    ctx.traps = {k: True for k in ctx.traps}
    for fn in (
        lambda: ctx.divide(Decimal(1), Decimal(3)),
        lambda: ctx.divide(Decimal(1), Decimal(0)),
        lambda: ctx.sqrt(Decimal(-1)),
        lambda: ctx.create_decimal(0.5),
    ):
        try:
            fn()
        except ArithmeticError as e:
            caught.append(type(e).__name__)
    expected_caught = {'Inexact', 'DivisionByZero', 'InvalidOperation', 'FloatOperation'}
    narrow_only_inexact = False
    ctx2 = Context(prec=3, traps=[Inexact])
    try:
        ctx2.divide(Decimal(1), Decimal(3))
    except Inexact:
        narrow_only_inexact = True
    return all_sub and set(caught) == expected_caught and len(caught) == 4 and narrow_only_inexact

def check_signal_dict_mapping_type():
    from collections.abc import MutableMapping
    c = Context()
    ok_map = isinstance(c.traps, MutableMapping) and not isinstance(c.traps, dict) and type(c.traps).__name__ == 'SignalDict'
    return ok_map and all(isinstance(k, type) for k in c.traps) and c.traps.get('Inexact', None) is None and 'Inexact' not in c.traps and Inexact in c.traps

checks = [
    ('ctx_dict_live_and_key_rules', check_ctx_dict_live_and_key_rules),
    ('traps_ctor_list_replaces_defaults', check_traps_ctor_list_replaces_defaults),
    ('float_operation_guard_matrix', check_float_operation_guard_matrix),
    ('exponent_bounds_overflow_underflow', check_exponent_bounds_overflow_underflow),
    ('clamped_signal_and_representation', check_clamped_signal_and_representation),
    ('defaultcontext_template_vs_threads', check_defaultcontext_template_vs_threads),
    ('thread_local_precision_isolation', check_thread_local_precision_isolation),
    ('threadpool_localcontext_propagation', check_threadpool_localcontext_propagation),
    ('decimal_exception_hierarchy_arithmetic_catch', check_decimal_exception_hierarchy_arithmetic_catch),
    ('signal_dict_key_types', check_signal_dict_mapping_type),
]
if __name__ == '__main__':
    results = []
    failures = []
    for key, fn in checks:
        ok, detail = run_safe(fn)
        results.append((key, ok))
        if not ok:
            failures.append(key + ': ' + detail)
    assert len(results) == 10
    assert all(all(ch == '_' or 'a' <= ch <= 'z' or '0' <= ch <= '9' for ch in k) and k[0].islower() and k[0].isalpha() for k, _ in results)
    if not all(v is True for _, v in results):
        for f in failures:
            sys.stderr.write(f + '\n')
        sys.exit(1)
    for k, _ in results:
        sys.stdout.write(k + '=true\n')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ctx_dict_live_and_key_rules=true
traps_ctor_list_replaces_defaults=true
float_operation_guard_matrix=true
exponent_bounds_overflow_underflow=true
clamped_signal_and_representation=true
defaultcontext_template_vs_threads=true
thread_local_precision_isolation=true
threadpool_localcontext_propagation=true
decimal_exception_hierarchy_arithmetic_catch=true
signal_dict_key_types=true
```

先看清 `traps` 与 `flags` 底层映射的协议与构造器语义。`ctx_dict_live_and_key_rules=true` 验证了 `flags` 是实时映射：先通过除法让 `Inexact` 与 `Rounded` 同时置位，单独把 `ctx.flags[Inexact]` 赋为 `False` 后只有 `Inexact` 清零而 `Rounded` 仍为 `True`；把 `ctx.flags` 存进另一个变量再修改也能实时反映到上下文上。但调用 `clear()` 或 `traps.clear()` 都会抛 `ValueError`，错误消息含 `signal keys cannot be deleted`，因为 `MutableMapping` 的默认 `clear` 依赖逐键删除而信号键禁止移除；给 `ctx.flags` 赋空字典则抛 `KeyError`，赋全部 9 键且值全 `False` 的字典则成功，此时非 `False` 旗标数为 `0`。`signal_dict_key_types=true` 进一步确认该对象类型名是 `SignalDict`，属于 `collections.abc.MutableMapping` 但不是内置 `dict` 实例，所有键都是信号类对象；字符串不在键集合里，用 `get` 传字符串键会返回默认值而方括号索引会抛 `KeyError`。`traps_ctor_list_replaces_defaults=true` 暴露了危险的构造器覆盖语义：给 `Context` 的 `traps` 参数传只含 `Inexact` 与 `DivisionByZero` 的列表后，开启的陷阱就只有这两个，默认开启的 `InvalidOperation` 与 `Overflow` 被一并关闭。实测该上下文里 `1` 除以 `3` 抛 `Inexact`，负数开方却因 `InvalidOperation` 陷阱关闭而安静返回 `NaN` 并置 `InvalidOperation` 旗标；列表里只放 `DivisionByZero` 时 `1` 除以 `3` 正常返回 28 位近似值而 `1` 除以 `0` 仍抛 `DivisionByZero`。字典形式必须给全 9 个键，只传部分键字典会抛 `KeyError`。此外 `Context` 复制与 `traps` 传参都不会共享内部陷阱字典，独立副本改 `prec` 不影响原对象。

`float_operation_guard_matrix=true` 把 `FloatOperation` 护栏的精确拦截面与盲区逐格钉死。与整数混算是天然合法的：`Decimal('1.1')` 加整数 `1` 返回 `Decimal('2.1')`。但 `Decimal` 与 `float` 的二元加法不管 `traps` 里的 `FloatOperation` 是 `False` 还是 `True` 都抛同一个 `TypeError`，消息含 `unsupported operand type(s) for +`，说明二元算术运算符根本不进入隐式 `float` 转换，也不触发 `FloatOperation` 信号。`FloatOperation` 真正拦截的是从 `float` 构造 `Decimal` 的两条路径：第一条是 `ctx.create_decimal(0.1)`，陷阱关闭时按 `ctx.prec` 舍入浮点精确二进制值得到 28 位有效数字的 `0.1000000000000000055511151231` 并置 `FloatOperation` 旗标，陷阱开启时抛 `FloatOperation` 异常且它是 `ArithmeticError` 子类；第二条是直接构造 `Decimal(0.1)`，陷阱关闭时它不按 `prec` 截断，而是保留完整二进制展开共 55 位数字（`str` 以 `0.10000000000000000555` 开头一直展开到有限精确值），并且实测同样把当前局部上下文的 `FloatOperation` 旗标置为 `True`，而在 `localcontext` 里打开陷阱后调用 `Decimal(0.1)` 也会抛 `FloatOperation`。这正是 `create_decimal` 与直接构造最本质的区别：前者尊重 `prec` 后者保留全精度。护栏同时存在两个明确盲区：`Decimal.from_float(0.1)` 在陷阱开启时依然成功，反向的 `float(Decimal('1.1'))` 转回浮点也不被拦截，返回 `1.1`。所以在强合规金融代码里，把 `traps` 中 `FloatOperation` 设为 `True` 放进 `localcontext` 能抓出绝大多数误用构造入口的 `float` 混入，但若连 `from_float` 或函数返回值的隐式浮点都要杜绝，仍应在接口入口用 `isinstance` 做显式类型白名单校验。

指数边界与表示调整的三组测试补全了信号家族语义。`exponent_bounds_overflow_underflow=true` 显示 `Context` 设 `prec` 为 `3`、`Emax` 为 `2` 时计算 `10` 的 `10` 次幂默认抛 `Overflow`，关闭 `Overflow` 陷阱后返回 `Infinity` 并置 `Overflow` 旗标；在 `prec` 为 3、`Emin` 为 `-2` 下，`0.001` 乘 `0.1` 得精确结果 `0.0001`，因为指数低于 `Emin` 进入次正规区所以只置 `Subnormal` 旗标，`Underflow` 与 `Inexact` 都是 `False`；而 `0.001234` 乘 `0.1` 在次正规区放不下足够有效位，结果舍入为 `0.0001`，同时置起 `Underflow`、`Subnormal`、`Inexact`、`Rounded` 四个旗标。这说明 `Underflow` 信号不只是指数越界，而是要求次正规且发生非精确舍入；默认 `Underflow` 陷阱为 `False` 所以两式都返回值，若显式传 `traps` 列表只放 `Underflow` 打开陷阱，后者立刻抛 `Underflow` 异常。`clamped_signal_and_representation=true` 演示了最温和的 `Clamped` 信号：`Context()` 默认 `clamp` 为 `0` 且 `Clamped` 旗标为 `False`，同样 `1E+2` 的平方在 `clamp` 为 `0`、`Emax` 为 `5`、`prec` 为 `3` 下输出 `1E+4`（指数为 `4`）且不置任何旗标；而在 `clamp` 为 `1` 时输出 `1.0E+4`（指数变为 `3`、系数补一位小数），数值依然严格等于 `10000`，唯一置位的旗标是 `Clamped`，既不置 `Rounded` 也不置 `Inexact`，纯粹是指数表示法为适应上下文限制而做的规范化。

最后三组并发测试与异常继承链验证回答了多线程与兜底捕获怎么写才稳。`defaultcontext_template_vs_threads=true` 证明 `DefaultContext` 是新线程首次访问 `getcontext()` 时拷贝的模板：主线程把 `DefaultContext.prec` 临时改成 `9` 后新建的线程读到 `prec` 为 `9`，而主线程自身的 `prec` 保持 `28` 不变；恢复模板后后续新线程又读回 `28`，说明改模板只影响之后首次初始化上下文的线程，绝不回写已有线程。`thread_local_precision_isolation=true` 验证两个并发线程各自进入 `localcontext` 包裹不同精度 `Context` 后同时算 `1` 除以 `7`，按精度排序结果精确为精度 `4` 得 `0.1429`、精度 `12` 得 `0.142857142857` 的列表，两个上下文完全隔离，主线程 `prec` 仍为 `28`。`threadpool_localcontext_propagation=true` 则解决了线程池场景的真实痛点：在线程池工作函数内部用 `localcontext` 包裹精度 `5` 与精度 `10` 时，算 `1` 除以 `7` 分别得到 `0.14286` 与 `0.1428571429`，且函数内读到的 `getcontext().prec` 正好等于传入的 `5` 和 `10`，主线程退出任务后全局 `prec` 依旧是 `28`。也就是说提交任务方的 `with` 块不会穿透进线程池工作线程，上下文必须跟着任务逻辑走。收尾的 `decimal_exception_hierarchy_arithmetic_catch=true` 验证了全部 9 个信号类同时是 `DecimalException` 与 `ArithmeticError` 的子类，在一个把所有陷阱都打开的上下文里触发除法、除零、负数开方与浮点构造，外层只用 `except ArithmeticError` 就能依次捕获 `Inexact`、`DivisionByZero`、`InvalidOperation`、`FloatOperation` 四类，无需逐个 import 九个异常类；而 `Context` 的 `traps` 列表只放 `Inexact` 的窄口径用法也已单独验证可行。

## 注意事项与适用边界

- Context 的 traps 参数传列表或字典是整体替换默认陷阱而非追加，只传 [Inexact] 会把默认开启的 InvalidOperation、DivisionByZero、Overflow 陷阱一起关掉。
- FloatOperation 只拦 Decimal(float) 与 create_decimal(float)，不管二元混算与 from_float；严格防浮点仍要在入口拒绝 float 类型。
- prec 限制结果有效数字总位数而非小数位数，大数做 quantize 补零也会超宽；金额字符串对外输出统一用 format(d, "f") 定点格式。
- 不要让多个线程并发修改同一个 Context 实例属性，线程内局部调整放进 localcontext 副本，线程池任务必须在函数内部重新 localcontext。

