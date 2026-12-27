---
title: math 对数指数精度补偿、换底截断与 pow 异常分叉实测
slug: python-math-log1p-expm1-exp2-pow-domain-errors
summary: log1p 与 expm1 补偿小值精度，上溢抛错下溢归零，math.pow 与内置幂在异常类型上全面分叉
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-05'
publishedAt: '2026-08-05'
tags:
- python
- math
- precision
- floating-point
---

这篇深入 math 模块的对数、指数、幂函数家族，实测 `log1p` 与 `expm1` 的小值精度补偿机制、`exp` 与 `exp2` 上溢抛错和下溢静默归零的不对称行为、两参 `log` 换底运算的末位舍入误差与底数为 1 时的除零异常，以及 `math.pow` 和内置幂运算在返回类型、负数开方、零的负次幂和 NaN 输入上的全面分叉，全部数值与异常文案均在 Python 3.13.10 Windows 实机跑通。

浮点计算最常见的误解是把数学恒等式直接搬到二进制浮点里。数学上 ln(1+x) 在 x 趋近 0 时近似等于 x，exp(x)-1 也一样，但在 float64 里 1.0 附近的相邻浮点间距约为 2.22e-16：当你写下 1 + 1e-16 时，加法这一步就已经把 1e-16 舍入掉了，传给 `math.log` 的输入实际就是 1.0，结果只能是 0.0。`math.log1p` 与 `math.expm1` 存在的意义就是在函数内部避免先算 1+x 或先减 1 这种灾难性抵消，本机实测 `math.log1p(1e-16)` 与 `math.expm1(1e-16)` 都精确等于浮点字面量 `1e-16`。在金融微利率、小概率对数似然或灵敏度微扰场景里，参数一旦落到 1e-8 以下，这组函数就是正确性底线。

第二组反直觉集中在错误处理的「异常类型三分天下」。`math` 模块并不是遇到所有数学错误都抛 ValueError：负数或零取对数、`log1p(-1)` 这种对数极点、`sqrt(-1.0)` 抛的是 ValueError，消息固定为 `"math domain error"`；而 `exp(710)`、`exp2(1024)` 上溢抛的是 OverflowError，消息为 `"math range error"`，两者在继承树上互不包含。更隐蔽的是两参 `math.log` 当底数等于 1 时（包括 x 也等于 1 即 0/0 的情形），抛出的居然是 ZeroDivisionError 且消息为 `"float division by zero"`。与此同时下溢方向完全不抛异常，`math.exp(-800)` 和 `math.exp2(-1075)` 静悄悄地变成 `0.0`——上溢中断、下溢静默归零，只看异常日志发现不了下溢。

第三组大坑来自 `math.pow` 与内置幂运算的分道扬镳。把 `math.pow` 当成永远返回 float 的同义词虽然没错，但它在定义域边界上的行为与 `**` 几乎处处不同：负底数非整数次幂 `math.pow` 抛 ValueError，而 `(-8.0) ** 0.5` 返回复数；0 的负次幂在本机 Windows 上 `math.pow` 抛 ValueError，内置幂却抛 ZeroDivisionError；`math.pow` 对 `1.0` 的 NaN 次幂和 NaN 的 0 次幂还遵循 C99 规范返回精确的 `1.0` 而不传播 NaN。再加上 `log(1000, 10)` 实测为 `2.9999999999999996` 导致 `int()` 少算一位数量级，本篇把特殊输入矩阵、符号零和异常继承树一次理清。

## 操作与核心参数

下面这段核心代码不依赖 `__file__`，用 python -X utf8 -c 即可在任意目录执行，不写文件。辅助函数 `show` 把浮点返回值格式化为 `float.hex()` 精确十六进制表示，非浮点用 `repr`，异常捕获成 `类型名: 消息` 单行文本，因此 stderr 恒为空、退出码为 0。

输出共 21 行固定 ASCII 文本：前四行对照 1e-16 上的 `log1p`/`log` 与 `expm1`/`exp` 差异；接着展示对数极点报错、负无穷极限、指数上下溢与次正规非零下溢；中间给出 `log(1000, 10)` 截断对比、底数为 1 的除零异常、无穷输入组合与符号零符号位；最后五行展示 `math.pow` 与内置幂在负数开方、零负次幂和 NaN 上的分叉。多轮执行逐字节一致。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import math


def show(fn):
    try:
        v = fn()
        if isinstance(v, float):
            return v.hex()
        return repr(v)
    except Exception as e:
        return type(e).__name__ + ': ' + str(e)


