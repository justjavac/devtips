---
title: math.ulp、nextafter 步长陷阱与 sumprod 精度实测
slug: python-math-ulp-nextafter-sumprod-comb
summary: nextafter 的 steps 不越过目标，sumprod 少一层乘积舍入，comb 越界返回 0。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-23'
publishedAt: '2026-09-23'
tags:
- python
- math
- floating-point
- numeric
---

Python 3.13 标准库 math 模块中的浮点间距工具 ulp、nextafter 与高精度内积 sumprod 以及整数组合数 comb、perm 和整数平方根 isqrt 构成了一组容易被误解的数值原语，本文逐一给出实机断言结论与错误矩阵。

很多开发者把浮点数间距想成固定常数，认为整个数轴上相邻两个浮点数的差都等于 2^-52，结果在 2 的幂边界、零附近的次正规数区间以及正负无穷处频频踩空。实测表明：math.ulp(1.0) 确实是 2.220446049250313e-16（即 2 的 -52 次方），但刚跨过 2.0 向上时 ulp(2.0) 立即翻倍为 4.440892098500626e-16，而紧挨 2.0 左侧的那个浮点数仍属于 1 到 2 区间，ulp 仍是 2.220446049250313e-16，两者恰差一倍。更反直觉的是零与无穷：`math.ulp(0.0)` 和 `math.ulp(-0.0)` 都返回最小正次正规数 `5e-324`，`math.ulp(math.inf)` 和 `math.ulp(-math.inf)` 竟然都返回正无穷 `inf`（负无穷的 ulp 也是正无穷），而 `math.ulp(math.nan)` 返回 nan。

`math.nextafter(x, y, *, steps=1)` 从 Python 3.12 起新增了 `steps` 参数，但这个参数既不是允许负数反向跳跃的步长（负数抛 ValueError），也不保证真的会走出 `steps` 步。它在朝目标 `y` 移动时一旦抵达或越过 `y` 就会**停在 `y` 上**：本机实测 `y1 = math.nextafter(1.0, 2.0)`（只比 1.0 大 1 个 ulp）时，传 `steps=5` 的结果十六进制仍是 `0x1.0000000000001p+0`，离起点只有 1 个 ulp 而非 5 个。此外 `steps` 仅限关键字传参，位置传第三个实参报错的措辞并不是常见的仅限关键字提示，而是 `TypeError: nextafter() takes exactly 2 positional arguments (3 given)`；传 `steps=0.0` 这种整数值浮点同样报 TypeError，而传布尔值 `True` 却合法并按 1 步处理。

`math.sumprod(p, q)` 同样自 Python 3.12 引入，常用于向量点积与协方差计算。人们常以为先写 `math.fsum(a * b for ...)` 就已经把精度做到极致，却忽略了推导式里的 `a * b` 在进入 `fsum` 之前**已经各自舍入成了双精度 float**，乘积阶段的舍入误差对 `fsum` 来说是不可逆的。本文用一组固定字面量向量与一组紧凑三元向量实测：`sumprod` 与 `fsum` 的结果恰好相差 1 个 ulp，并且 `sumprod` 的结果与本机用 `fractions.Fraction` 做精确有理数乘积求和后再一次性转 float 的值完全一致。同组工具里，`math.comb(2, 5)` 在 `n < k` 时返回 0 而不抛异常，`math.isqrt(10**16 - 1)` 与 `int(math.sqrt(...))` 相差 1，这些边界都会在下面给出可复现证据。

## 操作与核心参数

这段代码直接在 Python 3.13 运行，对照展示 2.0 处的 ulp 阶跃、nextafter 在 steps 传 5 时停在目标 y1、非法 steps 的异常文案、sumprod 与 fsum 的十六进制差异，以及 isqrt 的精确根值。建议看 float.hex() 十六进制输出，更容易看清 1 个 ulp 的差距。

