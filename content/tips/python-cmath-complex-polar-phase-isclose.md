---
title: Python cmath：极坐标转换、相位分支切割与 isclose 容差陷阱
slug: python-cmath-complex-polar-phase-isclose
summary: cmath 统一返回复数，isclose 默认容差难过零点比较，相位受有符号零分支影响
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-16'
publishedAt: '2026-09-16'
tags:
- python
- cmath
- complex
- floating-point
- stdlib
---

Python 内置的 cmath 模块把数学函数延拓到复数域，与面向实数的 math 模块分工明确，但浮点残差、相位分支切割和容差比较三条规则与初学者的直觉差异很大，做信号、电气或控制计算前必须逐一弄清。

输入输出类型是最直观的分界线：cmath 函数把整数、浮点数乃至布尔值统一转成复数运算，返回值类型一律是 complex，例如对正实数开方也得到带零虚部的复数对象；反过来 math 模块只要收到虚部为零的复数参数也会直接抛 TypeError。极坐标转换函数 polar 与 rect 是模块级函数而非实例方法，前者返回幅值与弧度辐角的二元组，后者按极坐标构造复数。由于 pi 本身是双精度近似值，三角函数与指数运算不会产出精确的零，把微小残差当成计算错误直接判负，是复数仿真里最常见的误报源头。

相位分支切割与容差比较则是数学规则和 IEEE-754 细节叠加的地方：主值相位按惯例落在负 pi 到正 pi 之间，但在浮点世界里有符号零会把同一几何方向拆成正负两种边界值；isclose 默认只有相对容差而绝对容差为零，拿它检查预期值为零的误差向量几乎必然失败。本篇用本机实测数据把这些边界、公式与异常行为一次讲透。

## 操作与核心参数

下面这段核心代码覆盖五组对照：cmath 与 math 的类型和值域分工、rect 与 polar 的浮点残差、负实轴分支切割上有符号零对 phase 与 log 的影响、isclose 默认参数在近零比较中的失效与 abs_tol 修正，以及复数分类函数、双参数 log 和指数溢出的特殊表现。

```python
import cmath
import math

print('--- cmath 与 math 的类型和值域分工 ---')
print('cmath.sqrt(-4)=', cmath.sqrt(-4), 'cmath.sqrt(4)=', cmath.sqrt(4), type(cmath.sqrt(4)).__name__)
try:
    math.sqrt(1 + 0j)
except TypeError as e:
    print('math.sqrt(1+0j) 抛 TypeError:', e)

print('--- polar/rect 互逆与浮点残差 ---')
z = cmath.rect(2.0, math.pi / 2)
print('rect(2, pi/2) =', z, '实部精确为零?', z.real == 0.0)
print('实部用 math.isclose(abs_tol=1e-12):', math.isclose(z.real, 0.0, abs_tol=1e-12))
print('polar(rect(2, pi/3)) 幅值误差 <1e-15:', abs(cmath.polar(cmath.rect(2, math.pi / 3))[0] - 2.0) < 1e-15)

print('--- 负实轴分支切割与 IEEE-754 有符号零 ---')
zp, zn = complex(-1.0, 0.0), complex(-1.0, -0.0)
print('zp == zn ?', zp == zn, 'phase(zp)=', cmath.phase(zp), 'phase(zn)=', cmath.phase(zn))
print('copysign 区分虚部零符号:', math.copysign(1.0, zp.imag), math.copysign(1.0, zn.imag))
print('log(zp).imag 与 log(zn).imag:', cmath.log(zp).imag, cmath.log(zn).imag)

print('--- cmath.isclose 默认参数与近零陷阱 ---')
res = cmath.exp(1j * math.pi) + 1
print('欧拉恒等式残差 abs =', abs(res))
print('残差对 0 默认 isclose:', cmath.isclose(res, 0), '加 abs_tol=1e-12:', cmath.isclose(res, 0, abs_tol=1e-12))
print('0 对 1e-10j 默认:', cmath.isclose(0j, 1e-10j), '加 abs_tol=1e-9:', cmath.isclose(0j, 1e-10j, abs_tol=1e-9))
try:
    cmath.isclose(1 + 0j, 1 + 0j, rel_tol=-0.1)
except ValueError as e:
    print('负容差报错:', e)

print('--- 特殊值分类与双参数 log / 指数边界 ---')
mixed = complex(float('inf'), float('nan'))
print('complex(inf, nan) isinf/isnan/isfinite:', cmath.isinf(mixed), cmath.isnan(mixed), cmath.isfinite(mixed))
print('log(8, 2)=', cmath.log(8, 2), '双参数 log(0, 2)=', cmath.log(0, 2))
try:
    cmath.exp(710 + 0j)
except OverflowError as e:
    print('exp(710+0j) 抛 OverflowError:', e)
```

| 本机实测行为与边界注意点 | 签名与默认值规则 | 本机实测行为与边界注意点 |
|---|---|---|
| `cmath.sqrt(x)` 开方与类型规则 | 接受 int、float、complex，返回类型恒为 `complex` | `sqrt(-4)` 得 `2j`，`sqrt(4)` 得 `(2+0j)`，正实数开方同样返回复数对象 |
| `cmath.rect(r, phi)` 极坐标构造 | 按 `r * (cos(phi) + i*sin(phi))` 构造，phi 单位为弧度 | 接受负半径但不翻转角；`rect(2, pi/2)` 实部有约 `1.22e-16` 浮点残差 |
| `cmath.polar(z)` 极坐标分解 | 模块级函数返回 `(r, phi)` 二元组，幅值非负 | 幅值恒非负；负半径复数会规范化成正幅值加偏移 pi 的等价相位 |
| `cmath.phase(z)` 辐角主值 | 等价于 `atan2(z.imag, z.real)`，受分支切割约束 | 负实轴上虚部 `+0.0` 得正 pi，虚部 `-0.0` 得负 pi，两者相差 `2*pi` |
| `isclose` 的 `rel_tol` 参数 | 相对容差默认 `1e-09`，仅限关键字传参，必须非负 | 按两数幅值较大者放大允许误差，靠近零时相对项趋零失效 |
| `isclose` 的 `abs_tol` 参数 | 绝对容差默认 `0.0`，仅限关键字传参，必须非负 | 与零或近零残差比较必须显式给非零 `abs_tol`，否则默认几乎必判 False |
| `isnan`、`isinf`、`isfinite` 复数判定 | 作用于复数实部与虚部两个标量成分的组合状态 | 前两者任一成分成立即真，同一复数可同时 `isinf` 与 `isnan` 为 True |
| `cmath.log` 与 `cmath.exp` 边界 | `log(z[, base])` 支持第二底数参数；`exp` 按自然指数计算 | 双参数 `log` 换底走复数除法；`exp` 正部过大抛 `OverflowError` 不返回 inf |

## 信号处理仿真中校验滤波器频响相位与幅值的落地流程