lines = []
lines.append('log1p(1e-16) = ' + show(lambda: math.log1p(1e-16)))
lines.append('log(1+1e-16) = ' + show(lambda: math.log(1 + 1e-16)))
lines.append('expm1(1e-16) = ' + show(lambda: math.expm1(1e-16)))
lines.append('exp(1e-16)-1 = ' + show(lambda: math.exp(1e-16) - 1.0))
lines.append('log1p(-1) = ' + show(lambda: math.log1p(-1)))
lines.append('log1p(-inf) = ' + show(lambda: math.log1p(float('-inf'))))
lines.append('expm1(-inf) = ' + show(lambda: math.expm1(float('-inf'))))
lines.append('exp(710) = ' + show(lambda: math.exp(710)))
lines.append('exp(-800) = ' + show(lambda: math.exp(-800)))
lines.append('exp(-745) > 0 = ' + repr(math.exp(-745) > 0.0))
lines.append('log1p(-0.0) sign = ' + repr(math.copysign(1.0, math.log1p(-0.0))))
lines.append('log(1000,10) = ' + show(lambda: math.log(1000, 10)) + ' int=' + str(int(math.log(1000, 10))))
lines.append('log10(1000) = ' + show(lambda: math.log10(1000)))
lines.append('log(8,1) = ' + show(lambda: math.log(8, 1)))
lines.append('log(1,1) = ' + show(lambda: math.log(1, 1)))
lines.append('log(inf,inf) isnan = ' + repr(math.isnan(math.log(float('inf'), float('inf')))))
lines.append('pow(-8,0.5) = ' + show(lambda: math.pow(-8, 0.5)))
lines.append('(-8.0)**0.5 type = ' + type((-8.0) ** 0.5).__name__)
lines.append('pow(0.0,-1.0) = ' + show(lambda: math.pow(0.0, -1.0)))
lines.append('0.0**-1.0 = ' + show(lambda: 0.0 ** -1.0))
lines.append('pow(1.0,nan) = ' + show(lambda: math.pow(1.0, float('nan'))))
sys.stdout.write('\n'.join(lines) + '\n')
```

| 特殊值、域错误与实测边界 | 正常域行为与返回类型 | 特殊值、域错误与实测边界 |
|---|---|---|
| `math.log1p(x)` 与 `math.log(x)` | 计算 ln(1+x) 与 ln(x)，返回 float | 1e-16 时 log1p 精确得 1e-16 而 log(1+x) 得 0.0；log1p(-1) 与 log(0) 均抛 ValueError |
| `math.expm1(x)` 与 `math.exp(x)` | 计算 exp(x)-1 与 exp(x)，返回 float | expm1(-0.0) 保负零，expm1(-inf) 得 -1.0，expm1(+inf) 得 inf；exp 上溢抛 OverflowError |
| `math.exp2(x)` 底数 2 指数函数 | 直接计算以 2 为底的指数 2 的 x 次方 | exp2(10) 得 1024.0，exp2(1024) 抛 OverflowError，exp2(-1074) 为最小正次正规数 |
| `math.log(x, base)` 两参形式 | 内部按自然对数相除换底并返回 float 值 | log(1000, 10) 为 2.9999999999999996 致 int 得 2；底数为 1 时抛 ZeroDivisionError |
| `math.log2(x)` 与 `math.log10(x)` | 专用二进制与十进制对数，返回 float | `log2(2**29)` 精确得 29.0，`log10(1000)` 精确得 3.0；对 0 取对数抛 ValueError |
| `math.pow(x, y)` 双参实数幂 | 两操作数都转 float 走实数域幂，恒返回 float | 负底非整指数抛 ValueError；本机 0.0 负次幂也抛 ValueError；幂上溢抛 OverflowError |
| 内置幂运算 `**`（双星号二元操作符写法） | 按操作数类型分派：整数幂给 int，浮点幂给 float | 负浮点底非整指数给 complex；0.0 负次幂抛 ZeroDivisionError；`2**1024` 不溢出 |
| `math.isnan` / `isinf` / `copysign` | 辅助判定 NaN、无穷大与浮点数正负符号位 | 正负零用 `==` 无法区分，必须用 copysign 或 `.hex()` 检查符号位 |

## 金融微利率计息与风险概率对数计算

一个同时处理微利率计息与概率评分的计算服务，每天接收小到 1e-16 的日利率增量用于计算复利因子，风险模块把大量小概率事件连乘或累加 `log1p(-p)`，报表层还要按交易额估算数量级位数。代码评审写的都是教科书公式，上线后却出现三类怪事：微利率收益率恒为 0、概率连乘归零后样本无法区分、估算 1000 的位数竟得到 2。

先看微利率模块。如果写成 `math.log(1 + r)` 或 `math.exp(r) - 1`，当 r 小到 1e-16 时两个公式都直接输出 0.0，导致按天复利累计时小利率完全蒸发。改成 `math.log1p(r)` 与 `math.expm1(rate)` 后，本机实测 1e-16 输入都精确等于 `1e-16`。离线校验可用 `Decimal` 开 60 位精度算参考值做对照，避免朴素公式偏差；测试里还要保留符号零断言：利率为 `-0.0` 时 `log1p(-0.0)` 与 `expm1(-0.0)` 都保持负零，下游若靠符号位判方向，`v == 0.0` 区分不了正负零，必须调 `math.copysign(1.0, v)`。

再看概率与对数似然模块。很多工程师知道「概率连乘下溢成 0，所以改成累加对数概率」，但忽略了对数概率自身的域错误：`p` 一旦因为上游噪声变成略大于 1 的浮点值，`log1p(-p)` 的输入就会小于 -1，直接抛 ValueError 且消息为 `"math domain error"`；即使输入恰好等于 -1（概率为 100% 的互补端），本机实测也不是返回负无穷，而是同样抛 ValueError。因此因此入循环前要把 `p` 校验在合法开区间内并显式捕获 ValueError，还要拦住 NaN：`log1p(nan)` 返回 NaN 不抛错，混进累加和会污染整批结果。

最后做三层防线收口。第一，指数与幂的上溢捕获分开写：`exp(710)`、`exp2(1024)`、`math.pow(2, 1024)` 抛的是 OverflowError（`"math range error"`），底数为 1 的 `log` 抛的是 ZeroDivisionError，只有 ValueError 兜底会漏掉这两类。第二，下溢要用 `v == 0.0` 主动检测：像 `exp(-800)` 这种结果静默归零时不给任何异常，监控指标应记录下溢发生次数，对数空间结果落在次正规区间（如 `exp(-745)` 大于 0 但小于最小正常数 2.2250738585072014e-308）时也要意识到精度已只剩少量有效位。第三，算十进制位数或二进制幂次改用专用 `math.log10`、`math.log2`，别对 `int(math.log(x, 10))` 截断；NaN 输入先用 `math.isnan` 拦截，防止 `pow` 把 NaN 变成 `1.0`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
sys.stdout.reconfigure(newline='\n')
import math


def catch_exc(fn):
    try:
        return ('OK', fn())
    except Exception as e:
        return (type(e).__name__, str(e))


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def is_neg_zero(v):
    return isinstance(v, float) and v == 0.0 and math.copysign(1.0, v) == -1.0 and v.hex() == '-0x0.0p+0'


def is_pos_zero(v):
    return isinstance(v, float) and v == 0.0 and math.copysign(1.0, v) == 1.0 and v.hex() == '0x0.0p+0'


def c_log1p_tiny_beats_log():
    v = math.log1p(1e-16)
    naive = math.log(1 + 1e-16)
    return v == 1e-16 and v.hex() == '0x1.cd2b297d889bcp-54' and naive == 0.0 and is_pos_zero(naive) and (1 + 1e-16) == 1.0


def c_expm1_tiny_beats_exp_sub1():
    v = math.expm1(1e-16)
    naive = math.exp(1e-16) - 1.0
    return v == 1e-16 and v.hex() == '0x1.cd2b297d889bcp-54' and naive == 0.0 and is_pos_zero(naive)


def c_log1p_pole_raises_domain_valueerror():
    return (
        catch_exc(lambda: math.log1p(-1)) == ('ValueError', 'math domain error')
        and catch_exc(lambda: math.log1p(float('-inf'))) == ('ValueError', 'math domain error')
        and catch_exc(lambda: math.log(0)) == ('ValueError', 'math domain error')
        and catch_exc(lambda: math.log(0, 10)) == ('ValueError', 'math domain error')
        and catch_exc(lambda: math.log2(0)) == ('ValueError', 'math domain error')
    )


def c_expm1_inf_limits_log1p_nan():
    pinf = math.expm1(float('inf'))
    ninf = math.expm1(float('-inf'))
    return (
        pinf == float('inf') and math.isinf(pinf)
        and ninf == -1.0 and type(ninf) is float
        and math.isnan(math.log1p(float('nan')))
    )


def c_signed_zero_preserved_three():
    return (
        is_neg_zero(math.log1p(-0.0))
        and is_neg_zero(math.expm1(-0.0))
        and is_neg_zero(math.sqrt(-0.0))
        and catch_exc(lambda: math.sqrt(-1.0)) == ('ValueError', 'math domain error')
    )


def c_exp_exp2_overflow_range_error():
    return (
        catch_exc(lambda: math.exp(710)) == ('OverflowError', 'math range error')
        and catch_exc(lambda: math.exp2(1024)) == ('OverflowError', 'math range error')
        and math.isfinite(math.exp(709.78))
        and math.exp2(10) == 1024.0 and type(math.exp2(10)) is float
        and math.exp2(0.5) == math.sqrt(2)
        and math.log2(1024) == 10.0
    )


def c_exp_exp2_underflow_silent_subnormal():
    sub = math.exp(-745)
    return (
        math.exp(-800) == 0.0
        and math.exp2(-1075) == 0.0
        and is_pos_zero(math.exp(-800))
        and sub > 0.0 and sub < 2.2250738585072014e-308
        and math.exp2(-1074).hex() == '0x0.0000000000001p-1022'
    )


def c_log_two_arg_trunc_loses_digit():
    return (
        math.log(1000, 10) == 2.9999999999999996
        and repr(math.log(1000, 10)) == '2.9999999999999996'
        and int(math.log(1000, 10)) == 2
        and math.log10(1000) == 3.0 and int(math.log10(1000)) == 3
        and math.log(10**6, 10) == 5.999999999999999
        and math.log10(10**6) == 6.0
        and math.log(2**29, 2) == 29.000000000000004
        and math.log2(2**29) == 29.0
    )


def c_log_base_one_zero_division():
    return (
        catch_exc(lambda: math.log(8, 1)) == ('ZeroDivisionError', 'float division by zero')
        and catch_exc(lambda: math.log(1, 1)) == ('ZeroDivisionError', 'float division by zero')
        and catch_exc(lambda: math.log(float('inf'), 1)) == ('ZeroDivisionError', 'float division by zero')
        and not issubclass(ZeroDivisionError, ValueError)
    )


def c_log_inf_and_bad_base_matrix():
    return (
        math.isnan(math.log(float('inf'), float('inf')))
        and is_pos_zero(math.log(8, float('inf')))
        and math.log(float('inf'), 10) == float('inf') and math.isinf(math.log(float('inf'), 10))
        and catch_exc(lambda: math.log(8, -2)) == ('ValueError', 'math domain error')
        and catch_exc(lambda: math.log(8, 0)) == ('ValueError', 'math domain error')
    )


results = [
    ('log1p_tiny_beats_log', run_check(c_log1p_tiny_beats_log)),
    ('expm1_tiny_beats_exp_sub1', run_check(c_expm1_tiny_beats_exp_sub1)),
    ('log1p_pole_raises_domain_valueerror', run_check(c_log1p_pole_raises_domain_valueerror)),
    ('expm1_inf_limits_log1p_nan', run_check(c_expm1_inf_limits_log1p_nan)),
    ('signed_zero_preserved_three', run_check(c_signed_zero_preserved_three)),
    ('exp_exp2_overflow_range_error', run_check(c_exp_exp2_overflow_range_error)),
    ('exp_exp2_underflow_silent_subnormal', run_check(c_exp_exp2_underflow_silent_subnormal)),
    ('log_two_arg_trunc_loses_digit', run_check(c_log_two_arg_trunc_loses_digit)),
    ('log_base_one_zero_division', run_check(c_log_base_one_zero_division)),
    ('log_inf_and_bad_base_matrix', run_check(c_log_inf_and_bad_base_matrix)),
]
failed = [k for k, v in results if v is not True]
assert not failed and len(results) == 10 and len({k for k, _ in results}) == 10, failed
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
log1p_tiny_beats_log=true
expm1_tiny_beats_exp_sub1=true
log1p_pole_raises_domain_valueerror=true
expm1_inf_limits_log1p_nan=true
signed_zero_preserved_three=true
exp_exp2_overflow_range_error=true
exp_exp2_underflow_silent_subnormal=true
log_two_arg_trunc_loses_digit=true
log_base_one_zero_division=true
log_inf_and_bad_base_matrix=true
```