```python
import math
import sys

print('python', sys.version.split()[0])
print('ulp(1.0) =', math.ulp(1.0), 'ulp(0.0) =', math.ulp(0.0))
u2 = math.ulp(2.0)
u_prev = math.ulp(math.nextafter(2.0, 1.0))
print('ulp(2.0) =', u2, 'ulp(prev2.0) =', u_prev, 'ratio =', u2 / u_prev)
print('nextafter(0.0, 1.0) =', math.nextafter(0.0, 1.0))

y1 = math.nextafter(1.0, 2.0)
r_stop = math.nextafter(1.0, y1, steps=5)
print('nextafter steps=5 hex =', r_stop.hex(), 'stops_at_y1 =', r_stop == y1)
for kw in ({'steps': -1}, {'steps': 1.5}, {'steps': True}):
    try:
        print('steps =', repr(kw['steps']), '->', math.nextafter(1.0, 2.0, **kw))
    except Exception as exc:
        print('steps =', repr(kw['steps']), '->', type(exc).__name__, str(exc))

xs = [3.000000000000001, 1.0000000000000002, -1.0]
ys = [1.0000000000000002, 3.000000000000001, 1.0000000000000002]
sp = math.sumprod(xs, ys)
fs = math.fsum(x * y for x, y in zip(xs, ys))
print('sumprod hex =', sp.hex(), 'fsum hex =', fs.hex(), 'equal =', sp == fs)
try:
    math.sumprod([1, 2], [3])
except ValueError as exc:
    print('length mismatch ->', type(exc).__name__, str(exc))

print('comb(5,2) =', math.comb(5, 2), 'comb(2,5) =', math.comb(2, 5), 'perm(5) =', math.perm(5))
print('comb(100,50) digits =', len(str(math.comb(100, 50))))
n = 10**16 - 1
r = math.isqrt(n)
print('isqrt(10**16-1) =', r, 'int(math.sqrt(n)) =', int(math.sqrt(n)))
assert math.isqrt(r * r) == r
print('all core checks passed')
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `math.ulp(x)` 浮点最小间距函数 | 返回距 x 最近的下一个浮点数与 x 的间距绝对值，接受实数 | 零返回 5e-324，正负无穷都返回正 inf，nan 返回 nan，跨 2 的幂边界间距翻倍 |
| `math.nextafter(x, y, steps=1)` 步进函数 | 返回从 x 朝 y 方向移动 steps 个浮点间距后的值，steps 默认 1 | steps 仅限关键字参数且须为非负整数，布尔 True 按 1 步接受，浮点 0.0 也抛 TypeError |
| `nextafter` 的 `steps` 不越过目标语义 | 到达或越过目标 y 时直接停在 y 上，不强制走满步数 | 相邻点传 steps=5 实测停在 y 本身，十六进制为 0x1.0000000000001p+0 |
| `math.sumprod(p, q)` 高精度点积 | 计算两个可迭代对象的点积，支持扩展精度乘积累加 | 只收位置参数，长度不等抛 ValueError 而非像 zip 静默截断，空序列返回整数 0 |
| `math.sumprod` 返回类型分派规则 | 按输入元素类型决定精确整数或浮点累加路径 | 全 int 与全 bool 返回任意精度 int，含 float 返回 float，inf 乘 0 得 nan 不抛异常 |
| `math.comb(n, k)` 与 `math.perm` | 精确组合数与排列数，perm 的 k 省略时默认为 n | n 小于 k 返回 0，负数参数抛 ValueError，浮点参数抛 TypeError，均不支持关键字传参 |
| `math.isqrt(n)` 整数平方根 | 返回整数 n 的精确整数平方根（向下取整） | 只接非负整数，避免大整数先转 float 的舍入与溢出，10 的 16 次方减 1 处比 int(sqrt) 小 1 |

## 金融网格定价与组合爆炸校验中的精度排障场景

假设你在维护一个量化定价与风险校验服务：一部分模块要计算二维网格点上相邻浮点样本的微小步长（用于判断有限差分导数的步长是否落进浮点精度噪声里），另一部分模块要计算风险因子的内积，还有配置模块要根据组合规模 `comb(n, k)` 判断枚举量是否可控，并对用户上传的超大整数面积值求精确边长。

先看有限差分步长。团队原来写死步长为 `eps = 2.220446049250313e-16`（2 的 -52 次方），在基准点 `x = 1.0` 附近没问题，但当网格点推进到 `x = 2.0` 甚至 `x = 4.0` 时，固定步长开始偏离真实的下一个可表示浮点数间距。改用 `math.ulp(x)` 之后，间距自动随二进制阶（binade）缩放：`[1, 2)` 区间是 2 的 -52 次方，`[2, 4)` 区间立即变成 2 的 -51 次方。若需要“从 x 往大方向走第 k 个可表示数”，应写 `math.nextafter(x, math.inf, steps=k)` 而不是 `x + k * ulp`——后者在跨 2 的幂边界时会把最后几步算错间距，而 `nextafter` 逐格推进且绝不会越过终点方向。

再看内积计算。团队原先写法是 `math.fsum(a[i] * b[i] for i in range(n))`，评审时有人质疑为什么不用 Python 3.12 自带的 `math.sumprod`。把本文 basic 脚本里那组 8 元固定向量代进去看：`sumprod` 给出十六进制 `0x1.5a668b9c7a35fp-1`，`fsum` 给出 `0x1.5a668b9c7a35ep-1`，末尾十六进制数字从 `e` 变成了 `f`，恰好相差 1 个 ulp（`1.1102230246251565e-16`）。原因是 `a[i] * b[i]` 在进入生成器被 `fsum` 消费之前就已经舍入了一次，而 `sumprod` 内部以扩展精度保留乘积并累加后只做一次舍入。

工程落地时还要注意参数清洗与边界防御：上游如果混用 `zip` 截断思维传入了不等长列表，`sumprod` 会直接抛 `ValueError: Inputs are not the same length` 而不是悄悄对齐，接入前应先显式校验长度。组合数接口方面，若产品要求“可组合数不足时提示参数错误”，不能直接依赖 `comb(2, 5)` 抛错——它会安静返回 `0`，必须自己先判断 `0 <= k <= n`；若把浮点形式的配置数（例如从 JSON 读进来的 `5.0`）直接传给 `comb` 或 `isqrt`，还会触发 TypeError，需要先确认其确实为整数再显式转换。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import math
import sys


def expect_err(exc_type, exc_msg, fn):
    try:
        fn()
    except exc_type as e:
        return str(e) == exc_msg
    except Exception:
        return False
    return False


def check_ulp_step_boundaries():
    try:
        u1 = math.ulp(1.0)
        prev2 = math.nextafter(2.0, 1.0)
        return (
            u1 == 2.0 ** -52
            and repr(u1) == '2.220446049250313e-16'
            and math.ulp(0.0) == 5e-324
            and math.ulp(-0.0) == 5e-324
            and math.ulp(math.inf) == math.inf
            and math.ulp(-math.inf) == math.inf
            and math.isnan(math.ulp(math.nan))
            and math.ulp(2.0) == 4.440892098500626e-16
            and u1 == math.ulp(prev2)
            and math.ulp(2.0) == 2.0 * math.ulp(prev2)
        )
    except Exception:
        return False


def check_nextafter_direction_and_extremes():
    try:
        return (
            math.nextafter(1.0, 2.0) - 1.0 == math.ulp(1.0)
            and math.nextafter(1.0, 0.0) == 0.9999999999999999
            and math.nextafter(0.0, 1.0) == 5e-324
            and math.nextafter(0.0, -1.0) == -5e-324
            and math.nextafter(1.5, 1.5) == 1.5
            and math.nextafter(math.inf, math.inf) == math.inf
            and math.nextafter(sys.float_info.max, math.inf) == math.inf
            and math.nextafter(math.inf, 1.0) == sys.float_info.max
        )
    except Exception:
        return False


def check_nextafter_steps_stop_at_target():
    try:
        y1 = math.nextafter(1.0, 2.0)
        r_stop = math.nextafter(1.0, y1, steps=5)
        m3 = math.nextafter(math.nextafter(math.nextafter(2.0, 1.0), 1.0), 1.0)
        s0 = math.nextafter(1.0, 2.0, steps=0)
        return (
            r_stop == y1
            and r_stop.hex() == '0x1.0000000000001p+0'
            and math.nextafter(1.5, 1.5, steps=5) == 1.5
            and math.nextafter(2.0, 1.0, steps=3) == m3
            and s0 == 1.0 and type(s0) is float
            and math.nextafter(1.0, math.inf, steps=10 ** 30) == math.inf
        )
    except Exception:
        return False


def check_nextafter_steps_type_errors():
    try:
        ok1 = expect_err(ValueError, 'steps must be a non-negative integer', lambda: math.nextafter(1.0, 2.0, steps=-1))
        ok2 = expect_err(TypeError, "'float' object cannot be interpreted as an integer", lambda: math.nextafter(1.0, 2.0, steps=1.5))
        ok3 = expect_err(TypeError, "'float' object cannot be interpreted as an integer", lambda: math.nextafter(1.0, 2.0, steps=0.0))
        ok4 = expect_err(TypeError, 'nextafter() takes exactly 2 positional arguments (3 given)', lambda: math.nextafter(1.0, 2.0, 3))
        b1 = math.nextafter(1.0, 2.0, steps=True)
        return ok1 and ok2 and ok3 and ok4 and b1 == 1.0000000000000002 and type(b1) is float
    except Exception:
        return False


def check_nextafter_nan_propagation():
    try:
        ok_u = expect_err(TypeError, 'must be real number, not str', lambda: math.ulp('1'))
        ok_c = expect_err(TypeError, 'math.ulp() takes exactly one argument (0 given)', lambda: math.ulp())
        return math.isnan(math.nextafter(math.nan, 1.0)) and math.isnan(math.nextafter(1.0, math.nan)) and ok_u and ok_c
    except Exception:
        return False


def check_sumprod_exact_vector_beats_fsum():
    try:
        xs = [-0.07729272079987848, -0.008112496330535644, -0.0012291590108540317, -3.6068758047123734e-06, 0.0002932294572444271, 2.4119749259434705e-07, -9.099004919664626e-07, -1.7539203789101316]
        ys = [1.5980448104420994e-06, 4.750939197467066, -0.0012494334947454975, 118855.66605462646, 6352.783005778807, -21.411044535740515, 0.012089802091593674, 0.40994799218567923]
        sp = math.sumprod(xs, ys)
        fs = math.fsum(x * y for x, y in zip(xs, ys))
        nv = sum(x * y for x, y in zip(xs, ys))
        return (
            sp != fs
            and nv == fs
            and abs(sp - fs) == math.ulp(fs)
            and sp.hex() == '0x1.5a668b9c7a35fp-1'
            and fs.hex() == '0x1.5a668b9c7a35ep-1'
        )
    except Exception:
        return False


def check_sumprod_argument_and_length_rules():
    try:
        ok_kw = expect_err(TypeError, 'math.sumprod() takes no keyword arguments', lambda: math.sumprod(x=[1], y=[2]))
        ok_1 = expect_err(TypeError, 'sumprod expected 2 arguments, got 1', lambda: math.sumprod([1]))
        ok_3 = expect_err(TypeError, 'sumprod expected 2 arguments, got 3', lambda: math.sumprod([1], [2], [3]))
        ok_len = expect_err(ValueError, 'Inputs are not the same length', lambda: math.sumprod([1, 2], [3]))
        ok_zip = len(list(zip([1, 2], [3]))) == 1
        gen_ok = math.sumprod((x for x in [1, 2]), (y for y in [3, 4])) == 11
        it_ok = math.sumprod(iter([1, 2]), iter([3, 4])) == 11
        return ok_kw and ok_1 and ok_3 and ok_len and ok_zip and gen_ok and it_ok
    except Exception:
        return False


def check_sumprod_return_types_and_specials():
    try:
        e = math.sumprod([], [])
        big = math.sumprod([10 ** 30, 1], [3, 7])
        mix = math.sumprod([1, 2], [0.5, 0.5])
        fl = math.sumprod([1.0], [2.0])
        return (
            e == 0 and type(e) is int
            and big == 3000000000000000000000000000007 and type(big) is int
            and mix == 1.5 and type(mix) is float
            and fl == 2.0 and type(fl) is float
            and math.isnan(math.sumprod([math.inf], [0.0]))
            and math.isnan(math.sumprod([math.inf, -math.inf], [1.0, 1.0]))
            and math.isnan(math.sumprod([math.nan], [0.0]))
        )
    except Exception:
        return False


def check_comb_perm_values_and_errors():
    try:
        vals = (math.comb(5, 2) == 10 and math.comb(5, 0) == 1 and math.comb(2, 5) == 0 and math.perm(5, 2) == 20 and math.perm(2, 5) == 0 and math.perm(5) == 120)
        e1 = expect_err(ValueError, 'n must be a non-negative integer', lambda: math.comb(-1, 2))
        e2 = expect_err(ValueError, 'k must be a non-negative integer', lambda: math.comb(2, -1))
        e3 = expect_err(ValueError, 'k must be a non-negative integer', lambda: math.perm(5, -1))
        e4 = expect_err(TypeError, "'float' object cannot be interpreted as an integer", lambda: math.comb(5.0, 2))
        c200 = math.comb(200, 100)
        big_ok = c200 == 90548514656103281165404177077484163874504589675413336841320 and len(str(c200)) == 59
        return vals and e1 and e2 and e3 and e4 and big_ok
    except Exception:
        return False


def check_isqrt_exact_vs_float_sqrt():
    try:
        n = 10 ** 16 - 1
        r = math.isqrt(n)
        r400 = math.isqrt(10 ** 400)
        sqrt_overflow = False
        try:
            math.sqrt(10 ** 400)
        except OverflowError as exc:
            sqrt_overflow = str(exc) == 'int too large to convert to float'
        return (
            math.isqrt(10 ** 30) == 10 ** 15
            and math.isqrt(0) == 0 and math.isqrt(1) == 1 and math.isqrt(True) == 1
            and r == 10 ** 8 - 1 and int(math.sqrt(n)) == 10 ** 8 and float(n) == 1e16
            and len(str(r400)) == 201 and r400 == 10 ** 200 and sqrt_overflow
            and expect_err(ValueError, 'isqrt() argument must be nonnegative', lambda: math.isqrt(-1))
            and expect_err(TypeError, "'float' object cannot be interpreted as an integer", lambda: math.isqrt(4.0))
        )
    except Exception:
        return False


results = [
    ('ulp_step_boundaries', check_ulp_step_boundaries()),
    ('nextafter_direction_and_extremes', check_nextafter_direction_and_extremes()),
    ('nextafter_steps_stop_at_target', check_nextafter_steps_stop_at_target()),
    ('nextafter_steps_type_errors', check_nextafter_steps_type_errors()),
    ('nextafter_nan_propagation', check_nextafter_nan_propagation()),
    ('sumprod_exact_vector_beats_fsum', check_sumprod_exact_vector_beats_fsum()),
    ('sumprod_argument_and_length_rules', check_sumprod_argument_and_length_rules()),
    ('sumprod_return_types_and_specials', check_sumprod_return_types_and_specials()),
    ('comb_perm_values_and_errors', check_comb_perm_values_and_errors()),
    ('isqrt_exact_vs_float_sqrt', check_isqrt_exact_vs_float_sqrt()),
]
assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if v is not True]
print('\n'.join(f'{k}=true' for k, _ in results))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ulp_step_boundaries=true
nextafter_direction_and_extremes=true
nextafter_steps_stop_at_target=true
nextafter_steps_type_errors=true
nextafter_nan_propagation=true
sumprod_exact_vector_beats_fsum=true
sumprod_argument_and_length_rules=true
sumprod_return_types_and_specials=true
comb_perm_values_and_errors=true
isqrt_exact_vs_float_sqrt=true
```

