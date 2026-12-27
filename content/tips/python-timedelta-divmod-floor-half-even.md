---
title: timedelta 算术协议：divmod 向下取整与微秒舍入规则
slug: python-timedelta-divmod-floor-half-even
summary: timedelta 除法 / 与 // 按除数类型分派返回类型，微秒舍入采用四舍六入五成双，负数整除朝负无穷取整。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-08'
publishedAt: '2026-09-08'
tags:
- python
- datetime
- timedelta
- stdlib
---

本篇拆解 `datetime.timedelta` 在 `//`、`%`、`divmod`、`/`、乘浮点和跨类型比较下的真实算术协议，用本机 Python 3.13.10 实测结果纠正负数取模符号、返回类型分派与微秒舍入上的常见误算。

很多开发者第一次打印负时差的字符串或内部字段时会愣住：`timedelta(seconds=-5)` 存进对象的不是 `seconds` 等于 `-5`，而是 `days` 为 `-1`、`seconds` 为 `86395`、`microseconds` 为 `0`。这是因为 `timedelta` 的内部不变量强制 `0 <= seconds < 86400` 且 `0 <= microseconds < 1000000`，把负偏移折叠成「向前回退一整天再加上当天正秒数」。理解了这种归一化存储，再去看负数 `divmod` 的余数为什么带除数符号、`str` 为什么会输出 `-1 day, 23:59:55` 就不会觉得魔幻。

除法运算符在 `timedelta` 身上具有鲜明的「看右侧操作数分派返回类型」特征：两个 `timedelta` 相除 `/` 得到 `float` 比值，而 `timedelta / 整数` 得到 `timedelta`；同样是 `/`，`timedelta // timedelta` 得到 `int` 商，而 `timedelta // 整数` 得到的却是 `timedelta`。更微妙的是 `%` 和 `divmod` 只接受 `timedelta` 作除数，传整数会抛 `TypeError`——这三条不对称规则如果不亲测，很容易写出类型错位的间隔计算代码。

最后一个最容易被忽略但影响计费、限流与物理仿真精度的事实是舍入规则：`timedelta` 最小分辨率是 `1` 微秒，凡是乘浮点数、除以整数得到小数微秒或在构造器里传浮点微秒，都必须把结果压回整数微秒。Python 在这里采用的并不是五入，而是银行家舍入（round-half-to-even，四舍六入五成双）：`1` 微秒乘 `0.5` 变成 `0`，`5` 微秒乘 `0.5` 也变成 `2`，只有相邻的偶数微秒会被保留。下面所有结论都由真实脚本断言验证。

## 操作与核心参数

下面这段独立代码直接运行即可观察 `timedelta` 的核心算术输出：先打印 `-5` 秒的归一化字段元组与 `total_seconds()`，再用两组 `divmod` 展示 `int` 商与 `timedelta` 余数，并用恒等式 `q * d + r == n` 现场核对。

后半段并排对比同一组时间跨度除以整数与除以 `timedelta` 时的类型差异、`/` 与 `//` 在微秒余数上的最近舍入和向下取整差异，以及 `0.5` 倍浮点乘法与构造器浮点微秒的银行家舍入结果，最后演示与整数做 `==` 比较和 `<` 比较的不同表现。

```python
from datetime import timedelta as TD

def us(n):
    return TD(microseconds=n)

n = TD(seconds=-5)
print('normalized fields(-5s):', (n.days, n.seconds, n.microseconds), 'total_seconds:', n.total_seconds())

q, r = divmod(n, TD(seconds=3))
print('divmod(-5s, 3s):', (q, str(r)), 'types:', type(q).__name__, type(r).__name__, 'identity ok:', q * TD(seconds=3) + r == n)
print('divmod(10s, 3s):', divmod(TD(seconds=10), TD(seconds=3)))

t10 = TD(seconds=10)
d_int = t10 // 3
d_td = t10 // TD(seconds=3)
print('10s // int(3):', str(d_int), type(d_int).__name__, '| 10s // td(3s):', d_td, type(d_td).__name__)

print('10s / 2s ->', t10 / TD(seconds=2), type(t10 / TD(seconds=2)).__name__)
print('10s / 2 ->', str(t10 / 2), type(t10 / 2).__name__)

print('us * 0.5 table [1,3,5,7,9] ->', [(us(k) * 0.5 == us(v)) for k, v in zip([1, 3, 5, 7, 9], [0, 2, 2, 4, 4])])
print('ctor us float [2.5, 3.5, -2.5] ->', [TD(microseconds=k) == us(v) for k, v in [(2.5, 2), (3.5, 4), (-2.5, -2)]])

print('2us / 3 vs 2us // 3 ->', us(2) / 3 == us(1), us(2) // 3 == us(0))

print('td == 1 ->', TD(seconds=1) == 1, '| td == td ->', TD(seconds=1) == TD(milliseconds=1000))
try:
    TD(seconds=1) < 5
    print('td < 5 -> no error')
except TypeError as e:
    print('td < 5 raises ->', type(e).__name__)

try:
    divmod(TD(seconds=10), 3)
    print('divmod(td, int) -> no error')
except TypeError as e:
    print('divmod(td, int) raises ->', type(e).__name__)
```