![math 对数指数精度补偿、换底截断与 pow 异常分叉实测 终端实测输出截图](/images/python-math-log1p-expm1-exp2-pow-domain-errors-output.png)

basic 前四项验证小值补偿与对数极点。`log1p_tiny_beats_log=true` 证明 `math.log1p(1e-16)` 精确等于 `1e-16`（十六进制 `0x1.cd2b297d889bcp-54`），而 `math.log(1 + 1e-16)` 是正 `0.0`（`0x0.0p+0`），因为 `1 + 1e-16` 加法后已等于 1.0。`expm1_tiny_beats_exp_sub1=true` 对称成立：`math.expm1(1e-16)` 精确等于 `1e-16`，而 `math.exp(1e-16) - 1.0` 得 `0.0`——`math.exp(1e-16)` 被舍入到 1.0，减 1 只剩正零。`log1p_pole_raises_domain_valueerror=true` 打破「极点返回负无穷」的直觉：`log1p(-1)`、`log1p(float("-inf"))`、`log(0)`、`log(0, 10)` 和 `log2(0)` 全部抛 ValueError 且 `str(e)` 精确为 `"math domain error"`。`expm1_inf_limits_log1p_nan=true` 区分无穷与 NaN：`expm1(+inf)` 返回正无穷 `inf`，`expm1(-inf)` 返回精确 `-1.0`（指数趋 0 再减 1），`log1p(nan)` 不抛错只返回 NaN。

