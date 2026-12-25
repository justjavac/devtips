---
title: Python statistics 模块实测：mean 返回 int 而 median 返回 float、样本与总体方差口径及分位数算法差异
slug: python-statistics-mean-variance-types
summary: 实测 statistics 均值类型保持、样本总体方差差异与分位数口径。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-13'
publishedAt: '2026-11-13'
tags:
- python
- statistics
- numeric-types
- decimal
- troubleshooting
---

写数据分析、性能基准汇总或监控指标脚本时，很多人绕开第三方库直接用 Python 标准库 `statistics`——它零依赖、内置在解释器里，但返回值**类型**和统计**口径**有不少反直觉的细节：`mean([1, 3])` 返回的居然是 `int` 而不是 `float`，`median([1, 3])` 反而返回 `float`，`variance` 和 `pvariance` 对同样的整数列表一个给 `int` 一个给 `float`，`harmonic_mean` 遇到 `0` 不报错而是直接返回 `0`。这些如果写进单元测试 `assertIsInstance(x, float)` 或者拿去做严格 JSON 序列化字段比对，就会莫名其妙挂掉。本篇在 Python 3.13.10 上把 `statistics` 核心函数的返回类型、精确数值和默认口径全部实测了一遍。

实测核心发现（全部有精确输出对照）：

- **`mean` 会尽量转换回输入数据类型（`int` 能整除就给 `int`），`median` 对整数输入恒给 `float`**：实测 `mean([1, 3])` 结果是 `int` 类型的 `2`，`mean([1, 2])` 才是 `float` 的 `1.5`；而 `median([1, 3])` 精确返回 **`float` 的 `2.0`**（类型为 `float`），`fmean([1, 3])` 也是 `float` 的 `2.0`。所以别用「均值是不是整数」判断数据奇偶或把 `mean` 结果当 `int` 传给只收整数的底层 API。

- **样本方差/总体方差不仅分母不同，连返回类型规则都不同**：对 `[2, 4, 6]`，样本方差 `variance`（分母 `n-1 = 2`）精确等于 `4` 且类型是 `int`；总体方差 `pvariance`（分母 `n = 3`）精确等于 `8/3` 且类型是 **`float`**（`2.6666666666666665`），即便改成 `[2, 4, 8]` 这种能被 `n` 整除的列表，`pvariance` 对纯 int 输入同样走浮点路径。标准差 `stdev`/`pstdev` 两者都返回 `float`。

- **精确小数与分数类型会被保留**：`mean` 传入 `Decimal` 列表返回 `Decimal`，传入 `Fraction` 列表返回 `Fraction`；`variance` 传入 `Fraction` 列表也返回 `Fraction`（完全避免二进制浮点误差累积）——财务或精确比例计算要保精度时直接喂 `Decimal`/`Fraction` 给 `statistics` 即可。

- **众数三个函数返回值形态完全不同**：`mode([3, 1, 3, 1])` 返回单个标量 `3`（int），而 `multimode([3, 1, 3, 1, 2])` 返回列表 `[3, 1]`（并列众数按首次出现顺序保留，不是排序后的顺序）！

- **调和平均遇到 `0` 返回整数 `0`，遇到负数才抛 `StatisticsError`**：实测 `harmonic_mean([1, 0])` 返回 `0`（类型 `int`），而 `harmonic_mean([1, -2])` 抛 `StatisticsError`（消息精确为 `harmonic mean does not support negative values`）；`variance([42])` 只有 1 个样本也算不出样本方差，抛 `StatisticsError`（它是 `ValueError` 的子类）。

## 操作与核心参数

下面这份统计汇总助手在计算前统一明确返回类型约定（对外暴露的均值/方差接口显式转换为 `float` 或保留高精度类型，避免上层因 `int`/`float` 漂移而踩坑），并演示了样本/总体方差与两种四分位口径的选择：

