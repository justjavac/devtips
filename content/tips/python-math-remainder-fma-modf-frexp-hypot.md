---
title: math 浮点精算实测：remainder 偶数商、fma 单次舍入与特殊值异常
slug: python-math-remainder-fma-modf-frexp-hypot
summary: math.remainder 按最近偶数商取余、fma 有独立异常规则、modf 小数在前且保负零符号。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-10'
publishedAt: '2026-08-10'
tags:
- python
- math
- float
- stdlib
---

处理高精度浮点计算时，用 math.remainder、math.fma、math.modf、math.frexp 与 math.ldexp、math.hypot 这六个函数替代直观的取模、分步乘加和手工开方缩放，可以避免商舍入方向、双舍入误差、负零符号丢失、平方溢出以及特殊值顺序导致的隐蔽错误。

很多工程师对浮点的直觉停留在 x 取模 y 同号于 y、以及先算 x 乘 y 再加 z 就够用了，但这套直觉放到科学计算和数值分析里经常失效。`math.remainder(x, y)` 遵循 IEEE-754 的 remainder 定义，先把商按「最接近且并列时取偶数」的规则舍入成整数 n，再计算 x 减 n 乘 y，因此结果绝对值不超过 y 的一半、符号可能跟被除数一致也可能相反——例如 5.5 对 2.0 的余数是负 0.5，而 `%` 运算符给出的是正 1.5。`math.fma` 则是把乘法和加法合在一起只做一次最终舍入，它在 Python 3.13 本机可用，但与乘加两步算式相减能拉开整整 1 ULP 的差距，而且在遇到无穷大乘零这类无效运算时本机 Python 抛出的不是静默 nan，而是 ValueError。

另外四个函数的反直觉点集中在返回值顺序、符号位和边界行为上。`math.modf` 返回的是「小数部分在前、整数部分在后」的二元组，而且两个分量都是浮点数、都保留原输入的负号——包括 `math.modf(-2.0)` 的小数部分返回的是 `-0.0` 而不是 `+0.0`，普通 双等号 比较根本看不出这个差别，必须用 `math.copysign` 检查符号位。`frexp` 与 `ldexp` 是二进制科学计数法的拆分与合成，连最小次正规数 `5e-324` 都能被拆成标准尾数 0.5 配指数 -1073 并精确往返；`ldexp` 上溢抛 `OverflowError` 而下溢到 `0.0` 却不报错，第二参数传浮点数还会抛出带英文句点的专属 TypeError。`math.hypot` 从二维扩展到了 0、1、任意 N 个坐标参数，内部缩放防平方溢出，并且当 `inf` 与 `nan` 同时出现时永远优先返回 `inf`。

本篇所有断言都在本机 Python 3.13.10 实机运行通过，刻意避开道听途说的版本臆测：例如网上不少资料列出的 `math.euler_gamma` 常量在本机 3.13.10 里根本不存在，只能先用 `hasattr` 验证属性存在性而绝不能直接裸访问触发 AttributeError。正文围绕这六个函数的真实实测数值、十六进制精确表示 `.hex()`、特殊值分层与组合场景展开，帮助你在写插值、滤波、坐标几何或相位包裹代码时把每一个符号位和舍入方向都拿捏准确。

## 操作与核心参数

下面的核心代码不创建任何文件，全部在内存中完成六个函数的交叉验证。它先确认 `fma` 存在而 `euler_gamma` 不存在，再用一组精心构造的十六进制浮点三元组对比 `math.fma` 与两步算式 `x * y + z` 的 `.hex()` 结果——你会直接看到两组十六进制串最后一位不同，证明两次舍入和一次舍入确实产生了不同的可表示浮点数。

后半部分把四个最容易踩的异常或边界调用放进内部捕获辅助函数里执行，把真实的「异常类型名加冒号加消息」作为普通字符串打印出来。这样既能给读者展示原始报错文本，又保证脚本退出码为 0 且 stderr 完全干净；打印的 `modf` 负零符号、`ldexp` 下溢为零和最小次正规数的十六进制形式都可以直接与本机交互式运行结果逐项对照。

```python
import contextlib
import io
import math
import sys

sys.stdout.reconfigure(newline='\n')
def err_of(fn, *args):
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            fn(*args)
    except Exception as e:
        return type(e).__name__ + ': ' + str(e)
    return 'NO_ERROR'
assert hasattr(math, 'fma') is True and hasattr(math, 'euler_gamma') is False
r55, r3 = math.remainder(5.5, 2.0), math.remainder(3.0, 2.0)
assert r55 == -0.5 and 5.5 % 2.0 == 1.5 and r3 == -1.0 and 3.0 % 2.0 == 1.0
x = float.fromhex('0x1.fffff88000000p-1')
y = float.fromhex('0x1.fffff8a000000p-1')
z = -float.fromhex('0x1.0000001000000p+0')
fused, twostep = math.fma(x, y, z), x * y + z
assert fused != twostep and fused.hex() == '-0x1.dffffc8b00000p-22'
assert twostep.hex() == '-0x1.dffffc8c00000p-22'
frac, integ = math.modf(-2.0)
assert frac == 0.0 and integ == -2.0 and math.copysign(1.0, frac) == -1.0
m, e = math.frexp(12.0)
assert (m, e) == (0.75, 4) and math.ldexp(m, e) == 12.0 and math.frexp(5e-324) == (0.5, -1073)
assert math.hypot(3, 4, 12) == 13.0 and math.hypot() == 0.0
assert math.isinf(math.hypot(math.inf, math.nan)) and math.isnan(math.hypot(math.nan, 2.0))
e_div0 = err_of(math.remainder, 3.0, 0.0)
e_fma_inf = err_of(math.fma, math.inf, 0.0, 1.0)
e_ldexp_t = err_of(math.ldexp, 0.75, 4.5)
e_ldexp_over = err_of(math.ldexp, 1.0, 1024)
assert e_div0 == 'ValueError: math domain error' and e_fma_inf == 'ValueError: invalid operation in fma'
assert e_ldexp_t == 'TypeError: Expected an int as second argument to ldexp.'
assert e_ldexp_over == 'OverflowError: math range error'
print(f'remainder(5.5,2)={r55:.1f} mod={5.5 % 2.0:.1f} remainder(3,2)={r3:.1f} mod={3.0 % 2.0:.1f}')
print('fma_hex=' + fused.hex(), 'twostep_hex=' + twostep.hex())
print('modf(-2.0) frac_sign=-1 int_sign=-1 frexp(12)=0.75,4 ldexp_min_sub=' + math.ldexp(1.0, -1074).hex())
print('frexp(subnormal_min)=0.5,-1073 hypot(3,4,12)=13.0 hypot(inf,nan)=inf')
print('has_fma=True has_euler_gamma=False math.ldexp(1,-1075)=' + str(math.ldexp(1.0, -1075)))
print('err_div0=' + e_div0)
print('err_fma_inf=' + e_fma_inf)
print('err_ldexp_float_exp=' + e_ldexp_t)
print('err_ldexp_overflow=' + e_ldexp_over)
```