第五到七项讲符号零与指数「上抛下不抛」。`signed_zero_preserved_three=true` 对 `log1p(-0.0)`、`expm1(-0.0)` 和 `sqrt(-0.0)` 同时断言 `v == 0.0`、`math.copysign(1.0, v) == -1.0` 和 `.hex()` 为 `-0x0.0p+0`；而 `sqrt(-1.0)` 抛 ValueError `"math domain error"`。IEEE 754 里正负零相等，`==` 测不出负零丢失。`exp_exp2_overflow_range_error=true` 验证 `math.exp(710)` 与 `math.exp2(1024)` 都抛 OverflowError 且消息精确为 `"math range error"`；界内 `math.exp(709.78)` 有限，`math.exp2(10) == 1024.0` 且类型为 float，`math.exp2(0.5)` 精确等于 `math.sqrt(2)`（`1.4142135623730951`），`math.log2(1024)` 为 `10.0`。`exp_exp2_underflow_silent_subnormal=true` 证明下溢不抛异常：`math.exp(-800) == 0.0` 与 `math.exp2(-1075) == 0.0` 成立，而 `math.exp(-745)` 大于 0 却小于最小正常数 `2.2250738585072014e-308`（次正规区），`math.exp2(-1074)` 的 `.hex()` 精确为 `"0x0.0000000000001p-1022"`（最小正次正规数）。