![math.ulp、nextafter 步长陷阱与 sumprod 精度实测 终端实测输出截图](/images/python-math-ulp-nextafter-sumprod-comb-output.png)

先看基础输出前五行关于 `ulp` 与 `nextafter` 的断言，它们共同揭示了二进制浮点的“分段等距”结构。`ulp_step_boundaries=true` 验证了 `ulp(1.0)` 等于 2 的 -52 次方、`ulp(0.0)` 与 `ulp(-0.0)` 都是 `5e-324`、正负无穷的 ulp 都是正 `inf`，并且 `math.ulp(2.0)` 是紧邻左侧浮点 ulp 的整整 2 倍。这并不矛盾：IEEE 754 双精度在规格化区间内每跨过一个 2 的幂（binade 边界），有效尾数的最低位所代表的权重就翻倍一次；而在次正规区间内部步长保持恒定的 `5e-324` 直到最小正规数边界。`nextafter_direction_and_extremes=true` 则确认 `nextafter(1.0, 0.0)` 是 `0.9999999999999999`、从 0 出发正反向各一步分别是 `5e-324` 与 `-5e-324`，`nextafter(inf, inf)` 精确等于 `inf`，最大有限浮点数再向 `inf` 跨一步也到达 `inf`。

第 3 到第 5 行聚焦 `steps` 参数契约，其中最容易误判的是“步数”两个字。`nextafter_steps_stop_at_target=true` 断言了 steps=0 原样返回 `1.0`、`nextafter(2.0, 1.0, steps=3)` 与连续手动调用三次结果完全相等，同时也证明了 `nextafter(1.0, y1, steps=5)` 并没有走出 5 步——它只走到目标 `y1` 就停住了（`0x1.0000000000001p+0`）。换句话说，`steps` 指定的是“最多推进的格数”，不是“强制位移量”，因此即使传天文数字 `10**30` 向 `inf` 前进，也只是停在目标 `inf` 而不会溢出报错。`nextafter_steps_type_errors=true` 与 `nextafter_nan_propagation=true` 补齐了参数校验细节：steps=-1 抛 ValueError，steps=1.5 和 steps=0.0 都抛 TypeError（只认 `__index__` 整数协议，不认浮点值），steps=True 因为 bool 继承自 int 被当成 1；位置传第三个参数报的是参数个数错，方向任一端为 nan 都返回 nan。