| 实测特殊值、异常与精度边界 | 返回结构与正常语义 | 实测特殊值、异常与精度边界 |
|---|---|---|
| `math.remainder(x, y)` | 返回 float，商取最接近偶数整数后的精确余数 `x - n*y` | 结果绝对值不超过 `abs(y)/2`；除数为正负零或被除数为无穷大抛 `ValueError` 且消息为 `math domain error` |
| `math.fma(x, y, z)` | 返回 float，计算 `x*y + z` 只做一次最终舍入 | 3.13 本机存在；无穷大乘零或 `inf` 与 `-inf` 相加抛 `ValueError`（消息为 `invalid operation in fma`），nan 输入传播为 nan |
| `math.modf(x)` | 返回 `(小数部分, 整数部分)` 二元组，两个分量均为 float | 顺序是小数在前；`-2.0` 的小数部分为 `-0.0`；无穷大输入的小数部分也是带符号的零；nan 返回两个 nan |
| `math.frexp(x)` | 返回 `(m, e)` 二元组，非零有限数尾数绝对值落在 `[0.5, 1)` 区间 | 最小次正规数 `5e-324` 拆为 `(0.5, -1073)`；无穷大和 nan 的指数为 `0`，指数类型为 int |
| `math.ldexp(m, e)` | 计算 `m * 2**e` 返回 float，与 `frexp` 互为逆运算 | 第二参数必须是 int，传浮点数抛 `TypeError`；上溢抛 `OverflowError`（`math range error`），下溢静默得 `0.0` |
| `math.hypot(*coords)` | 返回多维欧氏范数 float，内部缩放避免平方溢出与下溢 | 支持 0 参返回 `0.0`、1 参返回绝对值、3 参及以上；`inf` 优先于 `nan` 且与参数先后顺序无关 |
| `hasattr` 版本自检 | 用 `hasattr` 返回布尔值判断可选属性是否在当前版本提供 | 本机 `math.fma` 属性存在，而 `math.euler_gamma` 属性不存在；裸访问缺失属性会抛 `AttributeError` |

## 相位包裹、频域插值与三维坐标距离合成

设想你在维护一段信号处理与几何混合的计算代码：相位校正需要把角度误差包裹到以零为中心的对称区间，控制算法里有一处「乘系数再加偏置」的热点计算，日志与物理仿真模块还要把三维空间向量长度算准，同时把浮点分量拆成尾数和二进制指数做日志尺度分析。如果直接拿 `%` 做角度包裹，得到的角度范围是 0 到正周期或者负周期到 0，永远跨不过零点；例如以 2π 为周期做对称包裹时需要的是负半周期到正半周期之间，这正是 `math.remainder(angle, period)` 最拿手的场景——本机实测 `math.remainder(5.5, 2.0)` 为 `-0.5`，负输入 `-5.5` 的余数反而变成正的 `0.5`，余数符号始终服务于「离零最近的那个整数倍周期」。

但把 `remainder` 接进控制回路前，必须为它单独写错误分层处理。如果被除数是 `inf` 或除数是 `0.0`（无论正零负零），本机抛出的是 `ValueError` 且消息为 `math domain error`；而任意一侧传入 `math.nan` 时它根本不抛错，直接返回一个 `nan` 浮点值。更隐蔽的是大整数输入：`math.remainder(10**400, 3)` 抛的是 `OverflowError`，消息为 `int too large to convert to float`，说明它在进入浮点余数运算之前的参数转换阶段就已经超出双精度范围（约 1.797e308）了。因此工程上捕获异常时要把「整数过大转换溢出」「定义域错误」和「静默返回的 nan」分成三条路径，检查返回值用 `math.isnan` 而不是字符串比对。

对融合乘加与范数计算也一样要按语义而不是按名字选用。`math.fma` 适合补偿求和、多项式 Horner 求值等需要减少舍入次数的热点，但调用前要确保输入组合合法，否则无穷大乘零会直接触发 ValueError 中断批量任务；如果你正在做三维向量、点云或刚体距离计算，优先用 `math.hypot(dx, dy, dz)` 而不是手写 `math.sqrt(dx*dx + dy*dy + dz*dz)`——后者在坐标达到 `1e200` 量级时会先因平方变成 `inf` 而输出无穷大，在 `1e-200` 量级时又会因平方下溢为零而算出 `0.0`，而 `hypot` 在本机这两种极端尺度下都返回有限且非零的精确结果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import io
import math
import sys
import warnings