第八、九项摊开换底误差与底数 1 陷阱。`log_two_arg_trunc_loses_digit=true` 断言 `math.log(1000, 10)` 精确为 `2.9999999999999996`（`repr` 逐字相同），`int()` 截断得 2，而 `math.log10(1000)` 精确 `3.0` 得 3；大数同样偏：`log(10**6, 10)` 是 `5.999999999999999`（`log10` 为 6.0），`log(2**29, 2)` 是 `29.000000000000004`（`log2` 为 29.0）。两参 `log` 在 C 层先算两个自然对数再相除，舍入叠加让整数商偏移末位间距，一旦向下偏，`int()` 就砍掉一位。`log_base_one_zero_division=true` 测了 `math.log(8, 1)`、`math.log(1, 1)`、`math.log(float("inf"), 1)`，全部抛 ZeroDivisionError 且消息为 `"float division by zero"`——`log(1, 1)` 虽是 0/0 情形也得除零异常而非 NaN，且 `ZeroDivisionError` 不是 ValueError 子类。

最后 `log_inf_and_bad_base_matrix=true` 补齐无穷与非法底矩阵：`math.log(float("inf"), float("inf"))` 按不定式返回 NaN（`isnan` 为 True）而不抛错；`math.log(8, float("inf"))` 返回正号 `0.0`（`copysign` 为正）；`math.log(float("inf"), 10)` 返回正无穷 `inf`；负底 `math.log(8, -2)` 和零底 `math.log(8, 0)` 则抛 ValueError `"math domain error"`。与 `log1p(-1)` 抛域错误、`log(1,1)` 抛除零放在一起看，就能理解 Python 在底层数学库返回值与浮点标志之上定义了自己的一套异常映射，不能只凭极限直觉写断言。

## 常见报错与排查对照

下表汇总本篇实测的八类典型报错与异常静默现象，按异常类型或返回特征、根因与对应处理办法排列，方便对照日志文案直接定位分支。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| ValueError: math domain error（log1p 或 log） | 对数输入小于或等于 0（如 log1p 输入 -1），或对负数开平方 | 调用前检查定义域；注意 log1p(-1) 与 log(0) 不返回负无穷而是抛错 |
| OverflowError: math range error | exp(710)、exp2(1024) 或 math.pow(2, 1024) 指数结果超出 float 上限 | 捕获 OverflowError 而非 ValueError，或改用对数域运算避免直接求大指数 |
| ZeroDivisionError: float division by zero | 两参 math.log 的底数等于 1（含 log(1, 1) 与 log(inf, 1)） | 校验底数必须大于 0 且不等于 1，异常捕获补上 ZeroDivisionError |
| int(math.log(1000, 10)) 得到 2 而非 3 | 两参 log 换底除法末位舍入成 2.9999999999999996 后被 int 向下截断 | 数量级与位数改用 math.log10、math.log2 或整数长度方式计算 |
| math.pow(0.0, -1.0) 抛 ValueError | 本机 Windows CPython 对 math.pow 零底负指数按域错误处理 | 本机按 ValueError 捕获并与内置幂的 ZeroDivisionError 分开处理 |
| `0.0 ** -1.0` 抛 ZeroDivisionError | 内置幂对零的负次幂单独定义了除零分支，文案含 cannot be raised to a negative power | 捕获 ZeroDivisionError，不要在混用 `**` 与 `math.pow` 时只写一种 except |
| math.exp(-800) 静默变成 0.0 不报错 | 指数结果低于最小次正规数发生下溢，Python 下溢不抛异常 | 对概率连乘改用对数累加；指数计算后用 v == 0.0 检测并记录指标 |
| math.pow(1.0, nan) 得到 1.0 掩盖缺失值 | C99 pow 规定 1 的任意次幂与任意底 0 次幂优先返回 1.0 | 在幂运算前先用 math.isnan 检查操作数，不要把结果 1.0 当成正常计算值 |

## 进阶：math.pow 与内置幂五维分叉矩阵