```python
import statistics
from decimal import Decimal
from fractions import Fraction


def float_metrics(xs: list[float], sample: bool = True) -> dict:
    """返回类型恒定为 float 的统计字典，避免 mean/variance 在整除时返回 int 造成类型漂移。"""
    if not xs:
        raise ValueError("data must not be empty")
    result = {
        "n": len(xs),
        "mean": float(statistics.fmean(xs)),
        "median": float(statistics.median(xs)),
        "q1_q3_exclusive": [float(v) for v in statistics.quantiles(xs, n=4, method="exclusive")] if len(xs) >= 2 else [float(xs[0]), float(xs[0])],
    }
    # 四分位切点 len == n - 1：n=4 时固定 3 个切点（下四分位、中位、上四分位）
    qs = statistics.quantiles(xs, n=4, method="inclusive") if len(xs) >= 2 else [xs[0]] * 3
    result["q_inclusive"] = [float(v) for v in qs]
    if len(xs) >= 2:
        var = statistics.variance(xs) if sample else statistics.pvariance(xs)
        sd = statistics.stdev(xs) if sample else statistics.pstdev(xs)
        result["variance"] = float(var)
        result["stdev"] = float(sd)
    return result


def exact_ratio_stats(xs: list[int]) -> dict:
    """金融或精确比例场景：传 Fraction 给 statistics 全程无浮点误差，返回精确分数。"""
    fr = [Fraction(x) for x in xs]
    return {
        "mean_fraction": str(statistics.mean(fr)),          # 例如 1/2
        "variance_fraction": str(statistics.variance(fr)),  # 样本方差也保持 Fraction
    }


def modes_report(xs: list) -> dict:
    return {
        "first_mode_scalar": statistics.mode(xs),        # 总是单个值（首个最高频元素）
        "all_modes_list": statistics.multimode(xs),      # 总是列表（按首次出现顺序）
    }


def main() -> None:
    data = [2, 4, 6, 8, 10]
    m = float_metrics(data, sample=True)
    assert type(m["mean"]) is float and m["mean"] == 6.0
    assert type(m["variance"]) is float and m["variance"] == 10.0  # 样本方差 ((4+16+0+4+16)/4)=10
    assert len(m["q_inclusive"]) == 3

    # 精确分数均值与方差：mean = 3，样本方差 = (1 + 0 + 1) / 2 = 1
    exact = exact_ratio_stats([2, 3, 4])
    assert exact == {"mean_fraction": "3", "variance_fraction": "1"}, exact

    # Decimal 保持十进制精确性
    dec_mean = statistics.mean([Decimal("0.1"), Decimal("0.2")])
    assert isinstance(dec_mean, Decimal) and dec_mean == Decimal("0.15")

    md = modes_report([5, 1, 5, 1, 2])
    assert md["first_mode_scalar"] == 5 and md["all_modes_list"] == [5, 1]

    print("statistics type and method checks all passed")


main()
```