中间三行关于 `sumprod` 的输出纠正了两个常见直觉。其一是精度层次：在 `sumprod_exact_vector_beats_fsum=true` 中，那组 8 个固定浮点字面量满足 `sumprod != fsum` 且 `abs(sp - fs) == math.ulp(fs)`，同时普通内建 `sum` 在这一例里恰好等于 `fsum`。这里要特别提醒 Python 3.12 之后的读者：新版内建 `sum` 对浮点已改用 Neumaier 补偿求和（实测 `sum([0.1]*10)` 在本机是 `1.0` 而非旧版的 `0.9999999999999999`），所以它比老式逐项累加准得多；但无论 `sum` 还是 `fsum`，它们拿到的参数都已经是 `x * y` 各自舍入后的 float 乘积，唯有 `sumprod` 把乘法与加法放在内部扩展精度层面一并处理。其二是契约差异：`sumprod_argument_and_length_rules=true` 验证不等长直接抛 `ValueError: Inputs are not the same length`（对比 `zip` 会静默截断到短列表长度 1），不支持关键字参数，但接受生成器和迭代器。

最后三行覆盖组合数与整数平方根。`sumprod_return_types_and_specials=true` 表明空列表内积返回的是 `int` 类型的 `0`，全整数大数点积 `10**30` 参与计算返回精确整数 `3000000000000000000000000000007` 而不丢低位，混合浮点才走 float 分支，而 `[inf]` 配 `[0.0]` 返回 `nan` 而非抛 ValueError。`comb_perm_values_and_errors=true` 验证了 `comb(2,5)` 与 `perm(2,5)` 都返回 0、`perm(5)` 默认参数为 `n` 得 120、`comb(200,100)` 是精确的 59 位整数，以及负数与浮点参数的 ValueError、TypeError 精确消息。`isqrt_exact_vs_float_sqrt=true` 是本文最值得截图记住的对照：对 `n = 10**16 - 1`，`math.sqrt` 先把 `n` 转成 float，而 `10**16` 已超过 53 位尾数精确表示上限（约 `9.007e15`），`float(n)` 直接舍入成了 `1e16` 这个完全平方数，于是 `int(math.sqrt(n))` 得到 `100000000`，而 `math.isqrt(n)` 准确给出 `99999999`；到了 `10**400` 这种量级，`math.sqrt` 更是直接抛 OverflowError，`isqrt` 依然给出精确的 `10**200`。