假设你在写一个二阶滤波器或锁相环的频响验证脚本：用极坐标给出设计目标幅值和相位，用复数指数和代数式算出实际频响，再判断仿真结果是否落在设计容差内。很多工程师第一反应是把 `abs(actual - expected)` 与固定阈值比较，或者更直接地写 `phase_actual == expected_phase`，结果在负实轴附近和零点附近的频点上批量误报失败——要么因为实部残差没判零，要么因为相位跨过 `±pi` 分支切割线突然跳了 `2*pi`，要么因为目标幅值接近零导致相对容差失去作用。

用本篇这套方法可以把校验拆成稳定的三步。第一步是坐标与期望值的正确还原：用 `cmath.rect(r, phi)` 生成参考复数，极坐标往返只比较复数本身或幅值（`r >= 0` 时幅值直接比较），相位比较先检查参考幅值是否为零，非零相位差用模 `2*pi` 归一到 `(-pi, pi]` 区间消除分支跳变，不要拿原始相位弧度直接调 `isclose`。第二步是残差分类检查：先看目标是不是零点或接近零点，如果期望复数本身接近 `0j`，必须给 `cmath.isclose` 显式传一个非零 `abs_tol`（比如 `1e-9` 或按数值精度选 `1e-12`），或者先用 `abs(z)` 判断幅值残差；如果要检查的是某个特定分量的残差，如纯虚数 `2j` 的实部，就对 `z.real` 用 `math.isclose` 或 `abs(z.real) < 1e-12` 单独判断，不要把整个模长为 2 的复数拿去和 `0` 比。第三步是特殊值与异常兜底：仿真出现除零或非线性饱和后结果可能携带 `nan` 或 `inf`，用 `cmath.isfinite` 一次性确认实部虚部都有限（注意它同时遇到 `inf` 和 `nan` 成分都为 False），遇到大指数先捕获 `OverflowError` 而不是假设溢出会返回无穷大继续算。这样写出的频响测试既不会因浮点噪声乱红，也不会放过真正的相位翻转或数值发散。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import cmath
import math

TAU = 2.0 * math.pi


def grab_exc(fn, exc_type, needle=None):
    try:
        fn()
    except Exception as exc:
        if isinstance(exc, exc_type) and (needle is None or needle in str(exc)):
            return exc
    return None


def c01():
    assert cmath.sqrt(-1) == 1j and cmath.sqrt(-4) == 2j
    assert type(cmath.sqrt(-1)) is complex
    pos = cmath.sqrt(4)
    assert pos == 2 + 0j and type(pos) is complex
    assert type(cmath.sqrt(True)) is complex and cmath.sqrt(True) == 1 + 0j
    assert grab_exc(lambda: math.sqrt(-1), ValueError) is not None
    t_err = grab_exc(lambda: math.sqrt(1 + 0j), TypeError, 'must be real number, not complex')
    assert t_err is not None
    assert grab_exc(lambda: math.sin(1j), TypeError) is not None
    assert grab_exc(lambda: math.exp(1j), TypeError) is not None
    names = ('sqrt', 'exp', 'log', 'log10', 'polar', 'rect', 'phase', 'isclose',
             'isnan', 'isinf', 'isfinite', 'sin', 'cos', 'tan', 'acos', 'sinh')
    assert all(hasattr(cmath, n) for n in names)
    return True


def c02():
    r, phi = 2.0, math.pi / 3
    z = cmath.rect(r, phi)
    assert type(z) is complex
    r2, p2 = cmath.polar(z)
    assert abs(r2 - r) < 1e-15 and abs(p2 - phi) < 1e-15
    quad = cmath.rect(2.0, math.pi / 2)
    assert abs(quad.imag - 2.0) < 1e-15
    assert 0 < abs(quad.real) < 1e-15 and quad.real != 0.0 and quad != 2j
    r34, p34 = cmath.polar(3 + 4j)
    assert r34 == 5.0 and abs(p34 - math.atan2(4, 3)) < 1e-15
    assert cmath.polar(0) == (0.0, 0.0)
    assert cmath.phase(0) == 0.0
    return True


def c03():
    e = cmath.exp(1j * math.pi)
    assert abs(e.real - (-1.0)) < 1e-15 and 0 < abs(e.imag) < 1e-14
    assert e != -1
    euler_residual = e + 1
    assert abs(euler_residual) < 1e-12
    assert cmath.isclose(euler_residual, 0) is False
    assert cmath.isclose(euler_residual, 0, abs_tol=1e-12) is True
    quad = cmath.rect(2.0, math.pi / 2)
    assert abs(quad - 2j) < 1e-12
    assert abs(quad.real - 0.0) < 1e-12
    assert math.isclose(quad.real, 0.0, abs_tol=1e-12) is True
    return True


def c04():
    zp = complex(-1.0, 0.0)
    zn = complex(-1.0, -0.0)
    assert zp == zn
    pp = cmath.phase(zp)
    pn = cmath.phase(zn)
    assert pp == math.pi and pn == -math.pi
    assert abs((pp - pn) - TAU) < 1e-12
    assert math.copysign(1.0, zp.imag) == 1.0
    assert math.copysign(1.0, zn.imag) == -1.0
    assert math.copysign(1.0, -0.0) == -1.0 and math.copysign(1.0, 0.0) == 1.0
    lp = cmath.log(zp)
    ln = cmath.log(zn)
    assert lp.real == 0.0 and lp.imag == math.pi
    assert ln.real == 0.0 and ln.imag == -math.pi
    return True


def c05():
    samples = [1 + 0j, -1 + 0j, 0 + 1j, 0 - 1j, 3 - 4j, -3 - 4j, 0.01 + 0j]
    assert all(-math.pi < cmath.phase(z) <= math.pi for z in samples)
    assert cmath.phase(-1) == math.pi and cmath.phase(1j) == math.pi / 2
    assert all(abs(cmath.phase(z) - math.atan2(z.imag, z.real)) < 1e-15 for z in samples)
    log_neg = cmath.log(-1)
    assert log_neg.real == 0.0 and log_neg.imag == math.pi
    assert grab_exc(lambda: math.log(-1), ValueError) is not None
    log_neg100 = cmath.log(-100)
    assert abs(log_neg100.real - math.log(100)) < 1e-12
    assert abs(log_neg100.imag - math.pi) < 1e-12
    return True