def guard(fn):
    buf = io.StringIO()
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('ignore')
            with contextlib.redirect_stderr(buf):
                return bool(fn())
    except Exception:
        return False


def exc_of(fn, *args):
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            v = fn(*args)
    except Exception as e:
        return (type(e).__name__, str(e))
    return ('NO_ERROR', repr(v))


def check_constants_boundary():
    return (
        hasattr(math, 'fma') is True
        and hasattr(math, 'euler_gamma') is False
        and repr(math.pi) == '3.141592653589793'
        and repr(math.e) == '2.718281828459045'
        and repr(math.tau) == '6.283185307179586'
        and repr(math.inf) == 'inf' and repr(math.nan) == 'nan'
        and math.isinf(math.inf) and math.isnan(math.nan)
    )


def check_remainder_even_vs_mod():
    cases = [
        (5.5, 2.0, -0.5, 1.5), (-5.5, 2.0, 0.5, 0.5),
        (3.0, 2.0, -1.0, 1.0), (5.0, 2.0, 1.0, 1.0),
        (-3.0, 2.0, 1.0, 1.0), (-5.0, 2.0, -1.0, 1.0),
        (7.0, 3.0, 1.0, 1.0), (-7.0, 3.0, -1.0, 2.0),
    ]
    for x, y, exp_r, exp_m in cases:
        r = math.remainder(x, y)
        if not (r == exp_r and x % y == exp_m and type(r) is float):
            return False
        if x - round(x / y) * y != r or abs(r) > abs(y) / 2.0:
            return False
    r55 = math.remainder(5.5, 2.0)
    rm55 = math.remainder(-5.5, 2.0)
    return math.copysign(1.0, r55) == -1.0 and math.copysign(1.0, rm55) == 1.0


def check_remainder_special_layers():
    nz = math.remainder(-0.0, 3.0)
    mi = math.remainder(7, 2)
    errs_ok = all(
        exc_of(math.remainder, x, y) == ('ValueError', 'math domain error')
        for x, y in [(3.0, 0.0), (3.0, -0.0), (math.inf, 3.0)]
    )
    return (
        nz == 0.0 and math.copysign(1.0, nz) == -1.0
        and math.remainder(3.0, math.inf) == 3.0
        and math.remainder(3.0, -math.inf) == 3.0
        and mi == -1.0 and type(mi) is float
        and math.isnan(math.remainder(math.nan, 2.0))
        and math.isnan(math.remainder(2.0, math.nan))
        and errs_ok
        and exc_of(math.remainder, 10**400, 3) == ('OverflowError', 'int too large to convert to float')
    )


def check_fma_basic_diff():
    triples = [
        ('0x1.fffff88000000p-1', '0x1.fffff8a000000p-1', '-0x1.0000001000000p+0',
         '-0x1.dffffc8b00000p-22', '-0x1.dffffc8c00000p-22'),
        ('0x1.fffff88000000p-1', '0x1.fffff8e000000p-1', '-0x1.0000003000000p+0',
         '-0x1.dffffca900000p-22', '-0x1.dffffca800000p-22'),
    ]
    for xh, yh, zh, fh, th in triples:
        x, y, z = float.fromhex(xh), float.fromhex(yh), float.fromhex(zh)
        f, two = math.fma(x, y, z), x * y + z
        if f == two or f.hex() != fh or two.hex() != th:
            return False
    return (
        math.fma(2.0, 3.0, 4.0) == 10.0
        and math.fma(2.0, 3.0, 4.0).hex() == '0x1.4000000000000p+3'
        and math.fma(-2.0, 3.0, 4.0) == -2.0
        and math.fma(0.0, 5.0, -0.0).hex() == '0x0.0p+0'
        and math.fma(10**200, 1.0, 0.0) == 1e200
    )


def check_fma_special_split():
    bad = [(math.inf, 0.0, 1.0), (0.0, math.inf, 1.0), (math.inf, 2.0, float('-inf'))]
    ok_err = all(
        exc_of(math.fma, *args) == ('ValueError', 'invalid operation in fma')
        for args in bad
    )
    vn = math.fma(math.nan, 1.0, 2.0)
    return ok_err and isinstance(vn, float) and math.isnan(vn)


def check_modf_order_signs():
    cases = [
        (3.25, 0.25, 3.0, 1.0, 1.0), (-3.25, -0.25, -3.0, -1.0, -1.0),
        (-0.5, -0.5, -0.0, -1.0, -1.0), (0.0, 0.0, 0.0, 1.0, 1.0),
        (-0.0, -0.0, -0.0, -1.0, -1.0), (2.0, 0.0, 2.0, 1.0, 1.0),
        (-2.0, -0.0, -2.0, -1.0, -1.0),
    ]
    for v, ef, ei, sf, si in cases:
        f, i = math.modf(v)
        if not (
            f == ef and i == ei and type(f) is float and type(i) is float
            and math.copysign(1.0, f) == sf and math.copysign(1.0, i) == si
            and f + i == v
        ):
            return False
    fi, ii = math.modf(math.inf)
    fni, ini = math.modf(-math.inf)
    fnan, inan = math.modf(math.nan)
    return (
        fi == 0.0 and math.isinf(ii) and ii > 0
        and fni == 0.0 and math.isinf(ini) and ini < 0
        and math.copysign(1.0, fni) == -1.0
        and math.isnan(fnan) and math.isnan(inan)
        and exc_of(math.modf, 10**400) == ('OverflowError', 'int too large to convert to float')
    )