## 常见报错与排查对照

下表汇总了在本机 Python 3.13.10 上实测复现的报错与静默边界行为。排查时建议先对照异常类型（ValueError、TypeError 还是 OverflowError），再核对触发条件属于参数类型不符、取值越界还是长度不一致。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| ValueError: steps must be a non-negative integer | nextafter 的 steps 传了负整数（例如 -1） | 只用非负整数指定最大推进格数；需要反向移动时把目标 y 放到较小方向 |
| TypeError: nextafter() takes exactly 2 positional arguments (3 given) | 把 steps 当成第三个位置参数传给 nextafter | 改成关键字写法 `math.nextafter(x, y, steps=3)` |
| TypeError: 'float' object cannot be interpreted as an integer | steps、comb、perm 或 isqrt 收到浮点参数（含 0.0、5.0） | 先确认值确实是整数再调用 int() 转换，不要直接拿浮点配置传入 |
| ValueError: Inputs are not the same length | sumprod 两个可迭代对象长度不相等 | 调用前显式校验长度一致，不要套用 zip 自动截断的习惯 |
| TypeError: math.sumprod() takes no keyword arguments | 给 sumprod 传 x=、y= 或 p=、q= 关键字实参 | sumprod 只按位置传两个序列 `math.sumprod(p, q)` |
| ValueError: n must be a non-negative integer / k must be a non-negative integer | comb 或 perm 的 n 传负数、或 k 传负数 | 区分 n 与 k 分别校验非负；若要求 k 不超过 n 需额外自行判断（不足时函数返回 0） |
| OverflowError 超大整数开方失败或 isqrt 负数错误 | math.sqrt 遇超大整数无法转 float，或 isqrt 收到负数 | 大整数开方改用 math.isqrt 并先确认非负，不要用 int(math.sqrt(n)) 求精确整数根 |

## 次正规边界、精确有理数对拍与组合恒等式进阶验证