进阶脚本专攻 `math.pow` 与内置幂运算的深层分叉，并把 `math` 模块三套异常继承关系、`Decimal` 高精度参考对照、专用对数精确性与无穷边界组合成十组硬断言。你会看到同一个负底数开方在两个入口分别走向 ValueError 和复数分支，0 的负次幂在本机走出两种异常类型，而 NaN 在 `pow` 里有两个「免疫传染」的特殊点。全部检查都不调用三角或复数数学函数，只用 `math` 实数函数、内置运算与十进制参考。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import math
from decimal import Decimal, localcontext


def catch_exc(fn):
    try:
        return ('OK', fn())
    except Exception as e:
        return (type(e).__name__, str(e))


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def is_neg_zero(v):
    return isinstance(v, float) and v == 0.0 and math.copysign(1.0, v) == -1.0 and v.hex() == '-0x0.0p+0'


def is_pos_zero(v):
    return isinstance(v, float) and v == 0.0 and math.copysign(1.0, v) == 1.0 and v.hex() == '0x0.0p+0'


def c_pow_neg_frac_math_vs_builtin():
    return (
        catch_exc(lambda: math.pow(-8, 0.5)) == ('ValueError', 'math domain error')
        and catch_exc(lambda: math.pow(-1.0, 0.5)) == ('ValueError', 'math domain error')
        and type((-8.0) ** 0.5) is complex
        and isinstance((-8.0) ** 0.5, complex)
        and math.pow(9, 0.5) == 3.0
    )


def c_pow_always_float_builtin_keeps_int():
    return (
        math.pow(-8, 3) == -512.0 and type(math.pow(-8, 3)) is float
        and math.pow(2, 10) == 1024.0 and type(math.pow(2, 10)) is float
        and type((-8) ** 3) is int and (-8) ** 3 == -512
        and type(2 ** 10) is int
        and math.pow(2, 3) == 8.0
    )


def c_pow_overflow_msg_and_bigint():
    mp = catch_exc(lambda: math.pow(2, 1024))
    bp = catch_exc(lambda: 2.0 ** 1024)
    big = 2 ** 1024
    return (
        mp == ('OverflowError', 'math range error')
        and bp[0] == 'OverflowError'
        and 'Result too large' in bp[1]
        and bp[1] != 'math range error'
        and len(str(big)) == 309
        and big > 10**307
    )


def c_pow_zero_neg_exp_split():
    mp1 = catch_exc(lambda: math.pow(0.0, -1.0))
    mp3 = catch_exc(lambda: math.pow(0.0, -3.0))
    mpn2 = catch_exc(lambda: math.pow(-0.0, -2.0))
    mpn3 = catch_exc(lambda: math.pow(-0.0, -3.0))
    bp1 = catch_exc(lambda: 0.0 ** -1.0)
    return (
        mp1 == ('ValueError', 'math domain error')
        and mp3 == ('ValueError', 'math domain error')
        and mpn2 == ('ValueError', 'math domain error')
        and mpn3 == ('ValueError', 'math domain error')
        and bp1 == ('ZeroDivisionError', '0.0 cannot be raised to a negative power')
    )


def c_pow_negzero_parity_and_zero0():
    return (
        is_neg_zero(math.pow(-0.0, 3.0))
        and is_pos_zero(math.pow(-0.0, 2.0))
        and math.pow(0.0, 0.0) == 1.0 and type(math.pow(0.0, 0.0)) is float
        and is_neg_zero((-0.0) ** 3)
    )


def c_pow_nan_immune_two_special():
    return (
        math.pow(1.0, float('nan')) == 1.0
        and math.pow(float('nan'), 0.0) == 1.0
        and not math.isnan(math.pow(1.0, float('nan')))
        and math.isnan(math.pow(2.0, float('nan')))
        and math.isnan(math.pow(float('nan'), 2.0))
        and math.isnan(math.log1p(float('nan')))
    )


def c_math_err_family_three_branches():
    calls = [
        lambda: math.log1p(-1),
        lambda: math.exp(710),
        lambda: math.log(8, 1),
        lambda: math.pow(-8, 0.5),
        lambda: 0.0 ** -1.0,
        lambda: math.pow(0.0, -1.0),
    ]
    outcomes = [catch_exc(fn) for fn in calls]
    c_ve = sum(1 for t, _ in outcomes if t == 'ValueError')
    c_oe = sum(1 for t, _ in outcomes if t == 'OverflowError')
    c_zd = sum(1 for t, _ in outcomes if t == 'ZeroDivisionError')

    def guarded(fn):
        try:
            fn()
            return 'NO_ERR'
        except (ValueError, OverflowError, ZeroDivisionError):
            return 'HANDLED'

    handled = sum(1 for fn in calls if guarded(fn) == 'HANDLED')
    return (
        (c_ve, c_oe, c_zd) == (3, 1, 2)
        and handled == 6
        and not issubclass(OverflowError, ValueError)
        and not issubclass(ZeroDivisionError, ValueError)
        and issubclass(OverflowError, ArithmeticError)
        and issubclass(ZeroDivisionError, ArithmeticError)
    )