def check_frexp_samples_range():
    exact = {
        0.0: (0.0, 0), 1.0: (0.5, 1), 2.0: (0.5, 2), 12.0: (0.75, 4),
        0.5: (0.5, 0), 0.75: (0.75, 0), 1e-300: (0.6696928794914171, -996),
        5e-324: (0.5, -1073),
    }
    for v, pair in exact.items():
        got = math.frexp(v)
        if got != pair or type(got[0]) is not float or type(got[1]) is not int:
            return False
        if v != 0.0 and not (0.5 <= abs(got[0]) < 1.0):
            return False
    mz, ez = math.frexp(-0.0)
    mn, en = math.frexp(math.nan)
    mi, ei = math.frexp(math.inf)
    mni, eni = math.frexp(-math.inf)
    return (
        mz == 0.0 and math.copysign(1.0, mz) == -1.0 and ez == 0
        and math.isnan(mn) and en == 0
        and mi == math.inf and ei == 0 and mni == -math.inf and eni == 0
    )


def check_ldexp_bounds_types():
    vals = [0.0, -0.0, 1.0, -1.0, 2.0, 12.0, 0.5, 0.75, 1e-300, 5e-324, math.inf, -math.inf, math.nan]
    for v in vals:
        m, e = math.frexp(v)
        back = math.ldexp(m, e)
        if math.isnan(v):
            if not math.isnan(back):
                return False
        elif not (back == v and math.copysign(1.0, back) == math.copysign(1.0, v)):
            return False
    return (
        math.ldexp(0.75, 4).hex() == '0x1.8000000000000p+3'
        and math.ldexp(3, 2) == 12.0
        and exc_of(math.ldexp, 0.75, 4.5) == ('TypeError', 'Expected an int as second argument to ldexp.')
        and exc_of(math.ldexp, 1.0, 1024) == ('OverflowError', 'math range error')
        and math.ldexp(1.0, -1075) == 0.0
        and math.ldexp(1.5, 1023).hex() == '0x1.8000000000000p+1023'
        and math.ldexp(0.0, 100000) == 0.0
    )


def check_hypot_arity_exact():
    cases = [
        ((), 0.0), ((5,), 5.0), ((-5,), 5.0), ((3, 4), 5.0),
        ((3, 4, 12), 13.0), ((-3, -4, -12), 13.0), ((0.0, 0.0, 0.0), 0.0),
        ((10**200,), 1e200),
    ]
    for args, exp in cases:
        v = math.hypot(*args)
        if v != exp or type(v) is not float:
            return False
    return True


def check_hypot_scale_special():
    hi = math.hypot(1e200, 1e200)
    lo = math.hypot(1e-200, 1e-200)
    return (
        hi == 1.414213562373095e200 and math.isfinite(hi)
        and math.isinf(1e200 * 1e200)
        and lo == 1.414213562373095e-200 and lo > 0.0 and not math.isinf(lo)
        and 1e-200 * 1e-200 == 0.0
        and math.isinf(math.hypot(math.inf, math.nan)) and not math.isnan(math.hypot(math.inf, math.nan))
        and math.isinf(math.hypot(math.nan, math.inf))
        and math.isnan(math.hypot(math.nan, 1.0)) and not math.isinf(math.hypot(math.nan, 1.0))
    )


def main():
    results = [
        ('math_constants_fma_euler_boundary', guard(check_constants_boundary)),
        ('remainder_even_quotient_vs_mod', guard(check_remainder_even_vs_mod)),
        ('remainder_special_and_error_layers', guard(check_remainder_special_layers)),
        ('fma_basic_and_double_rounding', guard(check_fma_basic_diff)),
        ('fma_special_errors_nan_propagation', guard(check_fma_special_split)),
        ('modf_fraction_first_signed_zero', guard(check_modf_order_signs)),
        ('frexp_mantissa_exponent_samples', guard(check_frexp_samples_range)),
        ('ldexp_roundtrip_bounds_types', guard(check_ldexp_bounds_types)),
        ('hypot_arity_and_pythagorean', guard(check_hypot_arity_exact)),
        ('hypot_scale_inf_nan_priority', guard(check_hypot_scale_special)),
    ]
    assert len(results) == 10 and len({k for k, _ in results}) == 10
    assert all(v is True for _, v in results), [k for k, v in results if v is not True]
    sys.stdout.reconfigure(newline='\n')
    for k, _ in results:
        print(k + '=true')