基础脚本验证了单点与错误契约，进阶脚本则把验证提升到数学不变量层面：观察最小正规数与最大次正规数交界处 ulp 是否跳变，用 fractions.Fraction 精确有理数对拍 sumprod 的真实舍入次数，检验长度检查与无穷值求值的先后顺序，并用组合恒等式和大整数浮点往返误差核对 comb、perm 与 isqrt 的边界不变量。

```python
import math
from fractions import Fraction


def err_info(fn):
    try:
        fn()
        return ('OK', '')
    except Exception as e:
        return (type(e).__name__, str(e))


def check_ulp_subnormal_boundary_no_jump():
    try:
        min_normal = 2.2250738585072014e-308
        max_sub = math.nextafter(min_normal, 0.0)
        return (
            min_normal.hex() == '0x1.0000000000000p-1022'
            and max_sub.hex() == '0x0.fffffffffffffp-1022'
            and math.ulp(min_normal) == 5e-324
            and math.ulp(max_sub) == 5e-324
            and min_normal - max_sub == 5e-324
        )
    except Exception:
        return False


def check_nextafter_binade_walk_consistency():
    try:
        a1 = math.nextafter(1.0, 4.0)
        a2 = math.nextafter(2.0, 4.0)
        a_down = math.nextafter(2.0, 1.0)
        manual = 1.0
        for _ in range(16):
            manual = math.nextafter(manual, 2.0)
        steps16 = math.nextafter(1.0, 2.0, steps=16)
        return (
            a1.hex() == '0x1.0000000000001p+0'
            and a2.hex() == '0x1.0000000000001p+1'
            and a_down.hex() == '0x1.fffffffffffffp+0'
            and math.ulp(1.0) == 2.0 ** -52
            and math.ulp(2.0) == 2.0 ** -51
            and math.ulp(4.0) == 2.0 ** -50
            and steps16 == manual
            and steps16 == 1.0 + 16.0 * (2.0 ** -52)
            and math.nextafter(1.0, 2.0, steps=10 ** 20) == 2.0
        )
    except Exception:
        return False


def check_sumprod_fraction_exact_rounding():
    try:
        vecs = [
            ([1.1, -2.3, 4.5, -0.7], [3.3, 0.2, -1.1, 9.9]),
            ([1e8 + 0.1, 1.0, -1e8, 3.0], [1.0, 1.0, 1.0, 0.125]),
            ([3.000000000000001, 1.0000000000000002, -1.0], [1.0000000000000002, 3.000000000000001, 1.0000000000000002]),
            ([0.1, 0.2, 0.3, 0.4], [0.7, 0.6, 0.5, 0.4]),
            ([10 ** 10 + 0.5, -10 ** 10, 1.25], [1.0, 1.0, 0.5]),
        ]
        for xs, ys in vecs:
            exact = sum((Fraction(x) * Fraction(y) for x, y in zip(xs, ys)), Fraction(0))
            if math.sumprod(xs, ys) != float(exact):
                return False
        xs3, ys3 = vecs[2]
        sp3 = math.sumprod(xs3, ys3)
        fs3 = math.fsum(x * y for x, y in zip(xs3, ys3))
        return sp3.hex() == '0x1.4000000000003p+2' and fs3.hex() == '0x1.4000000000004p+2' and sp3 != fs3
    except Exception:
        return False


def check_sumprod_length_checked_before_values():
    try:
        r1 = err_info(lambda: math.sumprod([math.inf], [1.0, 2.0]))
        r2 = err_info(lambda: math.sumprod([math.nan, 1.0], [1.0]))
        r3 = err_info(lambda: math.sumprod([], [1.0]))
        same_inf = math.sumprod([math.inf, 2.0], [1.0, 3.0])
        neg_inf = math.sumprod([-math.inf, 2.0], [1.0, 3.0])
        return (
            r1 == ('ValueError', 'Inputs are not the same length')
            and r2 == ('ValueError', 'Inputs are not the same length')
            and r3 == ('ValueError', 'Inputs are not the same length')
            and same_inf == math.inf and neg_inf == -math.inf
        )
    except Exception:
        return False


def check_sumprod_bool_and_bigint_cancellation():
    try:
        b = math.sumprod([True, True], [True, 2])
        cancel = math.sumprod([10 ** 60, -10 ** 60, 5], [13, 13, 2])
        exact_one = math.sumprod([10 ** 80 + 1, -10 ** 80], [1, 1])
        fmix = math.sumprod([True, False, 2], [0.25, 100.0, 0.5])
        return (
            b == 3 and type(b) is int
            and cancel == 10 and type(cancel) is int
            and exact_one == 1 and type(exact_one) is int
            and fmix == 1.25 and type(fmix) is float
        )
    except Exception:
        return False


def check_comb_perm_algebraic_identities():
    try:
        for n in range(1, 31):
            for k in range(0, n + 1):
                if math.comb(n, k) != math.comb(n, n - k):
                    return False
                if math.perm(n, k) != math.comb(n, k) * math.factorial(k):
                    return False
                if k >= 1 and math.comb(n, k) != math.comb(n - 1, k - 1) + math.comb(n - 1, k):
                    return False
        return (
            math.comb(0, 0) == 1
            and math.perm(7, 0) == 1
            and math.perm(7, 7) == math.factorial(7)
            and math.perm(12) == math.factorial(12)
        )
    except Exception:
        return False


def check_comb_float_conversion_roundoff():
    try:
        c100 = math.comb(100, 50)
        c200 = math.comb(200, 100)
        via_float = float(c100)
        via_naive_fact = math.factorial(5) / (math.factorial(2) * math.factorial(3))
        return (
            int(via_float) != c100
            and isinstance(via_naive_fact, float)
            and math.comb(5, 2) == int(via_naive_fact)
            and c200 % 2 == 0
            and c100 % 2 == 0
            and math.perm(50) == math.factorial(50)
        )
    except Exception:
        return False


def check_comb_perm_full_error_matrix():
    try:
        cases = [
            (lambda: math.comb(-1, 2), 'ValueError', 'n must be a non-negative integer'),
            (lambda: math.perm(-1, 2), 'ValueError', 'n must be a non-negative integer'),
            (lambda: math.comb(2, -1), 'ValueError', 'k must be a non-negative integer'),
            (lambda: math.perm(5, -1), 'ValueError', 'k must be a non-negative integer'),
            (lambda: math.comb(5.0, 2), 'TypeError', "'float' object cannot be interpreted as an integer"),
            (lambda: math.perm(5.0), 'TypeError', "'float' object cannot be interpreted as an integer"),
            (lambda: math.perm(5, 2.0), 'TypeError', "'float' object cannot be interpreted as an integer"),
            (lambda: math.comb(5, 2, 1), 'TypeError', 'comb expected 2 arguments, got 3'),
            (lambda: math.perm(5, 2, 1), 'TypeError', 'perm expected at most 2 arguments, got 3'),
            (lambda: math.perm(), 'TypeError', 'perm expected at least 1 argument, got 0'),
            (lambda: math.comb(n=5, k=2), 'TypeError', 'math.comb() takes no keyword arguments'),
        ]
        all_ok = all(err_info(fn) == (et, em) for fn, et, em in cases)
        return all_ok and math.comb(True, True) == 1 and math.perm(True) == 1
    except Exception:
        return False


def check_isqrt_power_boundaries_diverge():
    try:
        for e in (16, 18, 20, 22):
            n = 10 ** e - 1
            half = 10 ** (e // 2)
            if math.isqrt(n) != half - 1 or int(math.sqrt(n)) != half:
                return False
        for k in (1, 2, 10, 10 ** 8, 10 ** 15, 10 ** 20):
            for n in (k * k - 1, k * k, k * k + 2 * k):
                r = math.isqrt(n)
                if not (r * r <= n < (r + 1) * (r + 1)):
                    return False
            if math.isqrt(k * k - 1) != k - 1 or math.isqrt(k * k + 2 * k) != k:
                return False
        return True
    except Exception:
        return False


def check_isqrt_type_domain_and_huge():
    try:
        r = math.isqrt(10 ** 400)
        cases = [
            (lambda: math.isqrt(-1), 'ValueError', 'isqrt() argument must be nonnegative'),
            (lambda: math.isqrt(-10 ** 30), 'ValueError', 'isqrt() argument must be nonnegative'),
            (lambda: math.isqrt(4.0), 'TypeError', "'float' object cannot be interpreted as an integer"),
            (lambda: math.isqrt('4'), 'TypeError', "'str' object cannot be interpreted as an integer"),
        ]
        return (
            all(err_info(fn) == (et, em) for fn, et, em in cases)
            and r == 10 ** 200
            and math.isqrt(True) == 1 and math.isqrt(False) == 0
            and err_info(lambda: math.isqrt())[0] == 'TypeError'
        )
    except Exception:
        return False


results = [
    ('ulp_subnormal_boundary_no_jump', check_ulp_subnormal_boundary_no_jump()),
    ('nextafter_binade_walk_consistency', check_nextafter_binade_walk_consistency()),
    ('sumprod_fraction_exact_rounding', check_sumprod_fraction_exact_rounding()),
    ('sumprod_length_checked_before_values', check_sumprod_length_checked_before_values()),
    ('sumprod_bool_and_bigint_cancellation', check_sumprod_bool_and_bigint_cancellation()),
    ('comb_perm_algebraic_identities', check_comb_perm_algebraic_identities()),
    ('comb_float_conversion_roundoff', check_comb_float_conversion_roundoff()),
    ('comb_perm_full_error_matrix', check_comb_perm_full_error_matrix()),
    ('isqrt_power_boundaries_diverge', check_isqrt_power_boundaries_diverge()),
    ('isqrt_type_domain_and_huge', check_isqrt_type_domain_and_huge()),
]
assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if v is not True]
print('\n'.join(f'{k}=true' for k, _ in results))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ulp_subnormal_boundary_no_jump=true
nextafter_binade_walk_consistency=true
sumprod_fraction_exact_rounding=true
sumprod_length_checked_before_values=true
sumprod_bool_and_bigint_cancellation=true
comb_perm_algebraic_identities=true
comb_float_conversion_roundoff=true
comb_perm_full_error_matrix=true
isqrt_power_boundaries_diverge=true
isqrt_type_domain_and_huge=true
```