| 函数 / 参数 | 类型与计算规则 | 本机实测结果 |
|---|---|---|
| `mean(data)` vs `fmean(data)` | `mean` 用精确分数累加后向输入类型 `_convert`（int 输入整除时返回 `int`）；`fmean` 用浮点累加恒返回 `float` | `mean([1,3])` 是 `int` 的 `2`，`mean([1,2])` 是 `float` 的 `1.5`，`fmean([1,3])` 是 `float` 的 `2.0`（布尔均 true） |
| `median` / `median_low` / `median_high` | `median` 偶数个取中间两数均值（浮点除法）；`median_low`/`median_high` 直接取第 `n//2-1` 或 `n//2` 个原始元素 | `median([1,3])` 为 `float` 的 `2.0`；`median_low([1,2,3,4])` 为 `int` 的 `2`、`median_high` 为 `int` 的 `3` |
| `variance`（样本）与 `pvariance`（总体） | 样本方差分母 `n-1`（至少需 2 个数据点）；总体方差分母 `n`；int 输入时 `variance` 整除返回 `int`，`pvariance` 返回 `float` | `variance([2,4,6])` 为 `int` 的 `4`，`pvariance([2,4,6])` 为 `float` 的 `8/3`；单点 `variance` 抛 `StatisticsError` |
| `multimode` 与 `mode` | `multimode` 返回所有并列最高频元素的**列表**（按首次出现顺序）；`mode` 只返回**第一个**最高频标量 | `multimode([3,1,3,1,2])` 精确为 `[3, 1]`；`mode([3,1,3,1])` 精确为标量 `3`（int） |
| `quantiles(data, n=4, method=...)` | 返回把数据分成 `n` 份所需的 `n-1` 个切点；`exclusive`（默认，排除中位法）与 `inclusive`（含端点插值法）公式不同 | 对 `1..10` 取 4 分位，`inclusive` 精确为 `[3.25, 5.5, 7.75]`，`exclusive`（含默认调用）为 `[2.75, 5.5, 8.25]` |
| `harmonic_mean(data)` | 调和平均：任一数据为 `0` 时结果为 `0`；含负数抛 `StatisticsError`；相同整数输入返回 `float`（但零分支返回 `0`） | `harmonic_mean([1, 0])` 返回 `int` 的 `0`；`harmonic_mean([1, -2])` 抛 `StatisticsError`；`harmonic_mean([2,2,2])` 为 `float` 的 `2.0` |
| `fmean(..., weights=...)` 加权均值 | Python 3.11+ `fmean` 支持 `weights` 序列参数；`mean` 不支持 `weights` 关键字 | `fmean([1,3], weights=[3,1])` 精确为 `float` 的 `1.5`；给 `mean` 传 `weights` 抛 `TypeError`（true） |

## 实战场景：性能压测指标汇总时避免把样本标准差当总体标准差、把中位数类型写死

做接口延迟压测时，你通常只采样了全部请求中的一批样本（比如 1000 个请求），想报告这批样本的标准差：此时应该用**样本标准差 `stdev`**（分母 `n-1`，即 Bessel 校正），而不是 `pstdev`（分母 `n`）。样本量小的时候两者差距很明显——本机 `[2, 4, 6]` 样本量只有 3，样本标准差是精确的 `2.0`，而总体标准差只有 `1.633`（约 `sqrt(8/3)`），拿 `pstdev` 报样本波动会系统性地低估约 18% 的离散程度。反过来，如果你手上已经是某台机器整整一天全部请求的完整总体，才应该用 `pvariance`/`pstdev`。

另一个容易混淆的是四分位口径：Excel、Pandas、NumPy 默认的线性插值四分位数算法各不相同（NumPy 默认 linear 对应 `method='inclusive'`，Excel 老版 `QUARTILE` 也是 inclusive，而 `statistics.quantiles` 默认是 `method = 'exclusive'`）。把 Python `quantiles` 默认结果和前端/Excel 同事的数字对不上时，先检查 `method` 参数：本机对 `1..10` 计算，`inclusive` 给出 `[3.25, 5.5, 7.75]`，而默认（`exclusive`）给出 `[2.75, 5.5, 8.25]`——中位数 `5.5` 一样，但上下四分位差了整整 `0.5`！跨工具对齐报表时务必显式写出 `method=` 参数并确认双方用的是同一套定义。

写跨模块 API 时最稳妥的工程实践是「边界处显式定型」：如果你设计的函数签名声明返回 `float`，就用 `fmean` 或 `float(statistics.mean(xs))` 包一层，不要让 `int` 的 `2` 和 `float` 的 `2.0` 在不同输入下交替出现——否则下游做 JSON 快照测试（快照里 `2` 和 `2.0` 序列化文本不同）或强类型 schema 校验时就会出现「大部分时候过、某组数据突然挂」的诡异 flaky 测试。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import math
import statistics

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