if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
math_constants_fma_euler_boundary=true
remainder_even_quotient_vs_mod=true
remainder_special_and_error_layers=true
fma_basic_and_double_rounding=true
fma_special_errors_nan_propagation=true
modf_fraction_first_signed_zero=true
frexp_mantissa_exponent_samples=true
ldexp_roundtrip_bounds_types=true
hypot_arity_and_pythagorean=true
hypot_scale_inf_nan_priority=true
```

![math 浮点精算实测：remainder 偶数商、fma 单次舍入与特殊值异常 终端实测输出截图](/images/python-math-remainder-fma-modf-frexp-hypot-output.png)

基础输出前两项锁定版本边界与 `remainder` 核心规则。`math_constants_fma_euler_boundary=true` 验证 `hasattr(math, "fma")` 为真而 `hasattr(math, "euler_gamma")` 为**假**（裸访问会抛 AttributeError，脚本全程只调 `hasattr`）；同时核对 `pi`、`e`、`tau`、`inf`、`nan` 五个常量的 `repr` 精确为 `3.141592653589793`、`2.718281828459045`、`6.283185307179586`、`inf`、`nan`。`remainder_even_quotient_vs_mod=true` 用八组对照钉死偶数商规则：5.5 对 2.0 得 `-0.5`（`%` 为 `1.5`），3.0 对 2.0 商 1.5 舍到偶数 2 得 `-1.0`，5.0 对 2.0 商 2.5 也舍到偶数 2 得 `1.0`，-7.0 对 3.0 得 `-1.0` 而 `%` 得 `2.0`；各组均满足 `x - round(x/y)*y` 恒等式与半周期上界，符号经 `math.copysign` 验证。

第三至第五行区分「抛异常」与「返回 nan」两种失败模型。`remainder_special_and_error_layers=true` 验证负零输入 `math.remainder(-0.0, 3.0)` 保留负号、有限数对正负无穷取余得 `3.0` 自身、混合整数 `math.remainder(7, 2)` 返回 float 型 `-1.0`；除数为 `0.0`、`-0.0` 或被除数为 `math.inf` 时统一抛 `ValueError` 且消息精确为 `math domain error`，但任一侧为 `math.nan` 时不抛错而返回 `isnan` 为真的值，`10**400` 则因参数转 float 溢出抛 `OverflowError`（消息 `int too large to convert to float`）。`fma_basic_and_double_rounding=true` 核对 `fma(2, 3, 4)` 得 `10.0`（十六进制 `0x1.4000000000000p+3`）、`fma(0.0, 5.0, -0.0)` 得正零（`0x0.0p+0`）、`fma(10**200, 1.0, 0.0)` 得 `1e200`，并用十六进制字符串精确锁定两组双舍入差异：第一组 `fma` 为 `-0x1.dffffc8b00000p-22` 而两步 `x*y+z` 为 `-0x1.dffffc8c00000p-22`，第二组分别为 `-0x1.dffffca900000p-22` 与 `-0x1.dffffca800000p-22`，每组两者都不相等。`fma_special_errors_nan_propagation=true` 证明本机 `fma` 对无穷乘零、零乘无穷和无穷相消三种组合全部抛 `ValueError`（消息精确为 `invalid operation in fma`）而非返回 nan，只有显式传入 `math.nan` 时 `math.fma(math.nan, 1.0, 2.0)` 才传播返回 `nan`（故不能只靠返回值查 nan 兜底）。

第六至第八行覆盖拆分与合成函数。`modf_fraction_first_signed_zero=true` 确认返回顺序是小数在前整数在后（如 `modf(3.25)` 为 `(0.25, 3.0)`、负 `3.25` 对应 `-0.25` 和 `-3.0`），并用 `copysign` 抓到关键符号位：`modf(-0.5)` 的整数部分为 `-0.0`、`modf(-2.0)` 的小数部分也是 `-0.0`；`modf(±inf)` 小数部分为带符号零、整数部分为无穷，`modf(nan)` 两个分量均 `isnan`，`modf(10**400)` 同样抛 `OverflowError` 和相同的超长整数消息。`frexp_mantissa_exponent_samples=true` 验证返回类型是 float 尾数配 int 指数：`0.0` 拆为 `(0.0, 0)`、负零保负号、`1.0` 为 `(0.5, 1)`、`2.0` 为 `(0.5, 2)`、`12.0` 为 `(0.75, 4)`、`1e-300` 为 `(0.6696928794914171, -996)`，最小次正规数 `5e-324` 也归一化为 `(0.5, -1073)`；无穷与负无穷的指数为 `0`，nan 尾数 `isnan` 且指数 `0`，非零有限尾数绝对值严格落在 `[0.5, 1.0)`。`ldexp_roundtrip_bounds_types=true` 对 13 个代表值验证 `ldexp(m, e)` 精确往返并保符号，确认 `ldexp(0.75, 4)` 十六进制为 `0x1.8000000000000p+3`、整数首参 `ldexp(3, 2)` 得 `12.0`、`ldexp(1.5, 1023)` 为 `0x1.8000000000000p+1023`；同时锁定三个边界行为：`ldexp(0.75, 4.5)` 抛 `TypeError` 且消息带末尾句点 `Expected an int as second argument to ldexp.`，`ldexp(1.0, 1024)` 上溢抛 `OverflowError` 消息 `math range error`，而 `ldexp(1.0, -1075)` 下溢得 `0.0` 不报错、`ldexp(0.0, 100000)` 仍为 `0.0`。

最后两行展示 `hypot` 的参数弹性、抗缩放与特殊值优先级。`hypot_arity_and_pythagorean=true` 验证 0 参返回 `0.0`、单参 `hypot(-5)` 返回 `5.0`（等价浮点绝对值）、`(3, 4)` 得 `5.0`、三维 `(3, 4, 12)` 和负号版本 `(-3, -4, -12)` 都精确得 `13.0`（平方和 `3*3+4*4+12*12` 恰为 169）、全零三维得 `0.0`、单个大整数 `10**200` 返回 `1e200`，全部返回 float。`hypot_scale_inf_nan_priority=true` 核对：`1e200` 自乘平方溢出为 `inf` 时 `math.hypot(1e200, 1e200)` 仍返回有限值 `1.414213562373095e+200`，`1e-200` 直接平方下溢为 `0.0` 时 `math.hypot(1e-200, 1e-200)` 返回非零有限值 `1.414213562373095e-200`；`math.hypot(math.inf, math.nan)` 与 `math.hypot(math.nan, math.inf)` 都返回 `inf`（`isinf` 真、`isnan` 假），说明 `inf` 优先级高于 `nan` 且不受参数位置影响，而只有 `nan` 无 `inf` 的 `math.hypot(math.nan, 1.0)` 返回 `nan`。坐标混有无穷远点和 nan 时按无穷远处理，适合点云计算。

## 常见报错与排查对照

把 `math` 这组浮点函数接入生产代码时，绝大多数线上问题并非算法本身错误，而是把 `ValueError`、`OverflowError`、静默 `nan` 和 `-0.0` 混为一谈。下表按真实实测的报错文本与现象给出排查对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `ValueError`：math domain error | `remainder` 除数为零或被除数为 `inf` 时抛出的定义域错误 | 调用前检查除数非零与有限性，单独捕获 `ValueError` 处理无效周期 |
| `OverflowError`：int too large to convert to float | 向 `remainder`、`modf` 等传超过双精度上限的超大整数（如 `10**400`） | 传入前做整数范围判断或先用 `Decimal` 处理，不要当成 `math domain error` 捕获 |
| `ValueError`：invalid operation in fma | `math.fma` 遇到无穷大乘零或正负无穷相加抵消的无效组合 | 不要用纯 C 库习惯假设它返回 nan；对可能含无穷大的输入先过滤并捕获异常 |
| `TypeError`：Expected an int as second argument to ldexp. | `math.ldexp` 的指数位置传了浮点数或字符串等非 int 参数 | 指数先显式转成 `int`（确认业务允许截断），或直接传整数字面量 |
| `OverflowError`：math range error | `math.ldexp` 上溢（例如尾数 `1.0` 配指数 `1024`）超出 float 最大值 | 用 `sys.float_info.max` 预估数量级，捕获 `OverflowError` 做饱和处理 |
| `AttributeError`：module math has no attribute | 直接访问了本机版本不存在的 `math.euler_gamma` 属性 | 先 `hasattr(math, 名称)` 检查，版本迁移文档里的常量一律实测后再用 |
| 浮点符号位丢失或平方算成无穷 | 用 双等号 判断 `modf` 的零符号，或用 `sqrt(x*x + y*y)` 算大坐标长度 | 符号用 `math.copysign` 判断，多维长度一律用 `math.hypot` 替代手工平方和开方 |

## 全指数穷举往返与融合双舍入复现验证

进阶脚本在确定性样本之上做三组更深入的验证：对 `frexp` 与 `ldexp` 做覆盖全部正规指数与次正规指数的穷举往返扫描；复现一组能稳定拉开 `fma` 与两步算式差距的网格搜索，并验证乘法交换律下融合结果依然一致；再用全排列检查 `hypot` 的 `inf` 优先规则与跨函数大整数溢出的一致性。

脚本不生成临时文件，纯内存计算耗时不到一秒。所有预期错误都在内部辅助函数中捕获并核对精确异常类型和消息字符串，不向标准错误流泄露任何内容。

```python
import contextlib
import io
import itertools
import math
import sys
import warnings