def c_log1p_decimal_reference_exact():
    with localcontext() as ctx:
        ctx.prec = 60
        ref_l = (Decimal(1) + Decimal('1e-16')).ln()
        ref_e = Decimal('1e-16').exp() - Decimal(1)
        err_comp = abs(Decimal('1e-16') - ref_e)
        err_naive = abs(Decimal('0') - ref_e)
        return (
            float(ref_l) == 1e-16
            and float(ref_l) == math.log1p(1e-16)
            and math.log(1 + 1e-16) == 0.0
            and abs(Decimal(str(math.expm1(1e-16))) - ref_e) < Decimal('1e-32')
            and err_comp < Decimal('1e-30') < err_naive
        )


def c_dedicated_log10_log2_exact_powers():
    ok10 = all(math.log10(10**k) == float(k) for k in (1, 2, 3, 6, 9, 12, 15, 22))
    ok2 = all(math.log2(2**k) == float(k) for k in (1, 2, 10, 29, 53))
    return (
        ok10
        and ok2
        and math.log(1000, 10) != 3.0
        and math.log10(1000) == 3.0
        and math.log(10**6, 10) != 6.0
        and math.log2(2**29) == 29.0
    )


def c_exp_boundary_inf_zero_semantics():
    eminf = math.exp(float('-inf'))
    em1inf = math.expm1(float('-inf'))
    return (
        is_pos_zero(eminf)
        and eminf == 0.0
        and is_pos_zero(math.exp2(float('-inf')))
        and math.exp(float('inf')) == float('inf')
        and math.isnan(math.exp(float('nan')))
        and em1inf == -1.0
        and em1inf != eminf
    )