def c06():
    assert cmath.isclose(1 + 1j, 1.000000000001 + 1j) is True
    assert cmath.isclose(0j, 1e-10j) is False
    assert cmath.isclose(0j, 1e-10j, abs_tol=1e-9) is True
    quad = cmath.rect(2, math.pi / 2)
    assert cmath.isclose(quad, 2j) is True
    assert cmath.isclose(quad, 2j, abs_tol=1e-12) is True
    pairs = [(1 + 1j, 1.0005 + 1j), (0j, 5e-10j), (1e6 + 0j, 1e6 + 500 + 0j), (2 + 3j, 2.01 + 3j)]
    for a, b in pairs:
        expected = abs(a - b) <= max(1e-3 * max(abs(a), abs(b)), 1e-9)
        assert cmath.isclose(a, b, rel_tol=1e-3, abs_tol=1e-9) == expected
        assert cmath.isclose(a, b, rel_tol=1e-3, abs_tol=1e-9) == cmath.isclose(b, a, rel_tol=1e-3, abs_tol=1e-9)
    assert cmath.isclose(0j, complex(2 ** -40, 0), rel_tol=0.0, abs_tol=2 ** -40) is True
    assert cmath.isclose(0j, complex(2 ** -40, 0), rel_tol=0.0, abs_tol=2 ** -41) is False
    kw = grab_exc(lambda: cmath.isclose(1 + 0j, 1 + 0j, 1e-5), TypeError, '2 positional arguments')
    assert kw is not None
    return True


def c07():
    e1 = grab_exc(lambda: cmath.isclose(1 + 0j, 1 + 0j, rel_tol=-0.1), ValueError, 'tolerances must be non-negative')
    e2 = grab_exc(lambda: cmath.isclose(1 + 0j, 1 + 0j, abs_tol=-1e-5), ValueError, 'tolerances must be non-negative')
    assert e1 is not None and e2 is not None and str(e1) == 'tolerances must be non-negative'
    inf = float('inf')
    nan = float('nan')
    assert cmath.isclose(complex(inf, 0), complex(inf, 0)) is True
    assert cmath.isclose(complex(inf, 0), complex(-inf, 0)) is False
    assert cmath.isclose(complex(inf, 1), complex(inf, 2)) is False
    assert cmath.isclose(complex(nan, 0), complex(nan, 0)) is False
    assert cmath.isclose(0j, 0j, abs_tol=0.0) is True
    return True


def c08():
    nan = float('nan')
    inf = float('inf')
    assert cmath.isnan(complex(nan, 0)) is True and cmath.isnan(complex(0, nan)) is True
    assert cmath.isnan(1 + 2j) is False and cmath.isnan(nan) is True
    assert cmath.isinf(complex(0, inf)) is True and cmath.isinf(complex(inf, 0)) is True
    assert cmath.isinf(complex(0, -inf)) is True
    assert cmath.isinf(complex(inf, nan)) is True
    assert cmath.isnan(complex(inf, nan)) is True
    assert cmath.isinf(1 + 2j) is False
    assert cmath.isfinite(1 + 2j) is True and cmath.isfinite(3.5) is True
    assert cmath.isfinite(complex(inf, 0)) is False
    assert cmath.isfinite(complex(1, nan)) is False
    assert cmath.isfinite(complex(nan, 0)) is False
    assert cmath.isfinite(complex(inf, nan)) is False
    return True


def c09():
    assert cmath.log(math.e, math.e) == 1 + 0j
    v = cmath.log(8, 2)
    assert type(v) is complex and v == 3 + 0j
    assert abs(cmath.log10(1000) - 3) < 1e-12
    assert abs(cmath.log(81, 3) - (4 + 0j)) < 1e-12
    big = cmath.exp(700 + 0j)
    assert cmath.isfinite(big) and big.real > 1e303
    e1 = grab_exc(lambda: cmath.exp(1000 + 0j), OverflowError, 'math range error')
    e2 = grab_exc(lambda: cmath.exp(710 + 0j), OverflowError, 'math range error')
    assert e1 is not None and e2 is not None and str(e1) == 'math range error'
    assert cmath.isfinite(cmath.exp(709 + 0j))
    return True


def c10():
    z = cmath.rect(-2.0, 0.0)
    assert z.real == -2.0 and z.imag == 0.0
    assert math.copysign(1.0, z.imag) == -1.0
    pr, pp = cmath.polar(z)
    assert pr == 2.0 and abs(pp + math.pi) < 1e-12
    assert abs(cmath.rect(-2.0, 0.0) - cmath.rect(2.0, math.pi)) < 1e-12
    ac = cmath.acos(2)
    assert type(ac) is complex and abs(ac.real) < 1e-12
    assert abs(ac.imag - (-1.3169578969248166)) < 1e-12
    assert grab_exc(lambda: math.acos(2), ValueError, 'math domain error') is not None
    return True


CHECKS = [
    ('complex_return_type_vs_math_domain', c01),
    ('polar_rect_roundtrip_and_float_residual', c02),
    ('euler_and_residual_needs_abs_tol', c03),
    ('phase_branch_cut_signed_zero', c04),
    ('phase_range_log_neg_and_atan2', c05),
    ('isclose_defaults_formula_and_keyword_only', c06),
    ('isclose_negative_tolerances_and_special_inf_nan', c07),
    ('isnan_isinf_isfinite_any_vs_both_semantics', c08),
    ('log_two_arg_base_and_exp_overflow', c09),
    ('rect_negative_radius_and_complex_domain_trig', c10),
]

results = []
for key, fn in CHECKS:
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))

if len(results) != 10 or not all(v for _, v in results):
    print('FAILED:' + ','.join(k for k, v in results if not v))
    raise SystemExit(1)