def guard(fn):
    buf = io.StringIO()
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('ignore')
            with contextlib.redirect_stderr(buf):
                return bool(fn())
    except Exception:
        return False


def exc_of(fn, *args):
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            v = fn(*args)
    except Exception as e:
        return (type(e).__name__, str(e))
    return ('NO_ERROR', repr(v))


def check_ties_negative_divisor():
    cases = [
        (1.0, 2.0, 1.0, 1.0), (-1.0, 2.0, -1.0, 1.0),
        (5.0, -2.0, 1.0, -1.0), (-5.0, -2.0, -1.0, -1.0),
        (0.75, 0.5, -0.25, 0.25), (-0.75, 0.5, 0.25, 0.25),
        (3.5, 1.0, -0.5, 0.5), (4.5, 1.0, 0.5, 0.5),
    ]
    for x, y, er, em in cases:
        r = math.remainder(x, y)
        if r != er or x % y != em or x - round(x / y) * y != r or abs(r) > abs(y) / 2.0:
            return False
    return True


def check_remainder_sign_bounds():
    rnz = math.remainder(-0.0, -3.0)
    rpz = math.remainder(0.0, 3.0)
    ok = rnz == 0.0 and math.copysign(1.0, rnz) == -1.0 and rpz == 0.0 and math.copysign(1.0, rpz) == 1.0
    for x, y in [(5.5, 2.0), (5.1, 2.0), (4.9, 2.0), (-7.2, 3.0), (10.0, 4.0), (6.0, 4.0), (-1.0, -2.0)]:
        r = math.remainder(x, y)
        ok = ok and abs(r) <= abs(y) / 2.0 and x - round(x / y) * y == r
    return ok and math.remainder(-3.0, 2.0) == 1.0 and math.remainder(-3.0, -2.0) == 1.0


def check_fma_search_reproduces():
    found = []
    for k in range(-60, 60):
        for j in range(-60, 60):
            x = 1.0 + (k / (2**28))
            y = 1.0 + (j / (2**28))
            z = -1.0 + ((k - j) / (2**28))
            if math.fma(x, y, z) != x * y + z:
                found.append((k, j, x.hex(), y.hex(), z.hex(), math.fma(x, y, z).hex(), (x * y + z).hex()))
                if len(found) >= 3:
                    break
        if len(found) >= 3:
            break
    expected = [
        (-60, -59, '0x1.fffff88000000p-1', '0x1.fffff8a000000p-1', '-0x1.0000001000000p+0', '-0x1.dffffc8b00000p-22', '-0x1.dffffc8c00000p-22'),
        (-60, -57, '0x1.fffff88000000p-1', '0x1.fffff8e000000p-1', '-0x1.0000003000000p+0', '-0x1.dffffca900000p-22', '-0x1.dffffca800000p-22'),
        (-60, -55, '0x1.fffff88000000p-1', '0x1.fffff92000000p-1', '-0x1.0000005000000p+0', '-0x1.dffffcc700000p-22', '-0x1.dffffcc800000p-22'),
    ]
    return found == expected