results = [
    ('pow_neg_frac_math_vs_builtin', run_check(c_pow_neg_frac_math_vs_builtin)),
    ('pow_always_float_builtin_keeps_int', run_check(c_pow_always_float_builtin_keeps_int)),
    ('pow_overflow_msg_and_bigint', run_check(c_pow_overflow_msg_and_bigint)),
    ('pow_zero_neg_exp_split', run_check(c_pow_zero_neg_exp_split)),
    ('pow_negzero_parity_and_zero0', run_check(c_pow_negzero_parity_and_zero0)),
    ('pow_nan_immune_two_special', run_check(c_pow_nan_immune_two_special)),
    ('math_err_family_three_branches', run_check(c_math_err_family_three_branches)),
    ('log1p_decimal_reference_exact', run_check(c_log1p_decimal_reference_exact)),
    ('dedicated_log10_log2_exact_powers', run_check(c_dedicated_log10_log2_exact_powers)),
    ('exp_boundary_inf_zero_semantics', run_check(c_exp_boundary_inf_zero_semantics)),
]
failed = [k for k, v in results if v is not True]
assert not failed and len(results) == 10 and len({k for k, _ in results}) == 10, failed
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
pow_neg_frac_math_vs_builtin=true
pow_always_float_builtin_keeps_int=true
pow_overflow_msg_and_bigint=true
pow_zero_neg_exp_split=true
pow_negzero_parity_and_zero0=true
pow_nan_immune_two_special=true
math_err_family_three_branches=true
log1p_decimal_reference_exact=true
dedicated_log10_log2_exact_powers=true
exp_boundary_inf_zero_semantics=true
```

前三项拆开定义域与返回类型。`pow_neg_frac_math_vs_builtin=true` 验证 `math.pow(-8, 0.5)` 和 `math.pow(-1.0, 0.5)` 都抛 ValueError `"math domain error"`，而 `(-8.0) ** 0.5` 的 `type(...) is complex` 为 True（返回复数），对照 `math.pow(9, 0.5)` 精确为 `3.0`。根源是 `math.pow` 把两个参数都强转成 C double 走实数域 `pow`，负数非整指数越界；内置 `**` 遇到负浮点底与非整指数则自动进入复数幂分支。`pow_always_float_builtin_keeps_int=true` 确认 `math.pow(-8, 3)` 返回 float `-512.0`（十六进制 `-0x1.0000000000000p+9`），`math.pow(2, 10)` 与 `math.pow(2, 3)` 也都是 float；而 `(-8) ** 3` 和 `2 ** 10` 类型精确为 int。把 `math.pow` 结果传给要求 int 的索引或位运算会直接类型不符。`pow_overflow_msg_and_bigint=true` 对比三种上界：`math.pow(2, 1024)` 抛 OverflowError `"math range error"`；`2.0 ** 1024` 也抛 OverflowError 但消息含 `"Result too large"` 且不等于 `"math range error"`，本机 Windows 上 `str(e)` 是带 errno 数字的元组文本 `(34, ...)` 形式（跨平台建议断言子串 `"Result too large"` 而非整句）；整数 `2**1024` 不溢出，十进制 `str` 长度精确 309 位且大于 `10**307`。

第四、五、六项聚焦零、负零与 NaN。`pow_zero_neg_exp_split=true` 是本机 Windows 实测重点：`math.pow(0.0, -1.0)`、`math.pow(0.0, -3.0)`、`math.pow(-0.0, -2.0)`、`math.pow(-0.0, -3.0)` 四个调用全部抛 ValueError 且消息为 `"math domain error"`——这与部分平台文档提到的返回无穷或 range 错误不同，本机 Python 3.13.10 就是 ValueError；而 `0.0 ** -1.0` 抛 ZeroDivisionError，消息精确为 `"0.0 cannot be raised to a negative power"`。混用两种写法必须同时处理两种异常类型。`pow_negzero_parity_and_zero0=true` 验证奇偶保号：`math.pow(-0.0, 3.0)` 是负零（`copysign` 为 -1），`math.pow(-0.0, 2.0)` 是正零（`copysign` 为 1），`math.pow(0.0, 0.0)` 得 `1.0`，内置 `(-0.0) ** 3` 也是负零。`pow_nan_immune_two_special=true` 钉死 C99 `pow` 两个特例：`math.pow(1.0, float("nan"))` 精确为 `1.0` 而非 NaN，`math.pow(float("nan"), 0.0)` 也是 `1.0`；但 `math.pow(2.0, nan)` 和 `math.pow(nan, 2.0)` 仍返回 NaN。底数为 1 或指数为 0 时 NaN 失去「传染性」，若审计把 NaN 当未知值，`pow` 会把缺失数据悄悄变成合法的 `1.0`。

第七、八项给出异常族归并与高精度基准。`math_err_family_three_branches=true` 连跑六个必错调用（`log1p(-1)`、`exp(710)`、`log(8, 1)`、`math.pow(-8, 0.5)`、`0.0 ** -1.0`、`math.pow(0.0, -1.0)`），异常计数 `(ValueError, OverflowError, ZeroDivisionError)` 精确为 `(3, 1, 2)`：只写 `except ValueError` 只能接住其中 3 个，改成三元组后 6 个全部接住。`issubclass(OverflowError, ArithmeticError)` 与 `issubclass(ZeroDivisionError, ArithmeticError)` 都为 True，且两者都不是 ValueError 子类。`log1p_decimal_reference_exact=true` 在 `localcontext()` 里把 Decimal 精度临时设为 60 位（不污染全局上下文），`(Decimal(1) + Decimal("1e-16")).ln()` 转 float 后等于 `1e-16` 且等于 `math.log1p(1e-16)`；同时验证 `abs(Decimal(str(math.expm1(1e-16))) - ref_e) < 1e-32` 及 `err_comp < 1e-30 < err_naive`——`err_naive` 是朴素 `exp(x)-1` 所得 `0.0` 相对参考值的绝对偏差（约 1e-16），补偿函数把偏差压下了十几个数量级。

最后两项看专用对数与无穷边界。`dedicated_log10_log2_exact_powers=true` 对 `k` 取自 `(1, 2, 3, 6, 9, 12, 15, 22)` 验证 `math.log10(10**k)` 全等于 `float(k)`，对 `k` 取自 `(1, 2, 10, 29, 53)` 验证 `math.log2(2**k)` 全等于 `float(k)`；而两参 `math.log` 同样输入会偏（`math.log(1000, 10) != 3.0` 与 `math.log(10**6, 10) != 6.0` 均成立，对照 `log10(1000)` 与 `log2(2**29)` 精确相等）。CPython 对 `log10`、`log2` 有专门处理路径，离散位数或幂次估算应优先用它们。`exp_boundary_inf_zero_semantics=true` 收束无穷极限：`math.exp(float("-inf"))` 与 `math.exp2(float("-inf"))` 都返回正零 `0.0`，`math.exp(float("inf"))` 返回 `inf`，`math.exp(float("nan"))` 返回 NaN；而 `math.expm1(float("-inf"))` 返回 `-1.0` 而非 `0.0`（断言 `em1inf != eminf` 成立），极限值相差常数 1。

## 注意事项与适用边界

- 断言浮点结果时整数结果（如 1024.0、-1.0、1.0）可用等值比较加 type 检查，非精确超越数用容差比较；测负零绝不能用等于 0 判断，必须配合 copysign 或 hex。
- 内置浮点幂上溢时 OverflowError 的消息文本来自底层 C 运行库 errno，在 Windows 上是带 (34, ...) 数字的元组形式，跨平台脚本断言请匹配子串或直接断言异常类型。
- 本文 Windows 实测中 math.pow 对零底负指数抛 ValueError 而内置幂抛 ZeroDivisionError；把代码迁移到不同操作系统或 Python 小版本前，应在目标环境重跑边界矩阵。
- Decimal 高精度参考计算适合离线核对与测试基准，不要把 60 位精度 Decimal 放进每微秒都计时的热路径替代 math；NaN 检查优先在数据入口处统一做。