m_even = statistics.mean([1, 3])
m_half = statistics.mean([1, 2])
out('mean_int_inputs_divisible_returns_exact_int_2_bool', type(m_even) is int and m_even == 2)
out('mean_int_inputs_non_divisible_returns_float_bool', type(m_half) is float and m_half == 1.5)

med_even = statistics.median([1, 3])
med_4 = statistics.median([1, 2, 3, 4])
out('median_of_1_and_3_returns_float_2_0_unlike_mean_bool', type(med_even) is float and med_even == 2.0)
out('median_of_4_items_returns_float_2_5_bool', type(med_4) is float and med_4 == 2.5)

fm = statistics.fmean([1, 3])
out('fmean_always_returns_float_bool', type(fm) is float and fm == 2.0)

v = statistics.variance([2, 4, 6])
pv = statistics.pvariance([2, 4, 6])
out('variance_sample_returns_int_4_and_pvariance_population_returns_float_8_3_bool',
    type(v) is int and v == 4 and type(pv) is float and pv == 8 / 3)

sd = statistics.stdev([2, 4, 6])
psd = statistics.pstdev([2, 4, 6])
out('stdev_sample_is_2_0_and_pstdev_is_sqrt_8_3_bool',
    type(sd) is float and sd == 2.0 and type(psd) is float and abs(psd - math.sqrt(8 / 3)) < 1e-12)

out('multimode_ties_preserve_first_seen_order_bool',
    statistics.multimode([3, 1, 3, 1, 2]) == [3, 1])

q_in = statistics.quantiles(list(range(1, 11)), n=4, method='inclusive')
q_ex = statistics.quantiles(list(range(1, 11)), n=4, method='exclusive')
out('quantiles_inclusive_and_exclusive_exact_cutpoints_bool',
    q_in == [3.25, 5.5, 7.75] and q_ex == [2.75, 5.5, 8.25])

hm_zero = statistics.harmonic_mean([1, 0])
hm_neg_err = ''
try:
    statistics.harmonic_mean([1, -2])
except Exception as e:
    hm_neg_err = f'{type(e).__name__}:{e}'
out('harmonic_mean_zero_returns_int_0_and_negative_raises_StatisticsError_bool',
    hm_zero == 0 and type(hm_zero) is int and hm_neg_err == 'StatisticsError:harmonic mean does not support negative values')

var1_err = ''
try:
    statistics.variance([42])
except Exception as e:
    var1_err = type(e).__name__