| 实测舍入规则与边界行为 | 参与类型与返回值 | 实测舍入规则与边界行为 |
|---|---|---|
| `timedelta(seconds=...)` 构造器 | 构造器关键字参数支持整秒或浮点微秒数值输入 | 内部仅存非负 `seconds` 和 `microseconds` 字段，浮点微秒按四舍六入五成双取整 |
| `td1 / td2`（双 timedelta） | 两个 `timedelta` 相除返回 `float` 比值 | 按总微秒数做浮点比值得 `5.0` 等结果，除数为零时长抛 `ZeroDivisionError` |
| `timedelta / int` 或 `td / float` | `timedelta` 除以整数或浮点返回 `timedelta` 对象 | 小数微秒按最近舍入处理，遇 `0.5` 平局落到偶数微秒，除数 `0` 抛错 |
| `td1 // td2`（双 timedelta） | 两个 `timedelta` 整除返回 `int` 整数商 | 朝负无穷向下取整，负数商比截断结果小，余数问题需配合 `%` 一起理解 |
| `td // n`（timedelta 整除整数） | `timedelta` 整除以整数返回 `timedelta` 结果 | 结果向下取整到整微秒（floor 而非四舍五入），除数为负数同样朝负无穷压 |
| `td % td2` / `divmod(td1, td2)` | 取模或同时取商余，仅支持 `timedelta` 除数 | 返回 `timedelta` 或 `(int, timedelta)` 元组，余数符号跟除数一致，传 `int` 抛 `TypeError` |
| `td * f` / `td * int` 乘法 | 乘浮点或整数缩放时长，`bool` 也可作乘数 | 结果微秒数 round-half-to-even 到最近偶数微秒，`True` 当 `1`、`False` 当 `0` |

## 计费按毫秒费率折算微秒时的舍入与整除误差控制

设想一个在线服务的用量计费模块：网关采集到的调用时长用 `timedelta` 表示，最小非零单位是微秒，而计费规则按毫秒费率结算并需要按比例分摊到多个计费桶。业务还要求支持负向冲正（例如退款或撤销上一笔时长），负时长的扣费时间片划分必须与正时长使用同一套向下取整口径，否则月底对账会出现正负相抵不了的尾差。

在这种场景里第一步是先搞清楚商和余数的类型：需要「能切出几个完整时间片」时要用两个 `timedelta` 做 `//` 或 `divmod`，它们返回的是 `int` 商；如果误写成 `td // 1000`（传入整数 `1000`），拿到的还是一个 `timedelta` 而不是切片个数，后续拿去 `range` 会直接报 `TypeError`。第二步是利用 floor 语义天然对齐负数：`-5` 秒对 `3` 秒整除得 `-2`、余 `+1` 秒，恒等式 `q * d + r == n` 在正负数上都严格成立，所以切片数量向上多算一片的边界可以统一处理。

第三步是显式处理半微秒舍入：因为费率乘系数常会出现 `0.5` 微秒这种落在两个整数正中间的值，四舍六入五成双会让正奇数微秒乘 `0.5` 有时向零靠有时向远靠（`1` 微秒变 `0`，`3` 微秒变 `2`）。如果业务要求「宁少勿多」的保守计费，就不能直接依赖乘法自带舍入，而应先用整数微秒数做定点运算或显式 `math.floor`，并在代码注释里写明规则来源。对账导出也不要只看 `str(td)` 的时钟部分，负数显示成 `-1 day, 23:59:55` 很容易被人工误读成一天二十三小时。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
from datetime import timedelta


def safe(fn):
    try:
        return fn() is True
    except Exception:
        return False


def us(n):
    return timedelta(microseconds=n)


def raises(exc_type, fn):
    try:
        fn()
    except Exception as e:
        return type(e) is exc_type
    return False