进阶输出的前两行把 ulp 与 nextafter 的几何结构补完整了。`ulp_subnormal_boundary_no_jump=true` 特意挑选了最小正规数 `2.2250738585072014e-308`（十六进制 `0x1.0000000000000p-1022`）与紧邻它的最大次正规数 `0x0.fffffffffffffp-1022`：在普通 2 的幂边界 ulp 会翻倍，但在“次正规到正规”的交界处 `math.ulp` 两者都还是 `5e-324`、间距不跳变。原因在于次正规数没有隐含的首位 1，指数固定在最底档，尾数按线性整数格点排布，直到最小正规数仍是同一张线性网格的延续，跨过最小正规数后才切换到下一档阶码。`nextafter_binade_walk_consistency=true` 则在 `[1, 2)`、`[2, 4)`、`[4, 8)` 区间分别验证 `2**-52`、`2**-51`、`2**-50` 的精确十六进制步长，并确认 steps=16 与循环手动调用 16 次 `nextafter` 结果完全一致。

第 3 行到第 5 行深入 `sumprod` 的内部计算语义。`sumprod_fraction_exact_rounding=true` 用标准库 `fractions.Fraction` 把每个输入 float 转成精确有理数，计算精确有理数乘积之和 `sum(Fraction(x)*Fraction(y))`，再通过 `float(...)` 做一次最近舍入，结果在全部 5 组测试向量上都与 `math.sumprod` 完全相等；其中第 3 组紧凑三元向量的十六进制对比是 `sumprod` 得 `0x1.4000000000003p+2` 而 `fsum` 得 `0x1.4000000000004p+2`，普通 `sum` 也落在 `...04` 那一侧。这直接解释了为什么比 `fsum` 更准：差的那 1 个 ulp 来自逐项 `x*y` 的预舍入，而不是加法求和顺序。`sumprod_length_checked_before_values=true` 和 `sumprod_bool_and_bigint_cancellation=true` 进一步确认了两个工程细节：长度不等检查发生在数值累加之前——`sumprod([inf], [1.0, 2.0])` 抛的是长度 ValueError 而不是返回 `inf`，所以即使第一个元素是 NaN 或无穷也无法掩盖长度错误；返回类型方面布尔元素按整数处理（`[True, True]` 配 `[True, 2]` 得 int `3`），`10**60` 级别的正负整数精确抵消再混合小整数仍得到精确 int，而 `[inf]` 方向合法且长度一致时正常返回正负 `inf`。