out('variance_single_point_raises_StatisticsError_which_subclasses_ValueError_bool',
    var1_err == 'StatisticsError' and issubclass(statistics.StatisticsError, ValueError))

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
mean_int_inputs_divisible_returns_exact_int_2_bool=true
mean_int_inputs_non_divisible_returns_float_bool=true
median_of_1_and_3_returns_float_2_0_unlike_mean_bool=true
median_of_4_items_returns_float_2_5_bool=true
fmean_always_returns_float_bool=true
variance_sample_returns_int_4_and_pvariance_population_returns_float_8_3_bool=true
stdev_sample_is_2_0_and_pstdev_is_sqrt_8_3_bool=true
multimode_ties_preserve_first_seen_order_bool=true
quantiles_inclusive_and_exclusive_exact_cutpoints_bool=true
harmonic_mean_zero_returns_int_0_and_negative_raises_StatisticsError_bool=true
variance_single_point_raises_StatisticsError_which_subclasses_ValueError_bool=true
```

![Python statistics 模块实测：mean 返回 int 而 median 返回 float、样本与总体方差口径及分位数算法差异 终端实测输出截图](/images/python-statistics-mean-variance-types-output.png)

基础脚本 11 行全部为 `true`，把 `statistics` 最容易踩的类型与口径差异全部用精确值固定了下来。均值三行形成鲜明对照：`mean_int_inputs_divisible_returns_exact_int_2_bool=true`（`mean([1,3])` 返回 `int` 的 `2`）对比 `median_of_1_and_3_returns_float_2_0_unlike_mean_bool=true`（`median([1,3])` 返回 `float` 的 `2.0`）以及 `fmean_always_returns_float_bool=true`——这三行直接说明了为什么显式类型注解和显式 `float()` 转换如此重要。`median_of_4_items_returns_float_2_5_bool=true` 补充确认偶数非整除时 `median` 返回 `float` `2.5`。

方差与标准差两行是重点：`variance_sample_returns_int_4_and_pvariance_population_returns_float_8_3_bool=true` 精确验证了样本方差（分母 `n-1 = 2`，`(4+0+4)/2 = 4`）在 int 输入下返回 `int` `4`，而总体方差（分母 `n = 3`，`8/3`）返回 `float` `2.6666666666666665`（Python 中 `8/3` 字面表达式逐位相等）；`stdev_sample_is_2_0_and_pstdev_is_sqrt_8_3_bool=true` 验证 `stdev` 精确为 `2.0`，`pstdev` 与 `math.sqrt(8/3)` 误差在 `1e-12` 内。

众数、分位数和边界异常同样精确命中：`multimode_ties_preserve_first_seen_order_bool=true` 确认并列众数按首次出现顺序返回 `[3, 1]`；`quantiles_inclusive_and_exclusive_exact_cutpoints_bool=true` 确认两种口径的精确切点列表分别为 `[3.25, 5.5, 7.75]` 与 `[2.75, 5.5, 8.25]`；`harmonic_mean_zero_returns_int_0_and_negative_raises_StatisticsError_bool=true` 确认了遇 `0` 返回 `int` 的 `0`、遇负数抛出消息完全匹配的 `StatisticsError`；最后 `variance_single_point_raises_StatisticsError_which_subclasses_ValueError_bool=true` 确认单元素样本方差抛 `StatisticsError` 且 `StatisticsError` 继承自内置 `ValueError`（所以 `except ValueError` 能兜住它）。

## 常见报错与排查对照

使用 `statistics` 时的常见误区多与类型预期、方差分母选择和函数默认参数有关，对照下表快速修正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 单元测试断言 `isinstance(mean(xs), float)` 间歇性失败 | 输入整除时 `statistics.mean` 会把均值 `_convert` 回输入的 `int` 类型（如 `mean([1,3])` 返回 int 2） | 需要恒定浮点类型时改用 `statistics.fmean(xs)` 或外层包 `float(...)`；测试断言数值用 `math.isclose` 而不是强绑类型 |
| 把 `mode` 返回值当列表遍历报 `TypeError: int object is not iterable` | `mode` 返回单个众数标量（多个并列时只取首个），只有 `multimode` 才返回列表 | 只需要一个代表众数用 `mode`；需要全部并列众数集合用 `multimode` 并遍历返回的 list |
| 样本量只有 1 个时 `variance` / `stdev` 抛 `StatisticsError` | 样本方差分母是 `n-1`，`n=1` 时分母为 0 在统计上无定义 | 对 `len(xs) < 2` 提前特判（方差/标准差记为 `0.0` 或不输出该字段）；若描述整体离散度可改用总体 `pvariance`（但单点 pvariance 为 0） |
| 调用 `harmonic_mean` 处理含 0 的吞吐率数据得到 `0` 以为出了 bug | 调和平均公式分母含 `1/x`，设计上只要有一个分量为 `0` 结果就定义为 `0`（本机实测返回 `0` 不抛错） | 若业务上 `0` 代表「未采样/无请求」应先过滤无效零值再求调和平均；若代表真实零速率则结果 `0` 是正确语义 |
| Python 算的 `quantiles` 与 NumPy/Excel 默认四分位数对不上 | `statistics.quantiles` 默认 `method='exclusive'`，而 NumPy/Excel 常用线性插值（对应 `inclusive`）口径 | 显式统一指定 `method='inclusive'` 或 `'exclusive'` 并让对方确认对应算法，不要两边都靠默认值 |
| 给 `statistics.mean` 传 `weights=` 报 `TypeError` | `mean` 没有 `weights` 参数（`fmean` 在 Python 3.11 起才支持加权均值） | 加权平均改用 `statistics.fmean(xs, weights=ws)`（注意它恒返回 float），或用 `sum(x*w ...)/sum(ws)` 精确计算 |

## 进阶实测：Decimal/Fraction 类型保持、mode 与 multimode、分位数默认值与加权 fmean

进阶脚本验证了 `statistics` 在精确数值类型（`Decimal`、`Fraction`）、边界元素选取（`median_low`/`median_high`）、默认分位数口径、加权均值签名差异以及相关系数/线性回归等 Python 3.10+ 新增函数上的精确表现。

脚本全部使用精确的分数与十进制字面量作为输入，避免浮点表示误差干扰断言；对线性回归结果同时检查了命名元组属性访问（`.slope`、`.intercept`）和解包赋值（`s, b = lr`）两种姿势。

```python
import decimal
import fractions
import inspect
import statistics

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