def check_fma_commute_zero_hex():
    pairs = [
        ('0x1.fffff88000000p-1', '0x1.fffff8a000000p-1', '-0x1.0000001000000p+0'),
        ('0x1.fffff88000000p-1', '0x1.fffff8e000000p-1', '-0x1.0000003000000p+0'),
        ('0x1.fffff88000000p-1', '0x1.fffff92000000p-1', '-0x1.0000005000000p+0'),
    ]
    for xh, yh, zh in pairs:
        x, y, z = float.fromhex(xh), float.fromhex(yh), float.fromhex(zh)
        if math.fma(x, y, z) != math.fma(y, x, z) or math.fma(x, y, z) == x * y + z:
            return False
    return (
        math.fma(-0.0, 5.0, -0.0).hex() == '-0x0.0p+0'
        and math.fma(0.0, 5.0, -0.0).hex() == '0x0.0p+0'
        and math.fma(-2.0, 3.0, 4.0).hex() == '-0x1.0000000000000p+1'
        and math.fma(10**200, 1.0, 0.0).hex() == '0x1.4e718d7d7625ap+664'
    )


def check_modf_frexp_coherence():
    for v in [3.25, -3.25, 0.75, -0.75, 12.0, -12.0, 1e-300, 5e-324, 2.0, -2.0]:
        f, i = math.modf(v)
        m, e = math.frexp(v)
        if f + i != v or not (0.5 <= abs(m) < 1.0) or math.ldexp(m, e) != v:
            return False
        if math.copysign(1.0, f) != math.copysign(1.0, v):
            return False
        if abs(v) >= 1.0 and (not i.is_integer() or abs(f) >= 1.0):
            return False
        if abs(v) < 1.0 and (i != 0.0 or f != v):
            return False
    return True


def check_frexp_exhaustive_normal():
    return all(
        math.frexp(math.ldexp(0.625, e)) == (0.625, e)
        for e in range(-1021, 1024)
    )


def check_frexp_exhaustive_subnormal():
    return all(
        math.frexp(math.ldexp(0.5, e)) == (0.5, e)
        for e in range(-1073, 1024)
    )


def check_ldexp_extra_underflow():
    return (
        math.ldexp(1.0, -1074) == 5e-324
        and math.ldexp(1.0, -1074).hex() == '0x0.0000000000001p-1022'
        and math.ldexp(-0.0, 100000).hex() == '-0x0.0p+0'
        and math.ldexp(-0.75, 4).hex() == '-0x1.8000000000000p+3'
        and math.ldexp(0.5, 0).hex() == '0x1.0000000000000p-1'
        and exc_of(math.ldexp, 10**400, 0) == ('OverflowError', 'int too large to convert to float')
    )


def check_hypot_4d_scaling_perms():
    if math.hypot(1, 2, 2, 4) != 5.0 or not math.isclose(math.hypot(3e200, 4e200), 5e200, rel_tol=1e-15):
        return False
    if not math.isinf(3e200 * 3e200):
        return False
    for perm in itertools.permutations((math.inf, math.nan, 1.0)):
        v = math.hypot(*perm)
        if not (math.isinf(v) and not math.isnan(v)):
            return False
    for perm in itertools.permutations((math.nan, 1.0, 2.0)):
        v = math.hypot(*perm)
        if not (math.isnan(v) and not math.isinf(v)):
            return False
    return math.isnan(math.hypot(0.0, math.nan))


def check_bigint_overflow_uniform():
    big = 10**400
    targets = [
        lambda: math.remainder(big, 3),
        lambda: math.modf(big),
        lambda: math.frexp(big),
        lambda: math.ldexp(big, 0),
        lambda: math.hypot(big),
    ]
    return all(exc_of(fn) == ('OverflowError', 'int too large to convert to float') for fn in targets)


def main():
    results = [
        ('remainder_tie_negative_divisor', guard(check_ties_negative_divisor)),
        ('remainder_sign_bounds_exact', guard(check_remainder_sign_bounds)),
        ('fma_deterministic_search_found', guard(check_fma_search_reproduces)),
        ('fma_commutative_and_zero_hex', guard(check_fma_commute_zero_hex)),
        ('modf_frexp_composition_coherent', guard(check_modf_frexp_coherence)),
        ('frexp_ldexp_all_normal_exponents', guard(check_frexp_exhaustive_normal)),
        ('frexp_ldexp_all_subnormal_roundtrip', guard(check_frexp_exhaustive_subnormal)),
        ('ldexp_min_subnormal_signed_zero', guard(check_ldexp_extra_underflow)),
        ('hypot_4d_scaling_and_permutations', guard(check_hypot_4d_scaling_perms)),
        ('bigint_overflow_layer_uniform', guard(check_bigint_overflow_uniform)),
    ]
    assert len(results) == 10 and len({k for k, _ in results}) == 10
    assert all(v is True for _, v in results), [k for k, v in results if v is not True]
    sys.stdout.reconfigure(newline='\n')
    for k, _ in results:
        print(k + '=true')