for key, _ in results:
    print(f'{key}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
complex_return_type_vs_math_domain=true
polar_rect_roundtrip_and_float_residual=true
euler_and_residual_needs_abs_tol=true
phase_branch_cut_signed_zero=true
phase_range_log_neg_and_atan2=true
isclose_defaults_formula_and_keyword_only=true
isclose_negative_tolerances_and_special_inf_nan=true
isnan_isinf_isfinite_any_vs_both_semantics=true
log_two_arg_base_and_exp_overflow=true
rect_negative_radius_and_complex_domain_trig=true
```

![Python cmath：极坐标转换、相位分支切割与 isclose 容差陷阱 终端实测输出截图](/images/python-cmath-complex-polar-phase-isclose-output.png)

先看类型与模块分工，`complex_return_type_vs_math_domain=true` 验证了两个模块最基本的契约差异。`cmath.sqrt(-1)` 返回 `1j`，`cmath.sqrt(-4)` 返回 `2j`，而且连正实数输入 `cmath.sqrt(4)` 返回的也是 `(2+0j)`，用 `type(...)` 检查精确类型名是 `'complex'`（不是 `'float'`），连布尔输入 `cmath.sqrt(True)` 都转成复数得到 `(1+0j)`。相反 `math` 模块坚守实数域：`math.sqrt(-1)` 抛 `ValueError`，而 `math.sqrt(1+0j)` 哪怕虚部恰好是 `0` 也直接抛 `TypeError`，消息为 `'must be real number, not complex'`；`math.sin(1j)` 与 `math.exp(1j)` 同样抛 `TypeError`，不会因为复数当前落在实轴上就放行。同时脚本核对了 `sqrt`、`exp`、`log`、`log10`、`polar`、`rect`、`phase`、`isclose`、`isnan`、`isinf`、`isfinite`、`sin`、`cos`、`tan`、`acos`、`sinh` 这些函数名在 `cmath` 顶层全部存在。选型原则一句话：几何长度、纯实数三角与统计用 `math`（它返回 `float`），信号相量、交流阻抗、控制极点与傅里叶复频域计算用 `cmath`。

极坐标与相位部分由 `polar_rect_roundtrip_and_float_residual=true`、`euler_and_residual_needs_abs_tol=true`、`phase_branch_cut_signed_zero=true` 和 `phase_range_log_neg_and_atan2=true` 四项支撑。`cmath.rect(2.0, math.pi/3)` 构造出复数后，再交给模块级函数 `cmath.polar` 解包二元组 `(r, phi)`，得到的幅值与弧度角和原值误差都小于 `1e-15`，3-4-5 直角三角形的 `polar(3+4j)` 幅值精确为 `5.0`、相位与 `atan2(4, 3)` 一致。但 `cmath.rect(2.0, math.pi/2)` 的几何预期是 `2j`，本机实际返回 `(1.2246467991473532e-16+2j)`：实部是 `1.22e-16` 量级的非零残差，`z.real == 0.0` 为 False、`z != 2j` 精确相等判断也不成立。欧拉公式 `cmath.exp(1j * math.pi)` 同样返回实部 `-1` 而虚部约 `1.22e-16` 的复数而非精确的 `-1`。出现残差是因为 `math.pi` 在双精度下只是 pi 的近似值，`cos(pi/2)` 算出来约为 `6.12e-17`，再乘半径 `2` 就放大成这个实部。要验证欧拉恒等式 `e^(i*pi) + 1 = 0` 的数值成立性，正确做法是算残差模长 `abs(e + 1) < 1e-12`（实测残差模长就是 `1.2246467991473532e-16`），而 `cmath.isclose(e + 1, 0)` 默认返回 False、加上 `abs_tol = 1e-12` 才返回 True，把「为什么近零残差不能用默认 isclose」直接演示了出来。

相位方面最精彩的是负实轴分支切割与 IEEE-754 有符号零的配合：`zp = complex(-1.0, 0.0)` 与 `zn = complex(-1.0, -0.0)` 用 `==` 比较结果为 True（Python 浮点规则 `-0.0 == +0.0`），但 `cmath.phase(zp)` 返回正 pi（`3.141592653589793`），`cmath.phase(zn)` 返回负 pi（`-3.141592653589793`），两者差值与 `2*pi` 的误差小于 `1e-12`。`cmath.log` 的主分支虚部严格跟随同一分支规则：`log(zp).imag` 等于 `+pi`、`log(zn).imag` 等于 `-pi`，且实部都是精确的 `0.0`。想在 `==` 分不出来时区分零的符号，Python 的 `math` 模块并没有 `signbit` 函数（本机实测 `hasattr(math, 'signbit')` 为 False），标准做法是用 `math.copysign(1.0, z.imag)`：对 `+0.0` 返回 `1.0`，对 `-0.0` 返回 `-1.0`。`cmath.phase` 与 `math.atan2(z.imag, z.real)` 数值一致（抽样点误差 `<1e-15`），`phase(-1)` 为正 pi、`phase(1j)` 为 `pi/2`、`phase(0)` 为 `0.0`；数学教科书把主值区间写成开下闭上 `(-pi, pi]` 是为了数学上不重复计方向，但在浮点实现里因为负零 `-0.0` 的存在，相位值能精确取到 `-math.pi`，所以本机浮点取值实际落在闭区间 `[-pi, pi]` 内，写区间断言时用 `-math.pi <= p <= math.pi` 才不会在负零样本上翻车。复数域自然延拓了对数的定义：`cmath.log(-1)` 返回纯虚数 `pi*j`（实部 `0.0`、虚部 `math.pi`），`cmath.log(-100)` 实部等于 `ln(100)`、虚部接近 `pi`（定义 `log(z) = ln|z| + i*arg(z)`），而 `math.log(-1)` 仍抛 `ValueError`。

`isclose` 的规则与陷阱在 `isclose_defaults_formula_and_keyword_only=true`、`isclose_negative_tolerances_and_special_inf_nan=true` 和 `isnan_isinf_isfinite_any_vs_both_semantics=true` 三项里全部落地。`cmath.isclose(a, b, *, rel_tol=1e-09, abs_tol=0.0)` 的两个容差参数都是仅限关键字参数（keyword-only），把第三个容差按位置传入（如 `isclose(a, b, 1e-5)`）会抛 `TypeError` 报只接受两个位置参数。判定公式实测与 `abs(a - b) <= max(rel_tol * max(abs(a), abs(b)), abs_tol)` 完全一致：对四组覆盖大数微差、近零小量和一般复数的样本矩阵，按公式算出的布尔值与 `isclose` 逐一相等，且交换 `a`、`b` 对称性成立；这里用的是复数模长距离 `abs(a - b)`。边界是包含等号的 `<=`：用二进制精确的 `2**-40` 作差值与 `abs_tol` 时返回 True，把 `abs_tol` 降到 `2**-41` 立刻变 False。默认参数下 `isclose(1+1j, 1.000000000001+1j)` 为 True（约 `1e-12` 的偏差被 `1e-9` 相对容差覆盖），但 `isclose(0j, 1e-10j)` 为 False——真值接近零时 `rel_tol * max(abs(a), abs(b))` 只有约 `1e-19`，远远小于差值 `1e-10`，加上 `abs_tol = 1e-9` 才变 True。还有一个特别容易写错的闭环细节：拿 `rect(2, pi/2)` 这个复数去和 `0` 比较，即便给 `abs_tol = 1e-12` 也是 False，因为它的距离是复数模长 `|1.22e-16 + 2j| = 2.0` 而不是实部残差；要测它接近目标 `2j` 用 `isclose(z, 2j)`（默认即 True），要单独测实部残差就对标量 `z.real` 用 `math.isclose(z.real, 0.0, abs_tol = 1e-12)`。参数校验上 `rel_tol` 或 `abs_tol` 传负数都抛 `ValueError`，精确消息是 `'tolerances must be non-negative'`。特殊值遵循 IEEE 754 规则：`complex(inf, 0)` 与自身 `isclose` 为 True，与 `-inf` 为 False，`complex(nan, 0)` 与自身也为 False（NaN 不与任何东西接近，包括它自己）。复数特殊值分类、对数底数与指数边界同样有大量细节。`isnan_isinf_isfinite_any_vs_both_semantics=true` 展示了复数版分类函数的作用域是实部与虚部两个标量：`isnan` 只要实部或虚部任意一个是 NaN 就返回 True，`isinf` 只要任意一个是无穷大就返回 True，而 `isfinite` 必须两个成分都有限才为 True。因此 `complex(inf, nan)` 这个组合值会同时满足 `cmath.isinf` 为 True、`cmath.isnan` 为 True、`cmath.isfinite` 为 False——对标量浮点数来说 `math.isinf` 与 `math.isnan` 互斥，但复数因为一个成分是无穷大另一个成分是 NaN，完全可能两个标志同时为 True，写健康状态分支时不能用「非 inf 即非 nan」之类的排他逻辑。`log_two_arg_base_and_exp_overflow=true` 确认了很多人以为 `cmath.log` 不支持的第二参数底数：两参 `cmath.log(x, base)` 返回 `complex` 类型，`log(math.e, math.e)` 精确等于 `(1+0j)`，`log(8, 2)` 在本机精确等于 `(3+0j)`，`log(81, 3)` 误差在 `1e-12` 内为 `4+0j`，`log10(1000)` 结果虚部为 `0`、实部是 `2.9999999999999996`（误差约 `4.4e-16` 而非精确 `3`，所以容差判断仍要用 `<1e-12` 而不是精确相等）。`cmath.exp` 在实部过大时不返回 `inf` 而是抛 `OverflowError`：`exp(700+0j)` 与 `exp(709+0j)` 还是有限复数，`exp(710+0j)` 和 `exp(1000+0j)` 都抛 `OverflowError` 且消息精确为 `'math range error'`（与 `math.exp` 的溢出报错文本一致）。最后 `rect_negative_radius_and_complex_domain_trig=true` 验证了 `rect` 不拒绝负半径：`rect(-2.0, 0.0)` 返回 `(-2-0j)`，实部 `-2.0`、虚部是负零 `-0.0`（`math.copysign(1.0, z.imag)` 为 `-1.0`），说明它直接按 `r*(cos + i*sin)` 乘法计算而不修正角度；随后 `polar` 对这个复数返回 `(2.0, -pi)` 附近的主值——幅值规范化为正 `2.0`、相位落到 `-pi`，几何上指向同一点，数值表示已经改变。同时 `cmath.acos(2)` 在实数反三角函数值域之外也不报错，而是返回纯虚部约为 `-1.3169578969248166`、实部为 `0` 的复数，而 `math.acos(2)` 抛 `ValueError` 报 `'math domain error'`，这正是交流电路和控制系统遇到复阻抗、超域增益时需要复数域函数的根本原因。

## 常见报错与排查对照

下表整理了在 Python 3.13.10 中使用 cmath 与 math 处理复数时最常见的异常、误报与数值假象，按现象给出根因与可直接套用的修正方式。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `math.sqrt` 遇复数抛 `TypeError` | 向 math 函数传了 complex 类型，即使虚部为 `0.0` 也会被拒 | 改用 `cmath.sqrt`；若确定只是实数标量先取实部并确认虚部可忽略 |
| `math.sqrt` 或 `log` 负实数报域错误 | `math` 的 `sqrt(-1)`、`log(-1)`、`acos(2)` 超出实数定义域 | 确需复数延拓结果时改用 `cmath.sqrt`、`cmath.log`、`cmath.acos` |
| `rect` 结果与纯虚数 `==` 判等失败 | `rect(2, pi/2)` 实部有约 `1.22e-16` 浮点残差，不是精确零 | 用 `cmath.isclose(z, 2j)` 或对 `z.real` 用 `abs` 小于阈值判残差 |
| 预期为零的误差默认 `isclose` 为 False | 默认 `abs_tol` 是 `0.0`，目标幅值接近零时相对容差项几乎为零 | 检查零附近残差时显式传 `abs_tol = 1e-9` 或 `abs_tol = 1e-12` |
| 负实轴附近相位突然跳变约 `2*pi` | 复数跨过负实轴分支切割线，辐角主值在正负 pi 之间切换 | 先确认两侧虚部零符号或用模 `2*pi` 的角度差归一化公式解缠 |
| `isclose` 传第三位置参数抛 `TypeError` | `rel_tol` 与 `abs_tol` 设计为仅限关键字参数，不能位置传 | 明确写成 `cmath.isclose(a, b, rel_tol=..., abs_tol=...)` 关键字形式 |
| 大指数计算直接抛 `OverflowError` | `exp` 实部超过约 709.78 时主动抛错而非返回 `inf` | 用 `try/except OverflowError` 捕获处理，或先对实部做标度平移 |
| `isclose` 容差传负数抛 `ValueError` | `rel_tol` 或 `abs_tol` 小于 `0`，两容差都必须非负 | 保证两个容差非负；若需相对误差设 `0` 改用纯 `abs_tol` 即可 |

## 有符号零边界、复数延拓恒等式与数值稳定性深挖

进阶脚本进一步组合 `atan2` 原点约定、平方根在负实轴两侧的虚部符号、相位跳变与模 `2*pi` 角度解缠、负半径与零半径的极坐标不变量、`isclose` 在精确二进制边界上的包含关系，以及大整数溢出、特殊值复合成分和双参数对数的底层差异。

```python
import cmath
import math

TAU = 2.0 * math.pi


def grab_exc(fn, exc_type, needle=None):
    try:
        fn()
    except Exception as exc:
        if isinstance(exc, exc_type) and (needle is None or needle in str(exc)):
            return exc
    return None


def wrap_angle(d):
    return (d + math.pi) % TAU - math.pi


def a01():
    combos = [(0.0, 0.0), (0.0, -0.0), (-0.0, 0.0), (-0.0, -0.0)]
    vals = []
    for x, y in combos:
        z = complex(x, y)
        p = cmath.phase(z)
        at = math.atan2(y, x)
        assert p == at
        vals.append(p)
    assert vals[0] == 0.0 and math.copysign(1.0, vals[0]) == 1.0
    assert vals[1] == 0.0 and math.copysign(1.0, vals[1]) == -1.0
    assert vals[2] == math.pi and vals[3] == -math.pi
    assert complex(-0.0, 0.0) == complex(0.0, 0.0)
    return True


def a02():
    s_pos = cmath.sqrt(complex(-4.0, 0.0))
    s_neg = cmath.sqrt(complex(-4.0, -0.0))
    assert s_pos == 2j and s_neg == -2j
    assert complex(-4.0, 0.0) == complex(-4.0, -0.0)
    assert s_pos != s_neg
    l_pos = cmath.log(complex(-1.0, 0.0))
    l_neg = cmath.log(complex(-1.0, -0.0))
    assert abs(l_pos.real) == 0.0 and abs(l_neg.real) == 0.0
    assert abs((l_pos.imag - l_neg.imag) - TAU) < 1e-12
    assert s_pos == -s_neg
    return True


def a03():
    z1 = cmath.rect(1.0, math.pi - 0.01)
    z2 = cmath.rect(1.0, -math.pi + 0.01)
    assert abs(z1 - z2) < 0.021
    p1 = cmath.phase(z1)
    p2 = cmath.phase(z2)
    assert abs(p1 - p2 - TAU) < 0.03
    assert cmath.isclose(p1, p2) is False
    wrapped = wrap_angle(p1 - p2)
    assert abs(wrapped - (-0.02)) < 1e-12
    assert abs(wrap_angle(0.0)) == 0.0 and abs(wrap_angle(TAU)) < 1e-12
    pts = [1 + 2j, -1 + 2j, -1 - 2j, 1 - 2j, 0.3 - 0.4j, -2.5 - 0.01j, 0.001 + 5j]
    assert all(abs(cmath.phase(z) - math.atan2(z.imag, z.real)) < 1e-15 for z in pts)
    return True


def a04():
    neg_radii = (-3.5, -2.0, -0.5)
    angles = (0.0, 0.7, -1.2, 2.5)
    for r in neg_radii:
        for phi in angles:
            z_neg = cmath.rect(r, phi)
            z_pos_flip = cmath.rect(abs(r), phi + math.pi)
            assert abs(z_neg - z_pos_flip) < 1e-12
            pr, pp = cmath.polar(z_neg)
            assert abs(pr - abs(r)) < 1e-15 and -math.pi <= pp <= math.pi
    for r in (0.25, 2.0, 10.5):
        for phi in (-2.0, -0.5, 0.0, 1.3, 2.9):
            pr, pp = cmath.polar(cmath.rect(r, phi))
            assert abs(pr - r) < 1e-14 and abs(wrap_angle(pp - phi)) < 1e-14
    for phi in (-2.0, -0.5, 1.3, 2.9):
        pr0, _ = cmath.polar(cmath.rect(0.0, phi))
        assert pr0 == 0.0
    return True


def a05():
    inf = float('inf')
    nan = float('nan')
    assert cmath.isclose(complex(inf, 0), complex(inf, 0)) is True
    assert cmath.isclose(complex(inf, 1), complex(inf, 1)) is True
    assert cmath.isclose(complex(inf, 1), complex(inf, 2)) is False
    assert cmath.isclose(complex(nan, 0), complex(nan, 0)) is False
    assert cmath.isclose(complex(inf, 0), complex(nan, 0)) is False
    assert cmath.isclose(1.0, 1.0 - 2 ** -20, rel_tol=2 ** -20, abs_tol=0.0) is True
    assert cmath.isclose(1.0, 1.0 - 2 ** -19, rel_tol=2 ** -20, abs_tol=0.0) is False
    grid = [0j, 1e-10j, -1e-10j, 1 + 1j, 1.0000001 + 1j, 100 + 50j, 100.001 + 50j]
    for a in grid:
        for b in grid:
            assert cmath.isclose(a, b, rel_tol=1e-5, abs_tol=1e-9) == cmath.isclose(b, a, rel_tol=1e-5, abs_tol=1e-9)
            expected = abs(a - b) <= max(1e-5 * max(abs(a), abs(b)), 1e-9)
            assert cmath.isclose(a, b, rel_tol=1e-5, abs_tol=1e-9) == expected
    assert cmath.isclose(0j, complex(nan, 0)) is False
    return True


def a06():
    inf = float('inf')
    nan = float('nan')
    e1 = grab_exc(lambda: cmath.isfinite(10 ** 400), OverflowError, 'int too large to convert to float')
    e2 = grab_exc(lambda: cmath.isnan(10 ** 400), OverflowError)
    assert e1 is not None and e2 is not None
    assert cmath.isfinite(10 ** 300) is True
    mixed = complex(inf, nan)
    assert cmath.isinf(mixed) is True and cmath.isnan(mixed) is True and cmath.isfinite(mixed) is False
    assert math.isinf(inf) and math.isnan(nan)
    assert cmath.isinf(float('-inf')) is True
    assert abs(cmath.phase(complex(inf, inf)) - math.pi / 4) < 1e-12
    assert math.isnan(cmath.phase(complex(nan, 1)))
    return True


def a07():
    ac = cmath.acos(2)
    assert abs(cmath.cos(ac) - 2) < 1e-12
    as_ = cmath.asin(-2)
    assert abs(cmath.sin(as_) - (-2)) < 1e-12
    assert grab_exc(lambda: math.acos(2), ValueError) is not None
    assert grab_exc(lambda: math.asin(-2), ValueError) is not None
    l_neg_base = cmath.log(8, -2)
    assert type(l_neg_base) is complex
    assert abs(l_neg_base - (cmath.log(8) / cmath.log(-2))) < 1e-12
    l10_neg = cmath.log10(-100)
    assert abs(l10_neg.real - 2.0) < 1e-12
    assert abs(l10_neg.imag - math.pi / math.log(10)) < 1e-12
    z = 5 + 7j
    assert abs(cmath.exp(cmath.log(z)) - z) < 1e-12
    return True


def a08():
    assert cmath.isfinite(cmath.exp(709 + 0j))
    e_pos = grab_exc(lambda: cmath.exp(710 + 0j), OverflowError, 'math range error')
    assert e_pos is not None
    under = cmath.exp(-1000 + 0j)
    assert under == 0j and type(under) is complex
    e_sin = grab_exc(lambda: cmath.sin(1000j), OverflowError, 'math range error')
    e_cosh = grab_exc(lambda: cmath.cosh(1000 + 0j), OverflowError, 'math range error')
    assert e_sin is not None and e_cosh is not None
    assert abs(cmath.sinh(0 + 0j)) == 0.0 and cmath.cosh(0) == 1 + 0j
    e_math_exp = grab_exc(lambda: math.exp(1000), OverflowError, 'math range error')
    assert e_math_exp is not None
    return True


def a09():
    pts = [1 + 2j, -3 - 4j, 0.001 + 0.002j, -1 + 0j, 5.5 - 2.25j, 0 + 1j, -0.5 + 0j, 10 - 0.1j]
    for z in pts:
        r, phi = cmath.polar(z)
        assert abs(r - abs(z)) < 1e-14 and abs(phi - cmath.phase(z)) < 1e-14
        assert abs(cmath.rect(r, phi) - z) < 1e-13
    zs = [1 + 2j, -0.5 + 3j, 2.3 - 1.7j, 0j, -1 - 0.5j]
    for z in zs:
        lhs_sin = cmath.sin(z)
        rhs_sin = (cmath.exp(1j * z) - cmath.exp(-1j * z)) / (2j)
        assert abs(lhs_sin - rhs_sin) < 1e-12
        lhs_cos = cmath.cos(z)
        rhs_cos = (cmath.exp(1j * z) + cmath.exp(-1j * z)) / 2
        assert abs(lhs_cos - rhs_cos) < 1e-12
    return True


def a10():
    e_div = grab_exc(lambda: (1 + 2j) / (0 + 0j), ZeroDivisionError, 'complex division by zero')
    assert e_div is not None
    e_log0 = grab_exc(lambda: cmath.log(0), ValueError, 'math domain error')
    e_log100 = grab_exc(lambda: cmath.log10(0), ValueError, 'math domain error')
    assert e_log0 is not None and e_log100 is not None
    e_base1 = grab_exc(lambda: cmath.log(8, 1), ValueError, 'math domain error')
    assert e_base1 is not None
    z_lognan = cmath.log(0, 2)
    assert z_lognan.real == -float('inf')
    assert cmath.isinf(z_lognan) is True and cmath.isnan(z_lognan) is True and cmath.isfinite(z_lognan) is False
    t_str = grab_exc(lambda: cmath.polar('1+2j'), TypeError, 'must be real number, not str')
    assert t_str is not None
    s2 = cmath.sqrt(2)
    assert type(s2) is complex and type(math.sqrt(2)) is float and abs(s2.real - math.sqrt(2)) < 1e-15
    assert grab_exc(lambda: math.log(0), ValueError) is not None
    return True


CHECKS = [
    ('signed_zero_origin_phase_matches_atan2', a01),
    ('sqrt_branch_cut_signed_zero_and_log_unwrap', a02),
    ('phase_branch_cut_proximity_vs_angle_wrap', a03),
    ('polar_rect_negative_radius_general_invariant', a04),
    ('isclose_symmetry_boundary_and_infinite_components', a05),
    ('classification_functions_overflow_on_huge_int_and_types', a06),
    ('domain_extension_acos_asin_and_log_bases', a07),
    ('exp_overflow_underflow_and_hyperbolic_limits', a08),
    ('euclidean_norm_polar_identity_and_trig_euler', a09),
    ('division_zero_log_zero_domain_and_math_interop', a10),
]

results = []
for key, fn in CHECKS:
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))