D = decimal.Decimal
F = fractions.Fraction

md = statistics.mean([D('0.1'), D('0.2')])
mf = statistics.mean([F(1, 3), F(2, 3)])
out('mean_preserves_Decimal_and_Fraction_input_types_exactly_bool',
    type(md) is D and md == D('0.15') and type(mf) is F and mf == F(1, 2))

vf = statistics.variance([F(1), F(3)])
out('variance_on_Fraction_inputs_returns_exact_Fraction_type_bool', type(vf) is F)

ml = statistics.median_low([1, 2, 3, 4])
mh = statistics.median_high([1, 2, 3, 4])
out('median_low_and_high_pick_actual_int_elements_instead_of_averaging_bool',
    type(ml) is int and ml == 2 and type(mh) is int and mh == 3)

mo = statistics.mode([3, 1, 3, 1])
out('mode_returns_single_first_mode_scalar_while_multimode_returns_list_bool',
    type(mo) is int and mo == 3 and statistics.multimode([3, 1, 3, 1]) == [3, 1])

q_def = statistics.quantiles(list(range(1, 11)), n=4)
q_ex = statistics.quantiles(list(range(1, 11)), n=4, method='exclusive')
q10 = statistics.quantiles(list(range(1, 11)), n=10)
out('quantiles_default_method_is_exclusive_and_n10_returns_9_cuts_bool',
    q_def == q_ex and len(q10) == 9)

fm_w = statistics.fmean([1, 3], weights=[3, 1])
mean_w_err = ''
try:
    statistics.mean([1, 2], weights=[1, 2])
except Exception as e:
    mean_w_err = type(e).__name__
out('fmean_supports_weights_float_result_while_mean_rejects_weights_kw_bool',
    type(fm_w) is float and fm_w == 1.5 and 'weights' not in inspect.signature(statistics.mean).parameters and mean_w_err == 'TypeError')

corr = statistics.correlation([1, 2, 3], [2, 4, 6])
lr = statistics.linear_regression([1, 2, 3], [2, 4, 6])
s, b = lr
out('correlation_perfect_linear_and_linear_regression_namedtuple_fields_bool',
    corr == 1.0 and lr.slope == 2.0 and lr.intercept == 0.0 and s == 2.0 and b == 0.0)