if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
remainder_tie_negative_divisor=true
remainder_sign_bounds_exact=true
fma_deterministic_search_found=true
fma_commutative_and_zero_hex=true
modf_frexp_composition_coherent=true
frexp_ldexp_all_normal_exponents=true
frexp_ldexp_all_subnormal_roundtrip=true
ldexp_min_subnormal_signed_zero=true
hypot_4d_scaling_and_permutations=true
bigint_overflow_layer_uniform=true
```

前两行补齐 `remainder` 的并列舍入、负除数与零符号细节。`remainder_tie_negative_divisor=true` 的八组数据揭示两个规律：一是半整数商舍到偶数时余数呈正负交替，`1.0` 对 `2.0` 商 `0.5` 舍到偶数 `0` 故余数为 `1.0`，`-1.0` 对 `2.0` 余数为 `-1.0`（`%` 却为 `1.0`），`0.75` 对 `0.5` 商 `1.5` 舍到偶数 `2` 得 `-0.25`（`%` 为 `0.25`），而 `(3.5, 1.0)` 商 `3.5` 舍到偶数 `4` 得 `-0.5` 对比 `(4.5, 1.0)` 商 `4.5` 舍到偶数 `4` 得 `0.5` 正好相差一次奇偶交替；二是除数取负时 `5.0` 对 `-2.0` 的余数仍为 `1.0`（`%` 为 `-1.0`），而 `-5.0` 对 `-2.0` 为 `-1.0`，说明余数符号完全由 `x - n*y` 决定而不跟随除数符号。`remainder_sign_bounds_exact=true` 继续确认 `math.remainder(-0.0, -3.0)` 保留负零、正零输入得正零，多组样本满足 `x - round(x/y)*y` 恒等式及半周期上界，并验证 `math.remainder(-3.0, 2.0)` 与 `math.remainder(-3.0, -2.0)` 都等于 `1.0`。

第三、四行验证 `fma` 双舍入差异的可复现性与代数结构。`fma_deterministic_search_found=true` 复现参考探针的固定网格：令 `x` 为 1 加 `k/2**28`、`y` 为 1 加 `j/2**28`、`z` 为负 1 加 `(k-j)/2**28`，在 `k`、`j` 从 -60 到 59 的范围内找出前三个 `fma` 不等于 `x*y+z` 的组合，得到的坐标正是 `(-60, -59)`、`(-60, -57)`、`(-60, -55)`，连同对应 `x`、`y`、`z` 与两侧结果的十六进制字段逐字节匹配。`fma_commutative_and_zero_hex=true` 接着验证这三组分歧样本都满足交换律（`math.fma(x, y, z)` 与 `math.fma(y, x, z)` 双等号比较相等），并核对负零乘正加负零的十六进制为 `-0x0.0p+0`、正零乘正加负零为 `0x0.0p+0`、`fma(-2.0, 3.0, 4.0)` 为 `-0x1.0000000000000p+1`、大整数参与的 `fma` 十六进制为 `0x1.4e718d7d7625ap+664`。

第五至第八行把 `modf`、`frexp`、`ldexp` 从抽样验证推向全指数穷举。`modf_frexp_composition_coherent=true` 在 10 个横跨正负和数量级的有限值上确认：`modf` 分量之和还原原值且小数符号一致，`abs(v)` 大于等于 1 时整数部分是整浮点且小数绝对值小于 1，小于 1 时整数部分为零；同时 `frexp` 尾数落在 `[0.5, 1.0)` 且 `ldexp` 精确还原。`frexp_ldexp_all_normal_exponents=true` 对 **-1021 到 1023 每一个整数指数**验证 `math.frexp(math.ldexp(0.625, e))` 恒等于 `(0.625, e)`，因为这些结果全部处于正规浮点域。`frexp_ldexp_all_subnormal_roundtrip=true` 进一步下探到 `frexp(ldexp(0.5, e))` 在 **-1073 到 1023 全部整数指数** 上都精确等于 `(0.5, e)`（最小指数为 `2**-1074` 次正规数边界），证明次正规数也被左移归一化为 0.5 且不丢精度。`ldexp_min_subnormal_signed_zero=true` 再核对 `ldexp(1.0, -1074)` 的十六进制为 `0x0.0000000000001p-1022`（即 `5e-324`）、`ldexp(-0.0, 100000)` 为 `-0x0.0p+0`、`ldexp(-0.75, 4)` 与 `ldexp(0.5, 0)` 分别为 `-0x1.8000000000000p+3` 和 `0x1.0000000000000p-1`，以及 `ldexp(10**400, 0)` 抛 `OverflowError`（`int too large to convert to float`）。

最后两行收束 `hypot` 组合规则和跨函数溢出分层。`hypot_4d_scaling_and_permutations=true` 验证四维 `(1, 2, 2, 4)` 范数精确为 `5.0`（平方和 `1+4+4+16` 等于 25），`math.hypot(3e200, 4e200)` 与 `5e200` 的相对误差小于 `1e-15` 而 `3e200` 自乘平方为无穷大；随后用 `itertools.permutations` 跑遍 `(inf, nan, 1.0)` 的 6 种全排列（每一个结果都是 `isinf` 且非 `isnan`）和 `(nan, 1.0, 2.0)` 的 6 种全排列（每一个都是 `isnan` 且非 `isinf`），连 `math.hypot(0.0, math.nan)` 也返回 `nan`——彻底排除顺序或零坐标影响。`bigint_overflow_layer_uniform=true` 对 `10**400` 统一调用 `remainder`、`modf`、`frexp`、`ldexp`、`hypot` 五个函数，结果**全部**抛 `OverflowError` 且消息一字不差为 `int too large to convert to float`。这说明 CPython `math` 模块在进入算法前共用同一套 double 参数转换通道：只要 Python int 超出双精度上限，就在类型转换阶段统一撞上 `OverflowError`，与定义域层的 `ValueError` 清晰隔离，因此工程代码可以把「整数超界转换」做成跨函数共用的前置防线。

## 注意事项与适用边界

- `math.remainder` 采用最近偶数商而非向下取整，商恰好落在半整数时正负余数交替；它只保证绝对值不超过除数一半，不要当成普通取模使用。
- 本机 `math.fma` 遇到无穷大乘零或无穷相消抛 `ValueError` 而非静默返回 nan，遇到 nan 输入才传播 nan；批量计算必须配合异常捕获而不是只查结果。
- `math.modf` 第一个返回值是小数部分，且负整数输入的小数部分为 `-0.0`；判断正负零必须用 `math.copysign` 或复制符号运算，普通相等比较无法区分。
- `math.ldexp` 指数必须是整数，上溢抛 `OverflowError` 而下溢到 `0.0` 不报错；`math.euler_gamma` 在本机 3.13 不存在，访问陌生常量前先 `hasattr`。