if len(results) != 10 or not all(v for _, v in results):
    print('FAILED:' + ','.join(k for k, v in results if not v))
    raise SystemExit(1)

for key, _ in results:
    print(f'{key}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
signed_zero_origin_phase_matches_atan2=true
sqrt_branch_cut_signed_zero_and_log_unwrap=true
phase_branch_cut_proximity_vs_angle_wrap=true
polar_rect_negative_radius_general_invariant=true
isclose_symmetry_boundary_and_infinite_components=true
classification_functions_overflow_on_huge_int_and_types=true
domain_extension_acos_asin_and_log_bases=true
exp_overflow_underflow_and_hyperbolic_limits=true
euclidean_norm_polar_identity_and_trig_euler=true
division_zero_log_zero_domain_and_math_interop=true
```

第一组实验把 IEEE-754 有符号零与分支切割推到原点、平方根和相位解缠三个场景，对应 `signed_zero_origin_phase_matches_atan2=true`、`sqrt_branch_cut_signed_zero_and_log_unwrap=true` 和 `phase_branch_cut_proximity_vs_angle_wrap=true`。先看原点 `(0, 0)` 这个在实数几何里根本谈不上角度的点：构造 `(x, y)` 实部虚部分别取 `+0.0` 与 `-0.0` 的四种组合，本机实测 `cmath.phase(complex(x, y))` 与 `math.atan2(y, x)` 结果**精确相等**——`(0.0, 0.0)` 得 `0.0`，`(0.0, -0.0)` 得 `-0.0`（用 `math.copysign(1.0, ...)` 确认符号为负），`(-0.0, 0.0)` 得正 `pi`，`(-0.0, -0.0)` 得负 `pi`！这说明 C 标准库 C99 Annex G 的复数辐角约定在 Python 中被原样保留，连原点附近的浮点符号位都携带了「从哪个方向逼近零」的信息，尽管这四个复数两两用 `==` 比较全部相等。同样的符号敏感性出现在开方上：`complex(-4.0, 0.0)` 与 `complex(-4.0, -0.0)` 相等，但 `cmath.sqrt` 分别给出精确的 `2j` 与 `-2j`，一个在上侧切割线上沿得到正虚根、一个在下侧切割线得到负虚根；`log` 也遵循同样镜像对称，`log(-1 + 0j)` 与 `log(-1 - 0j)` 虚部差正好是 `2*pi`。再看相位跳变导致的比较失效：两个幅值都是 `1` 的点分别取角 `pi - 0.01` 与 `-pi + 0.01`，它们在复平面上距离极近（`abs(z1 - z2)` 约 `0.02`，小于 `0.021`），可 `phase` 给出的值一个约 `+3.13159`、一个约 `-3.13159`，原始相位差接近 `2*pi` 而非 `0`，直接对两个相位标量调默认 `cmath.isclose(p1, p2)` 返回 False！工程上做相位解缠（phase unwrapping）或相位一致性判断必须把差值归一化，脚本用 `wrap_angle(d) = (d + pi) % (2*pi) - pi` 公式把 `p1 - p2` 包裹回主值区间，结果与 `-0.02` 的误差小于 `1e-12`，恢复出真实的微小角度差。这组对比解释了为什么「两个复数很接近，但它们的 `phase` 相差很大」不是数学矛盾而是分支切口处的正常表示现象。

第二组把 `rect` / `polar` 的负半径与零半径推广成不变量矩阵，同时检验 `isclose` 的对称性、边界与无穷成分：`polar_rect_negative_radius_general_invariant=true` 和 `isclose_symmetry_boundary_and_infinite_components=true` 两项全部通过。对三档负半径（`-3.5`、`-2.0`、`-0.5`）与四个角度组合成的十二组输入，`abs(rect(r, phi) - rect(abs(r), phi + pi))` 全部小于 `1e-12`——这从数值上证明了「负半径乘原角度方向」与「正半径乘翻转 pi 后的角度方向」指向复平面上的同一个点；同时每次 `polar` 返回的幅值都等于 `abs(r)`（误差 `<1e-15`），返回相位都落在 `-math.pi <= pp <= math.pi` 闭区间内。对于非负半径 `r in (0.25, 2.0, 10.5)` 与五个非边界角度，用 `wrap_angle(pp - phi)` 归一后相位差全部小于 `1e-14`，说明只有非负半径且相位落在主值分支内时，`polar(rect(r, phi))` 才还原 `(r, phi)`。而 `r == 0.0` 时单独断言了 `pr0 == 0.0`，没有要求还原 `phi`——因为零向量的几何方向本来就没有定义，`rect(0, phi)` 计算出的 `0 * cos` 与 `0 * sin` 带有各自正负零符号，`polar` 报出的相位由这些有符号零分量决定而非原 `phi`。`isclose` 进阶矩阵确认了无穷与特殊组合的精确规则：`complex(inf, 0)` 与自身为 True，`complex(inf, 1)` 与 `complex(inf, 1)` 也为 True，但与 `complex(inf, 2)` 为 False（无穷成分相同还不够，虚部不同也不算接近），与 NaN 组合一律 False；二进制精确边界测试用 `1.0` 对比 `1.0 - 2**-20`（差值精确为 `2**-20` 且 `max(abs(a), abs(b))` 恰好为 `1.0`）配 `rel_tol = 2**-20` 时返回 True，把差值翻倍到 `2**-19` 就变 False，直接验证了 `<=` 判据中的边界包含等号且没有浮点放大误差干扰。此外在由零、近零正负量、普通复数与较大复数组成的四十九对网格上，`rel_tol = 1e-5`、`abs_tol = 1e-9` 下所有 `isclose(a, b)` 与 `isclose(b, a)` 完全相等，与手写模长公式 `abs(a - b) <= max(rel_tol * max(abs(a), abs(b)), abs_tol)` 也逐一吻合。

第三组揭示分类函数在数值类型转换时的隐藏上限，以及超越函数在复数域的解析延拓：`classification_functions_overflow_on_huge_int_and_types=true` 和 `domain_extension_acos_asin_and_log_bases=true` 两项给出了很重要的生产排障依据。直觉上 `isnan`、`isinf`、`isfinite` 只是布尔检查不会抛异常，但本机实测 `cmath.isfinite(10**400)` 和 `cmath.isnan(10**400)` 都抛了 `OverflowError`——消息是 `'int too large to convert to float'`！原因是这些函数先把参数转换成双精度浮点复数，Python 任意精度大整数超出 IEEE-754 双精度上限时转换本身就失败了；而 `10**300`（在双精度范围内）正常判为有限返回 True。实数 `float('nan')` 可直接传给 `cmath.isnan` 得 True、`float('-inf')` 传给 `cmath.isinf` 得 True（负无穷同样是无穷大），而前面提过的 `complex(inf, nan)` 混合体在这里再次确认 `isinf` 与 `isnan` 同时为 True、`isfinite` 为 False。相位对特殊坐标的解析也很规整：`phase(complex(inf, inf))` 精确接近 `pi/4`（两个方向无穷远扩展后角度趋向对角线方向），而 `phase(complex(nan, 1))` 返回 NaN（用 `math.isnan` 验证为 True）。解析延拓方面，`cmath.acos(2)` 和 `cmath.asin(-2)` 不仅不抛域错误，还满足解析恒等式往返：`cos(acos(2))` 与 `2` 的误差小于 `1e-12`，`sin(asin(-2))` 与 `-2` 的误差小于 `1e-12`（而 `math.acos(2)`、`math.asin(-2)` 都抛 `ValueError`），这正是复变函数解析延拓在工程计算里的价值。双参数对数除了支持正底数换底，还支持负底数与复数底数：脚本验证 `abs(cmath.log(8, -2) - cmath.log(8)/cmath.log(-2)) < 1e-12`，直接证实两参实现就是复数对数之比 `log(x)/log(base)`，负底数的对数本身是复数所以商也是复数；`log10(-100)` 的实部约为 `2.0`（即 `lg(100)`）、虚部等于 `pi/ln(10)`（自然对数虚部再除以换底因子 `ln(10)`），且 `exp(log(z))` 对一般复数 `5+7j` 在 `1e-12` 容差内精确还原 `z` 本身。

最后一组把溢出与下溢的不对称、三角恒等式、除零与零对数的异常契约补齐，对应 `exp_overflow_underflow_and_hyperbolic_limits=true`、`euclidean_norm_polar_identity_and_trig_euler=true` 和 `division_zero_log_zero_domain_and_math_interop=true`。指数函数在实轴两个方向上的表现极不对称：正实部超过约 709 后 `exp(710+0j)` 抛 `OverflowError: math range error`，而负方向 `cmath.exp(-1000+0j)` 完全安静地下溢成精确的 `0j`（类型仍是 `complex`，不抛任何异常、也不返回非零的次正规数）！双曲与正弦函数在纯虚轴深处同样因双曲正余弦增长而溢出：`cmath.sin(1000j)` 与 `cmath.cosh(1000+0j)` 都抛 `OverflowError` 且消息同为 `'math range error'`，而 `sinh(0)` 与 `cosh(0)` 分别为 `0j` 与 `(1+0j)`。所以仿真脚本里用 `isfinite` 检查结果之前，大数值计算这一步本身就可能先抛 `OverflowError` 中断，别忘了在迭代求解器外层做好异常捕获和步长回退。几何与三角恒等式矩阵进一步确认了 `polar`/`rect` 的数值自洽：对八组包括零附近微点和负实轴邻域的复数，`polar` 的幅值与内置 `abs(z)` 的差都小于 `1e-14`、相位与 `phase(z)` 差小于 `1e-14`，且 `rect(*polar(z))` 能把原复数还原到 `1e-13` 误差内；对五组复数 `z`，欧拉三角公式 `sin(z) = (e^(iz) - e^(-iz))/(2i)` 与 `cos(z) = (e^(iz) + e^(-iz))/2` 两侧差值全部小于 `1e-12`（在 `z = 1+2j` 上本机差值甚至精确为 `0.0`），说明 `cmath` 的正弦余弦与指数函数共享同一套底层实现精度。最后的域边界契约很整齐：复数除以零 `(1+2j)/(0+0j)` 抛 `ZeroDivisionError` 且消息为 `'complex division by zero'`（不像浮点整数除零的通用消息，复数除零带了明确修饰词）；`cmath.log(0)` 和 `cmath.log10(0)` 都抛 `ValueError: math domain error`（数学上对数在原点发散无有限值，与负实数能延拓成复数不同）；底数为 `1` 时 `cmath.log(8, 1)` 也抛 `ValueError: math domain error`（因为换底分母 `log(1)` 为零在底层域检查中被拦下）。但双参数 `cmath.log(0, 2)` 却暴露了一个反直觉的特例：本机实测它**不抛异常**而是返回 `(-inf+nanj)`——实部为 `-inf`、虚部为 `nan`！用分类函数检查这个返回值，`cmath.isinf` 为 True、`cmath.isnan` 也为 True、`cmath.isfinite` 为 False，正好把前面「复数可同时 isinf 与 isnan」的规则用上，也提醒我们不要以为两参 `log` 对零输入一定走和单参 `log(0)` 相同的报错路径。此外 `cmath.polar('1+2j')` 传字符串不会自动解析而是抛 `TypeError`（消息 `'must be real number, not str'`），`cmath.sqrt(2)` 返回 `complex` 且其实部与 `math.sqrt(2)` 的 `float` 值误差小于 `1e-15`，两个模块在共同实数域上数值一致、类型不同。

## 注意事项与适用边界

- `cmath.isclose` 默认绝对容差为 `0.0`，凡预期值是 `0j` 或接近零的残差检查都必须显式给 `abs_tol`，否则相对容差在零附近失效导致误判。
- 区分 `+0.0` 与 `-0.0` 不能靠 `==`（二者相等），Python 也没有 `math.signbit`；用 `math.copysign(1.0, z.imag)` 判断辐角在分支切割的哪一侧。
- 对角度差做容差比较前先用模 `2*pi` 公式归一差值，直接对跨正负 pi 分支的原始相位弧度调 `isclose` 会把同一方向误判为相差很远。
- 复数 `isinf` 与 `isnan` 可以同时为 True（如实部 `inf` 虚部 `nan`）；双参数 `log(0, 2)` 返回 `-inf+nanj` 而非抛异常，判断有效性用 `isfinite` 兜底。