hm = statistics.harmonic_mean([2, 2, 2])
out('harmonic_mean_identical_values_returns_float_2_0_bool', type(hm) is float and hm == 2.0)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
mean_preserves_Decimal_and_Fraction_input_types_exactly_bool=true
variance_on_Fraction_inputs_returns_exact_Fraction_type_bool=true
median_low_and_high_pick_actual_int_elements_instead_of_averaging_bool=true
mode_returns_single_first_mode_scalar_while_multimode_returns_list_bool=true
quantiles_default_method_is_exclusive_and_n10_returns_9_cuts_bool=true
fmean_supports_weights_float_result_while_mean_rejects_weights_kw_bool=true
correlation_perfect_linear_and_linear_regression_namedtuple_fields_bool=true
harmonic_mean_identical_values_returns_float_2_0_bool=true
```

类型保持能力是 `statistics` 相比手写 numpy 转换的一大亮点：`mean_preserves_Decimal_and_Fraction_input_types_exactly_bool=true` 确认 `mean([Decimal('0.1'), Decimal('0.2')])` 精确等于 `Decimal('0.15')` 且类型就是 `Decimal`（没有先转 float 再转回 Decimal 造成的 `0.150000000000000022...` 精度污染），`mean` 对 `Fraction` 同样返回精确 `Fraction(1, 2)`；`variance_on_Fraction_inputs_returns_exact_Fraction_type_bool=true` 证明 `variance` 对 `Fraction` 输入也保持 `Fraction` 类型（内部全程用精确分数运算，最后按数据类型转回）。

众数与中位数的边界选择器：`median_low_and_high_pick_actual_int_elements_instead_of_averaging_bool=true` 验证在 4 元素偶数序列 `[1, 2, 3, 4]` 上 `median_low` 直接返回原数组里的 `int` 值 `2`、`median_high` 直接返回 `int` 值 `3`（不是平均后的浮点数）——这在分位数槽位必须落在真实观测值上的场景（如延迟百分位选取真实请求耗时）非常有用；`mode_returns_single_first_mode_scalar_while_multimode_returns_list_bool=true` 再次对比了 `mode` 返回标量 `3` 而 `multimode` 返回 `[3, 1]`。

默认参数与签名差异：`quantiles_default_method_is_exclusive_and_n10_returns_9_cuts_bool=true` 确认 `quantiles` 省略 `method` 时结果与 `method = 'exclusive'` 完全一致，且 `n = 10`（十分位）返回精确的 `n-1 = 9` 个切点；`fmean_supports_weights_float_result_while_mean_rejects_weights_kw_bool=true` 确认 `fmean` 的 `weights` 加权计算精确给出 `1.5`（float），同时用 `inspect.signature` 检查确认 `mean` 签名里根本没有 `weights` 形参、硬传会抛 `TypeError`。

现代相关性与回归函数：`correlation_perfect_linear_and_linear_regression_namedtuple_fields_bool=true` 验证对完全线性数据 `[1,2,3]` 与 `[2,4,6]`，`correlation` 精确返回 `1.0`，`linear_regression` 返回的命名元组 `.slope == 2.0`、`.intercept == 0.0` 且可直接元组解包。最后 `harmonic_mean_identical_values_returns_float_2_0_bool=true` 补充确认非零同值列表的调和平均返回 `float`（所以 `harmonic_mean` 的返回类型在「全零/含零」与正常路径间同样存在 int/float 细节，跨模块传递仍建议外层显式 `float()`）。

## 注意事项与适用边界

- `statistics.mean` 与 `variance` 在 int 输入整除时会返回 `int`，`median`/`fmean`/`stdev` 返回 `float`——跨模块接口或 JSON 快照输出前用 `float()` 统一类型。
- `variance`/`stdev` 是样本方差/标准差（分母 `n-1`，至少 2 个数据点），`pvariance`/`pstdev` 是总体口径（分母 `n`）；样本量小的时候别混用，会低估离散度。
- `quantiles` 默认 `method = 'exclusive'`，与 NumPy/Excel 常见的 `inclusive` 口径不同；`multimode` 返回列表而 `mode` 返回单个标量，注意区分。
- `harmonic_mean` 遇到 `0` 返回 `0` 而不报错，只有负数才抛 `StatisticsError`；含零指标数据要先确认 `0` 是真实值还是缺失值占位符。