def check_normalized_negative_storage_fields():
    t1 = timedelta(seconds=-5)
    t2 = timedelta(microseconds=-1)
    ok1 = (t1.days, t1.seconds, t1.microseconds) == (-1, 86395, 0) and t1.total_seconds() == -5.0
    ok2 = (t2.days, t2.seconds, t2.microseconds) == (-1, 86399, 999999) and t2.total_seconds() == -0.000001
    ts = [timedelta(seconds=s) for s in (-5, -86400, -86401, 0, 86399, 86400)]
    invariants = all(0 <= t.seconds < 86400 and 0 <= t.microseconds < 1000000 for t in ts)
    return ok1 and ok2 and invariants


def check_floordiv_td_returns_int_and_floor_quotient():
    d = timedelta(seconds=10)
    q = d // timedelta(seconds=3)
    q1 = timedelta(seconds=-1) // timedelta(seconds=3)
    q2 = us(-5) // timedelta(microseconds=3)
    return (
        type(q) is int and q == 3
        and type(q1) is int and q1 == -1
        and q2 == -2
        and (d // us(1000)) == 10000
    )


def check_mod_divmod_negative_follows_floor_rule():
    n = timedelta(seconds=-5)
    d = timedelta(seconds=3)
    q, r = divmod(n, d)
    q1, r1 = divmod(timedelta(seconds=-1), d)
    return (
        type(q) is int and type(r) is timedelta
        and q == -2 and r == timedelta(seconds=1)
        and q * d + r == n
        and (n % d) == timedelta(seconds=1)
        and q1 == -1 and r1 == timedelta(seconds=2)
        and (timedelta(seconds=-1) % d) == timedelta(seconds=2)
    )


def check_both_negative_divmod_and_identity():
    n = timedelta(seconds=-5)
    d = timedelta(seconds=-3)
    q, r = divmod(n, d)
    return (
        q == 1 and type(q) is int
        and r == timedelta(seconds=-2)
        and (r.days, r.seconds, r.microseconds) == (-1, 86398, 0)
        and q * d + r == n
        and (n % d).total_seconds() == -2.0
    )


def check_zero_divisor_all_div_ops_raise_zerodivision():
    td = timedelta(seconds=10)
    z = timedelta(0)
    checks = [
        lambda: td / 0,
        lambda: td // 0,
        lambda: td % z,
        lambda: td // z,
        lambda: td / z,
        lambda: divmod(td, z),
    ]
    return all(raises(ZeroDivisionError, f) for f in checks)


def check_truediv_by_td_float_vs_by_number_timedelta():
    td10 = timedelta(seconds=10)
    r1 = td10 / timedelta(seconds=2)
    r2 = td10 / timedelta(seconds=3)
    d1 = td10 / 2
    return (
        type(r1) is float and r1 == 5.0
        and type(r2) is float and r2 == 10 / 3 and round(r2, 12) == 3.333333333333
        and type(d1) is timedelta and d1 == timedelta(seconds=5)
        and (td10 / -2) == timedelta(seconds=-5)
    )


def check_floordiv_by_int_returns_timedelta_floor_us():
    td10 = timedelta(seconds=10)
    a = td10 // 3
    b = td10 // 4
    c = us(2) // 3
    return (
        type(a) is timedelta and a == timedelta(seconds=3, microseconds=333333)
        and type(b) is timedelta and b == timedelta(seconds=2, microseconds=500000)
        and c == timedelta(0) and type(c) is timedelta
    )


def check_half_even_multiply_exact_binary_fraction():
    pos = [us(n) * 0.5 for n in (1, 3, 5, 7, 9)]
    neg = [us(-n) * 0.5 for n in (1, 3, 5, 7)]
    quarter = [us(n) * 0.25 for n in (2, 6, 10)]
    return (
        pos == [us(0), us(2), us(2), us(4), us(4)]
        and neg == [us(0), us(-2), us(-2), us(-4)]
        and quarter == [us(0), us(2), us(2)]
    )


def check_constructor_float_us_rounds_to_even():
    vals = [timedelta(microseconds=x) for x in (0.5, 1.5, 2.5, 3.5, -0.5, -1.5, -2.5)]
    expected = [us(0), us(2), us(2), us(4), us(0), us(-2), us(-2)]
    return vals == expected and vals[5] == us(-2) and vals[5].microseconds == 999998


def check_cross_type_eq_lenient_vs_lt_typeerror():
    t = timedelta(seconds=1)
    eq_ok = (t == 1) is False and (t != 1) is True and (t == '1s') is False and (t == 1.0) is False and (t == timedelta(milliseconds=1000)) is True
    lt_err = raises(TypeError, lambda: t < 5)
    le_err = raises(TypeError, lambda: t <= 5.0)
    gt_err = raises(TypeError, lambda: 5 < t)
    return eq_ok and lt_err and le_err and gt_err


results = [
    ('normalized_negative_storage_fields', safe(check_normalized_negative_storage_fields)),
    ('floordiv_td_returns_int_and_floor_quotient', safe(check_floordiv_td_returns_int_and_floor_quotient)),
    ('mod_divmod_negative_follows_floor_rule', safe(check_mod_divmod_negative_follows_floor_rule)),
    ('both_negative_divmod_and_identity', safe(check_both_negative_divmod_and_identity)),
    ('zero_divisor_all_div_ops_raise_zerodivision', safe(check_zero_divisor_all_div_ops_raise_zerodivision)),
    ('truediv_by_td_float_vs_by_number_timedelta', safe(check_truediv_by_td_float_vs_by_number_timedelta)),
    ('floordiv_by_int_returns_timedelta_floor_us', safe(check_floordiv_by_int_returns_timedelta_floor_us)),
    ('half_even_multiply_exact_binary_fraction', safe(check_half_even_multiply_exact_binary_fraction)),
    ('constructor_float_us_rounds_to_even', safe(check_constructor_float_us_rounds_to_even)),
    ('cross_type_eq_lenient_vs_lt_typeerror', safe(check_cross_type_eq_lenient_vs_lt_typeerror)),
]

if not all(v for _, v in results):
    print('FAILED CHECKS: ' + ', '.join(k for k, v in results if not v))
    raise SystemExit(1)

for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
normalized_negative_storage_fields=true
floordiv_td_returns_int_and_floor_quotient=true
mod_divmod_negative_follows_floor_rule=true
both_negative_divmod_and_identity=true
zero_divisor_all_div_ops_raise_zerodivision=true
truediv_by_td_float_vs_by_number_timedelta=true
floordiv_by_int_returns_timedelta_floor_us=true
half_even_multiply_exact_binary_fraction=true
constructor_float_us_rounds_to_even=true
cross_type_eq_lenient_vs_lt_typeerror=true
```

![timedelta 算术协议：divmod 向下取整与微秒舍入规则 终端实测输出截图](/images/python-timedelta-divmod-floor-half-even-output.png)

basic 脚本首先把存储归一化与整除/取模的 floor 语义钉死。`normalized_negative_storage_fields=true` 验证 `timedelta(seconds=-5)` 的 `(days, seconds, microseconds)` 精确等于 `(-1, 86395, 0)`、`total_seconds()` 为 `-5.0`，而 `timedelta(microseconds=-1)` 的字段为 `(-1, 86399, 999999)` 且 `total_seconds()` 为 `-0.000001`；对一组跨越正负与整天边界的 `timedelta` 检查 `0 <= seconds < 86400` 和 `0 <= microseconds < 1000000` 全部成立。这正是理解后续所有负数运算的钥匙：对象的逻辑值由 `days * 86400 + seconds` 秒再加微秒共同决定，不是单独看 `seconds` 字段的正负。

接着看整除与取模的类型和方向。`floordiv_td_returns_int_and_floor_quotient=true` 验证 `10s // 3s` 返回 `int` 值 `3`（`type(q) is int` 确认不是 `bool` 或子类），`-1s // 3s` 返回 `-1`，`us(-5) // us(3)` 返回 `-2`，而 `10s // us(1000)`（`us(1000)` 是 `1` 毫秒）返回整数 `10000`。`mod_divmod_negative_follows_floor_rule=true` 给出本篇最容易被写错的负数样例：对 `n = timedelta(seconds=-5)` 与 `d = timedelta(seconds=3)` 做 `divmod`，得到 `q = -2`（`int`）和 `r = timedelta(seconds=1)`（`timedelta`），满足恒等式 `q * d + r == n`（`-2 * 3 + 1 = -5`），同时 `n % d` 也等于 `timedelta(seconds=1)`；而对 `-1` 秒除以 `3` 秒则得商 `-1`、余数 `timedelta(seconds=2)`——余数符号跟着正除数走为正，绝不是 `math.fmod` 那种跟被除数符号走的截断余数。`both_negative_divmod_and_identity=true` 补了双负数情况：`-5` 秒与 `-3` 秒相除商为 `1`（因为 `(-5)/(-3)` 是 `1.667` 向下取整为 `1`），余数是 `timedelta(seconds=-2)`，其归一化字段元组为 `(-1, 86398, 0)`，同样满足 `1 * (-3) + (-2) = -5`。

异常与除法返回类型分派由中间三项检查覆盖。`zero_divisor_all_div_ops_raise_zerodivision=true` 实测了六种写法：`td / 0`、`td // 0`、`td % z`、`td // z`、`td / z`、`divmod(td, z)`（其中 `z = timedelta(0)`）全部捕获到精确类型 `type(e) is ZeroDivisionError`，没有哪一种会静默返回 `0` 或 `inf`。`truediv_by_td_float_vs_by_number_timedelta=true` 展示 `/` 的双重身份：两个 `timedelta` 相除 `10s / 2s` 得到精确浮点 `5.0` 且 `type(r1) is float`，`10s / 3s` 等于 Python 的 `10 / 3` 浮点值且四舍五入到小数点后十二位是 `3.333333333333`；而 `10s / 2`（除以整数）返回 `timedelta(seconds=5)`，除以 `-2` 也照样得到负的 `timedelta(seconds=-5)`。`floordiv_by_int_returns_timedelta_floor_us=true` 钉死了最容易猜错的 `// int`：它返回的确实是 `timedelta` 而不是 `int`！`10s // 3` 结果是 `timedelta(seconds=3, microseconds=333333)`（即 `0:00:03.333333`，总微秒 `10000000 // 3 = 3333333` 向下取整到整微秒），`10s // 4` 是 `timedelta(seconds=2, microseconds=500000)`，而 `2us // 3` 向下压成 `timedelta(0)`。

微秒级银行家舍入与跨类型比较是 basic 最后三条断言的核心。`half_even_multiply_exact_binary_fraction=true` 专门选用 `0.5` 和 `0.25` 这种在二进制浮点里完全精确可表示的乘数，彻底排除二进制浮点近似干扰：`1us, 3us, 5us, 7us, 9us` 乘 `0.5` 理论值是 `0.5, 1.5, 2.5, 3.5, 4.5` 微秒，实际全部落在相邻偶数上变成 `[0, 2, 2, 4, 4]` 微秒——注意 `5us` 乘 `0.5` 得 `2us` 而不是四舍五入直觉里的 `3us`！负数 `-1, -3, -5, -7` 微秒乘 `0.5` 对应 `[0, -2, -2, -4]` 微秒；乘 `0.25` 时 `2, 6, 10` 微秒理论为 `0.5, 1.5, 2.5` 也都压成 `[0, 2, 2]`。`constructor_float_us_rounds_to_even=true` 证明构造器 `timedelta(microseconds=...)` 收浮点参数时用同一套规则：`0.5, 1.5, 2.5, 3.5, -0.5, -1.5, -2.5` 分别变成 `[0, 2, 2, 4, 0, -2, -2]` 微秒（其中 `-2` 微秒字段的 `microseconds` 分量显示为 `999998`）。最后 `cross_type_eq_lenient_vs_lt_typeerror=true` 揭示相等性与大小比较的不对称：`timedelta(seconds=1)` 与 `1`、`1.0`、`'1s'` 用 `==` 比较全得 `False`、用 `!=` 得 `True`，不抛异常；与 `timedelta(milliseconds=1000)` 比 `==` 得 `True`（跨单位同值相等）；但只要用 `<`、`<=` 或反向 `5 < t` 跟数字比较，立刻全部抛 `TypeError`。

## 常见报错与排查对照

下面汇总 `timedelta` 在混合类型运算、负数格式化与除零场景中常见报错或反直觉现象的原因和处理方案，便于快速对照定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `td < 5` 抛 `TypeError` | 大小比较运算符不支持 `timedelta` 与数值混比 | 先确认两侧都转为 `timedelta` 再比较，需要秒数先调 `total_seconds()` |
| `timedelta` 与整数用 `==` 得 False | `==` 对非 `timedelta` 类型宽容返回 False 而不抛错 | 不要把与 `0` 比较写成 `td == 0`，应写 `td == timedelta(0)` 或 `bool(td)` |
| `divmod(td, 3)` 抛 `TypeError` | `divmod` 和 `%` 只接受 `timedelta` 作除数 | 求余数先 `divmod(td, timedelta(seconds=3))`，要整数秒再单独换算 |
| `td // 3` 结果不是整数 | `//` 右侧是整数时返回向下取整后的 `timedelta` | 想要整秒商先转总微秒整数再 `//`，或改用两个 `timedelta` 相整除 |
| `5us * 0.5` 得到 `2us` 非 `3us` | 非整数微秒采用四舍六入五成双到偶数微秒 | 计费要求固定方向舍入时改用整数微秒定点计算后自行处理进位 |
| 负数 `str(td)` 看起来像正时间 | 归一化存储把 `-5s` 显示为 `-1 day, 23:59:55` | 展示带符号小时用 `td.total_seconds()` 换算，或看 `days` 是否为负 |
| 除数为零触发 `ZeroDivisionError` | `timedelta(0)` 或整数 `0` 在除法取模中都抛错 | 除法前判断 `if divisor != timedelta(0):` 守卫除数非零 |

## 乘除混合分派、整数微秒还原与序列排序边界

进阶脚本把 basic 里点到为止的分派不对称展开成可核对的实测矩阵：`//` 除以负整数和负 `timedelta` 的类型与数值分歧、`/` 除以整数时的最近偶数舍入与 `//` 向下取整的直接对照、`divmod` 拒绝整数除数的全部组合，以及浮点除以浮点构造器的精度差异。

同时覆盖字符串格式化（`str` 与 `repr`）、加减法与反向运算的类型门槛、`bool` 作为 `int` 子类参与乘法的特殊表现、`timedelta` 乘字符串为什么两边都报 `TypeError`、一元正负号与 `abs` 和 `bool()` 的行为，以及如何用 `timedelta(microseconds=1)` 做除数无损还原出精确整数微秒数并配合排序比较。

```python
from datetime import timedelta


def safe(fn):
    try:
        return fn() is True
    except Exception:
        return False


def us(n):
    return timedelta(microseconds=n)


def raises(exc_type, fn):
    try:
        fn()
    except Exception as e:
        return type(e) is exc_type
    return False


def check_mod_and_divmod_int_divisor_raise_typeerror():
    td = timedelta(seconds=10)
    return (
        raises(TypeError, lambda: td % 3)
        and raises(TypeError, lambda: divmod(td, 3))
        and raises(TypeError, lambda: 3 % td)
        and raises(TypeError, lambda: 30 // td)
    )


def check_int_divisor_negative_floor_vs_td_divisor():
    td10 = timedelta(seconds=10)
    by_int = td10 // -3
    by_td = td10 // timedelta(seconds=-3)
    return (
        type(by_int) is timedelta
        and (by_int.days, by_int.seconds, by_int.microseconds) == (-1, 86396, 666666)
        and by_int == us(-3333334)
        and type(by_td) is int and by_td == -4
    )


def check_truediv_by_int_rounds_nearest_half_even():
    pairs = [(us(2) / 3, us(1), us(2) // 3, us(0)),
             (us(5) / 3, us(2), us(5) // 3, us(1)),
             (us(8) / 3, us(3), us(8) // 3, us(2))]
    div2 = [us(1) / 2, us(3) / 2, us(5) / 2, us(-5) / 2]
    div2_ok = div2 == [us(0), us(2), us(2), us(-2)]
    return all(a == b and c == d and type(a) is timedelta for a, b, c, d in pairs) and div2_ok


def check_negative_str_format_and_repr_fields():
    t = timedelta(seconds=-5)
    return (
        str(t) == '-1 day, 23:59:55'
        and repr(t) == 'datetime.timedelta(days=-1, seconds=86395)'
        and str(timedelta(seconds=-1, microseconds=-1)) == '-1 day, 23:59:58.999999'
        and str(timedelta(seconds=3661)) == '1:01:01'
    )


def check_add_sub_reflected_and_type_boundaries():
    t5 = timedelta(seconds=5)
    t8 = timedelta(seconds=8)
    diff = t5 - t8
    return (
        diff == timedelta(seconds=-3) and (diff.days, diff.seconds) == (-1, 86397)
        and (t5 + t8) == timedelta(seconds=13)
        and raises(TypeError, lambda: t5 + 5)
        and raises(TypeError, lambda: 5 + t5)
        and raises(TypeError, lambda: t5 - 5)
        and (2 * t5) == timedelta(seconds=10) and (t5 * 2) == timedelta(seconds=10)
        and (0.5 * t5) == timedelta(seconds=2.5)
    )


def check_bool_multiplier_is_int_subclass_behavior():
    t3 = timedelta(seconds=3)
    return (
        (t3 * True) == t3
        and (True * t3) == t3
        and (t3 * False) == timedelta(0)
        and (False * t3) == timedelta(0)
        and (t3 * 0) == timedelta(0)
        and (t3 * -2) == timedelta(seconds=-6)
        and issubclass(bool, int)
    )


def check_timedelta_times_str_and_str_times_td_typeerror():
    t = timedelta(seconds=3)
    return (
        raises(TypeError, lambda: t * 'x')
        and raises(TypeError, lambda: 'x' * t)
        and ('x' * 2 == 'xx')
        and (t * 2 == timedelta(seconds=6))
    )


def check_unary_abs_neg_and_bool_conversion():
    t = timedelta(seconds=-5)
    z = timedelta(0)
    return (
        abs(t) == timedelta(seconds=5)
        and (-t) == timedelta(seconds=5)
        and (-timedelta(seconds=5)) == t
        and (+t) == t
        and bool(z) is False and bool(us(1)) is True and bool(t) is True
    )


def check_exact_microsecond_recovery_via_floor_us_unit():
    unit = timedelta(microseconds=1)
    vals = [timedelta(seconds=-5), timedelta(microseconds=-1), timedelta(0), timedelta(days=1, microseconds=7)]
    recovered = [t // unit for t in vals]
    expected = [-5000000, -1, 0, 86400000007]
    return (
        recovered == expected
        and all(type(x) is int for x in recovered)
        and all(us(x) == t for x, t in zip(recovered, vals))
    )


def check_ordering_between_timedeltas_and_sort_min_max():
    seq = [timedelta(seconds=3), timedelta(seconds=-5), timedelta(0), timedelta(milliseconds=500)]
    ordered = sorted(seq)
    return (
        (timedelta(seconds=-5) < timedelta(0) < timedelta(seconds=2)) is True
        and ordered == [timedelta(seconds=-5), timedelta(0), timedelta(milliseconds=500), timedelta(seconds=3)]
        and min(seq) == timedelta(seconds=-5)
        and max(seq) == timedelta(seconds=3)
    )


results = [
    ('mod_and_divmod_int_divisor_raise_typeerror', safe(check_mod_and_divmod_int_divisor_raise_typeerror)),
    ('int_divisor_negative_floor_vs_td_divisor', safe(check_int_divisor_negative_floor_vs_td_divisor)),
    ('truediv_by_int_rounds_nearest_half_even', safe(check_truediv_by_int_rounds_nearest_half_even)),
    ('negative_str_format_and_repr_fields', safe(check_negative_str_format_and_repr_fields)),
    ('add_sub_reflected_and_type_boundaries', safe(check_add_sub_reflected_and_type_boundaries)),
    ('bool_multiplier_is_int_subclass_behavior', safe(check_bool_multiplier_is_int_subclass_behavior)),
    ('timedelta_times_str_and_str_times_td_typeerror', safe(check_timedelta_times_str_and_str_times_td_typeerror)),
    ('unary_abs_neg_and_bool_conversion', safe(check_unary_abs_neg_and_bool_conversion)),
    ('exact_microsecond_recovery_via_floor_us_unit', safe(check_exact_microsecond_recovery_via_floor_us_unit)),
    ('ordering_between_timedeltas_and_sort_min_max', safe(check_ordering_between_timedeltas_and_sort_min_max)),
]

if not all(v for _, v in results):
    print('FAILED CHECKS: ' + ', '.join(k for k, v in results if not v))
    raise SystemExit(1)

for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
mod_and_divmod_int_divisor_raise_typeerror=true
int_divisor_negative_floor_vs_td_divisor=true
truediv_by_int_rounds_nearest_half_even=true
negative_str_format_and_repr_fields=true
add_sub_reflected_and_type_boundaries=true
bool_multiplier_is_int_subclass_behavior=true
timedelta_times_str_and_str_times_td_typeerror=true
unary_abs_neg_and_bool_conversion=true
exact_microsecond_recovery_via_floor_us_unit=true
ordering_between_timedeltas_and_sort_min_max=true
```

第一项先揭开 `timedelta` 运算符分派里最尖锐的不对称。`mod_and_divmod_int_divisor_raise_typeerror=true` 证实 `td % 3`、`divmod(td, 3)`、`3 % td`、甚至 `30 // td` 四种写法全部抛 `TypeError`（`type(e) is TypeError`）。把这条和 basic 里 `td // 3` 成功返回 `timedelta` 放在一起看，结论非常清晰：`__floordiv__` 单独兼容了整数除数并返回新的 `timedelta`，而 `__mod__` 和 `__divmod__` 根本没有实现与整数的混合分派，反向的 `int // timedelta` 也没有注册。所以写「每段多少微秒」的批量切分代码时，不能想当然地把整除表达式随手改成 `divmod(td, 3)`，那一步就会炸。

接下来两项对比除法与整除在数值方向上的精细差异。`int_divisor_negative_floor_vs_td_divisor=true` 对同一个 `10` 秒分别执行 `td10 // -3` 与 `td10 // timedelta(seconds=-3)`：前者除以整数 `-3`，返回 `timedelta`，总微秒是 `-10000000 // 3 = -3333334`（floor 朝负无穷多压 `1` 微秒），对应字段 `(days=-1, seconds=86396, microseconds=666666)`；后者除以 `timedelta` 除数，返回 `int` `-4`（因为 `10 / (-3)` 是 `-3.333...` 向下取整为 `-4`）。一个是 `-3.333334` 秒的时间长度，一个是 `-4` 倍的整数倍率，数值相近却单位完全不同。`truediv_by_int_rounds_nearest_half_even=true` 则证明 `td / int` 用的是「最近舍入」而不是向下取整：`2us / 3` 得 `1us`（理论 `0.667` 四舍到 `1`）而 `2us // 3` 得 `0us`；`5us / 3` 得 `2us`（理论 `1.667`）而 `5us // 3` 得 `1us`；`8us / 3` 得 `3us` 而 `8us // 3` 得 `2us`。除以 `2` 时同样验证银行家平局：`1us/2 -> 0us`、`3us/2 -> 2us`、`5us/2 -> 2us`、`-5us/2 -> -2us`，全部精确落在偶数微秒上。

字符串可读性与加减乘法边界的四条检查填补了日常踩坑区。`negative_str_format_and_repr_fields=true` 实测 `str(timedelta(seconds=-5))` 是 `'-1 day, 23:59:55'`，`repr` 是 `'datetime.timedelta(days=-1, seconds=86395)'`，而 `timedelta(seconds=-1, microseconds=-1)` 的字符串是 `'-1 day, 23:59:58.999999'`，`timedelta(seconds=3661)` 的字符串是 `'1:01:01'`（小时不满两位不补前导零）。`add_sub_reflected_and_type_boundaries=true` 验证两个 `timedelta` 相减 `5s - 8s` 得 `-3` 秒（字段元组 `(-1, 86397)`）与相加 `13s` 正常，但 `t5 + 5`、`5 + t5`、`t5 - 5` 全抛 `TypeError`；乘法反向 `2 * t5` 与 `t5 * 2` 都得 `10` 秒，浮点左乘 `0.5 * t5` 得 `2.5` 秒。`timedelta_times_str_and_str_times_td_typeerror=true` 专门澄清了字符串重复的错觉：`'x' * 2` 确实是 `'xx'`，但 `timedelta * str` 和 `str * timedelta` 两种顺序全部抛 `TypeError`，不会因为 Python 支持字符串乘整数就把时间跨度也当成可重复对象。

最后四条检查把布尔乘数、真值判断、无损整数微秒换算和排序行为收束完整。`bool_multiplier_is_int_subclass_behavior=true` 验证 `timedelta(seconds=3) * True` 与 `True * timedelta(seconds=3)` 都得原值 `3` 秒，乘 `False` 两种顺序都得 `timedelta(0)`——因为 `issubclass(bool, int)` 为真，`bool` 在乘法分派里被当作整数 `1` 和 `0` 处理。`unary_abs_neg_and_bool_conversion=true` 确认 `abs` 与一元负号对 `-5` 秒都得到 `+5` 秒、一元 `+` 保持原值，而真值测试 `bool(timedelta(0))` 是 `False`、`bool(1us)` 和 `bool(-5s)` 都是 `True`——注意负时长在 `if td:` 里也是真值，想判断「严格正向时长」必须写 `td > timedelta(0)`。`exact_microsecond_recovery_via_floor_us_unit=true` 给出一个非常实用的工程技巧：用 `timedelta(microseconds=1)` 作除数执行 `t // unit`，由于 `timedelta` 内部本就只存整数微秒，`//` 的结果就是精确整除的 `int` 微秒总数，对 `[-5s, -1us, 0, 1天+7us]` 得到 `[-5000000, -1, 0, 86400000007]` 且 `type(x) is int`，反向 `timedelta(microseconds=x)` 还能逐个还原回完全相等的 `timedelta`。这比 `total_seconds()` 返回 `float` 更稳，不会受双精度浮点 53 位有效尾数在大时长下的精度损失影响。最后 `ordering_between_timedeltas_and_sort_min_max=true` 验证同为 `timedelta` 之间 `<` 比较、`sorted`、`min`、`max` 全部按真实时间线大小正常工作，例如 `[3s, -5s, 0, 500ms]` 排序后是 `[-5s, 0, 500ms, 3s]`——前提是参与比较的双方都必须是 `timedelta`。

## 注意事项与适用边界

- `timedelta // int` 返回向下取整到整微秒的 `timedelta`，而 `timedelta // timedelta` 才返回 `int` 商，两者返回类型不同勿混用。
- `/` 除以整数采用最近偶数微秒舍入而非向下取整，`//` 除以整数才是朝负无穷 floor，算时间切片前务必确认用的是哪一个运算符。
- `timedelta` 与 `int` 或 `str` 用 `==` 比较只返回 False 不抛错，但用 `<` 比较会抛 `TypeError`，混进排序集合前先统一类型。
- 乘法浮点系数优先选 `0.5`、`0.25` 等二进制精确小数；十进制小数秒数在二进制浮点下会有微小偏差，精确微秒运算建议先取整数微秒。