中间第 6、7 行检验组合与排列的代数结构及浮点近似陷阱。`comb_perm_algebraic_identities=true` 对 `n` 从 1 到 30 的全部 `k` 穷举验证了三个恒等式：对称性 `comb(n, k) == comb(n, n-k)`、帕斯卡恒等式 `comb(n, k) == comb(n-1, k-1) + comb(n-1, k)`、以及 `perm(n, k) == comb(n, k) * factorial(k)`，同时 `perm(n, 0)` 与 `comb(0, 0)` 都是 1。`comb_float_conversion_roundoff=true` 则演示了为什么不能把大组合数转成 float 再转回来：`int(float(comb(100, 50)))` 与原来的精确整数 `comb(100, 50)` 不相等，float 只有 53 位尾数（约 16 位十进制有效数字），而 `comb(100,50)` 是 30 位整数，转换过程必然丢失尾部精度；至于小数值 `comb(5,2)` 用阶乘浮点除法能凑对，只是因为 `5` 很小没有触发舍入误差，不能推广到中大 `n`。

最后三行系统压测了错误矩阵与整数根边界。`comb_perm_full_error_matrix=true` 一次性核对了 11 种错误输入的精确异常类型与消息文本，包括容易忽略的 `perm(-1, 2)` 报的是 `n` 非负错、`perm()` 零参数报 `perm expected at least 1 argument, got 0`、`perm(5, 2, 1)` 报 `perm expected at most 2 arguments, got 3`（注意与 `comb expected 2 arguments, got 3` 措辞不同），以及 `comb` 不接受关键字参数。`isqrt_power_boundaries_diverge=true` 发现浮点 sqrt 的偏差并不是罕见孤例：对 `n = 10**e - 1`（`e` 取 16、18、20、22），`math.isqrt(n)` 一律精确等于 `10**(e//2) - 1`，而 `int(math.sqrt(n))` 一律因 float 预舍入越过平方边界而偏大 1；与此同时对所有测试基数 `k`，`isqrt` 都严格满足平方夹逼不变量 `r*r <= n < (r+1)*(r+1)`。`isqrt_type_domain_and_huge=true` 确认负数（含超大负数 `-10**30`）统一报 `isqrt() argument must be nonnegative`，字符串 `'4'` 与浮点 `4.0` 都报 TypeError，而 `10**400` 的平方根精确为 `10**200`。

## 注意事项与适用边界

- `math.ulp` 对正负无穷都返回正 `inf`、对 nan 返回 nan，做间距比较或阈值判断前先用 `math.isfinite` 排除非有限值，避免把无穷当步长用。
- `nextafter` 的 `steps` 只接受非负整数且不会越过目标 `y`；若业务需要“允许超调固定步数”或反向负步长，不要硬传负数 steps，应自行显式循环或调整目标参数。
- `sumprod` 遇到长度不一致立即抛 ValueError 而不会截断；全整数输入走任意精度整数累加，一旦混入任意一个 float 或 nan 结果类型与舍入路径就会切换，接入前注意元素类型一致性。
- `comb` 在 `n < k` 时返回 0 而不抛错，`isqrt` 也不接受浮点与负数；不要用 `int(math.sqrt(n))` 替代 `math.isqrt` 做大整数精确开方，53 位尾数舍入会让平方边界差 1。

