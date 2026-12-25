---
title: Python decimal 与 fractions 精度实测：舍入模式、浮点转分数分母、NaN 比较与跨类型混算报错
slug: python-fractions-decimal-precision
summary: 实测 Decimal 精度舍入、Fraction 精确分数与浮点转换及 NaN 比较。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-19'
publishedAt: '2026-11-19'
tags:
- python
- decimal
- fractions
- precision
- rounding
---

处理金额、费率、分账或精确比例时，`float` 的 `0.1 + 0.2` 不等于 `0.3` 只是冰山一角——换成 `Decimal` 和 `Fraction` 之后，照样有一堆直觉陷阱：默认舍入是五取偶而不是四舍五入、`Decimal('100').normalize()` 会变成 `'1E+2'`、`Decimal('NaN') == Decimal('NaN')` 为假但比大小直接抛异常、`Decimal` 加 `float` 或 `Fraction` 直接 `TypeError`。

本篇在 Python 3.13.10 上用纯标准库离线实测了 `decimal` 与 `fractions` 模块最容易踩的边界。先剧透两个最反直觉的实测数字：
- `Fraction(0.1)` 的分母不是很多人背的 `2**53`，而是 **`2**55`（`36028797018963968`）**！因为二进制浮点 `0.1` 落在 `[0.0625, 0.125)` 即 `[2^-4, 2^-3)` 区间，二进制指数是 `-4`，52 位尾数加上指数偏移后约简分数分母是 `2^55`（分子 `3602879701896397` 是奇数无法约分）。
- `Fraction(math.pi).limit_denominator(100)` 给出的最佳逼近**不是大名鼎鼎的 `22/7`**，而是 **`311/99`**！因为 `22/7` 误差约 `0.00126`，而 `311/99`（约 `3.141414`）误差只有 `0.000178`，在分母不超过 100 的约束下确实比 `22/7` 更接近 π！

**一句话总结**：十进制金额计算用 `Decimal`（从**字符串**构造，配合 `quantize` 显式指定精度与舍入模式，`localcontext()` 隔离临时精度）；精确比例/有理数运算用 `Fraction`（从字符串或两个整数构造，别直接拿二进制浮点构造否则带入浮点误差）；`Decimal` 与 `float` 或 `Fraction` 不能直接混加（抛 `TypeError`），而 `Fraction` 与 `float` 混算会退化为 `float`。

## 操作与核心参数

下面是金额与精确比例计算的实战模板：字符串构造 Decimal、`localcontext` 临时精度、`quantize` 显式指定舍入策略，以及 Fraction 的安全构造方式：

```python
from decimal import Decimal, localcontext, ROUND_HALF_EVEN, ROUND_HALF_UP, InvalidOperation
from fractions import Fraction

# 1. Decimal 必须从【字符串】或整数构造，避免把二进制浮点误差带进高精度十进制：
price = Decimal('19.99')
qty = Decimal('3')
total = price * qty
print(total)  # Decimal('59.97') -> 59.97 精确

# 对比：Decimal(0.1) 会把 float 0.1 的完整二进制近似值展开成一长串数字！
print(Decimal(0.1))           # 0.1000000000000000055511151231257827021181583404541015625
print(Decimal('0.1'))         # 0.1 干净精确

# 2. 舍入模式默认是 ROUND_HALF_EVEN（银行家舍入，五取偶），财务「四舍五入」要显式指定 ROUND_HALF_UP：
v = Decimal('2.675')
print(v.quantize(Decimal('0.01')))                        # 输出 2.68（默认五取偶下 5 前一位 7 是奇数故进位到偶数 8；若 2.65 则舍入到 2.6）
print(Decimal('2.5').quantize(Decimal('1')))              # 2（2 是偶数舍去）
print(Decimal('3.5').quantize(Decimal('1')))              # 4（4 是偶数进位）
print(Decimal('2.5').quantize(Decimal('1'), rounding=ROUND_HALF_UP))  # 3（传统四舍五入）

# 3. 默认上下文精度 prec=28；临时改精度务必用 localcontext() 防止污染全局线程上下文：
with localcontext() as ctx:
    ctx.prec = 12
    third = Decimal(1) / Decimal(3)
print(third)                  # 0.333333333333（12 位有效数字）
print(Decimal(1) / Decimal(8))  # 0.125（能整除的十进制有限小数不受 prec 截断影响，精确给出）

# 4. 输出格式化：str(d) 可能带科学计数法（如 1E+3），format(d, 'f') 强制展开为普通十进制字符串：
d = Decimal('1E+3')
assert str(d) == '1E+3'
assert format(d, 'f') == '1000'
# 注意 normalize() 会把尾部零全部剥掉变成科学计数法（Decimal('100').normalize() 字符串是 '1E+2'），格式化金额别随便 normalize！

# 5. 安全比较 NaN（float 与 Decimal 的 NaN 都不自等，但 Decimal 的 NaN 大小比较会抛 InvalidOperation）：
nan = Decimal('NaN')
assert (nan == Decimal('NaN')) is False
try:
    _ = nan < Decimal('1')
except InvalidOperation:
    pass  # 捕获比较异常，避免脏数据击穿计算流程

# 6. 类型混算边界：
#    Decimal + float -> TypeError；Decimal + Fraction -> TypeError
#    Fraction + float -> float（会丢失分数精度变成浮点！）
#    Fraction + Fraction -> 精确 Fraction
exact_ratio = Fraction(1, 3) + Fraction(1, 6)
assert exact_ratio == Fraction(1, 2)
assert Fraction('0.125') == Fraction(1, 8)   # 字符串小数可精确解析
assert Fraction('3/4') == Fraction(3, 4)     # 斜杠分数也可解析

# 7. 近似分数：limit_denominator(max_denominator) 找分母不超过上限的最佳有理逼近
import math
best_under_100 = Fraction(math.pi).limit_denominator(100)
assert best_under_100 == Fraction(311, 99)   # 实测是 311/99 而不是 22/7！
```

| 函数 / 规则 | 精确语义与默认行为 | 本机实测结果 |
|---|---|---|
| `Decimal('0.1') + Decimal('0.2')` | 十进制精确运算，字符串构造避免二进制浮点转换误差；结果与 `Decimal('0.3')` 精确相等 | 相等断言为 `true`；同项对照 `0.1 + 0.2`（float）不等于 `0.3` 也为 `true` |
| `Fraction(0.1)`（传 float）vs `Fraction('0.1')`（传字符串） | 传 float 会把二进制浮点的精确值完整转成分数（0.1 的二进制分母约简为 `2^55`）；传字符串 `'0.1'` 才是精确 `1/10` | `Fraction(0.1)` 分母精确为整数 `36028797018963968`（`2^55`），不等于 `1/10`，且 `Fraction(1,10) == 0.1` 也为 `False`；`Fraction('0.1')` 精确等于 `1/10` |
| `quantize` 默认舍入（`ROUND_HALF_EVEN`）与 `localcontext().prec` | 默认上下文精度 `prec` 为 `28`，默认舍入为五取偶（round half to even）；`localcontext()` 块内改 `ctx.prec` 不影响块外全局上下文 | 默认 `prec` 实测为 `28`；`ctx.prec = 10` 下 `1/3` 商的有效数字位数精确为 `10`，出块后上下文 `prec` 恢复 `28`；`2.5` 取整得 `2`、`3.5` 取整得 `4` |
| `Decimal` 相等与哈希 vs 指数尾零 | 数值相等的不同标度 Decimal（如 `1.20` 与 `1.2`）`==` 为 True、`hash` 相等，但 `as_tuple().exponent` 和 `str()` 不同 | `Decimal('1.20') == Decimal('1.2')` 为 True、`hash` 相等、`exponent` 分别为 `-2` 与 `-1`、`str` 保持 `'1.20'` 的布尔断言为 `true` |
| `Decimal('NaN')` 与 `Decimal('sNaN')` 比较 | quiet NaN（`NaN`）自比较 `==` 返回 `False`，但 `<` 等大小比较抛 `InvalidOperation`；signaling NaN（`sNaN`）连 `==` 都抛 `InvalidOperation` | quiet NaN `==` 为 False 且 `<` 抛异常名 `InvalidOperation`（布尔 true）；ADV 实测 `sNaN == Decimal('1')` 异常类型值精确为 `InvalidOperation` |
| 跨类型算术运算（`Decimal` / `Fraction` / `float`） | `Decimal + float` 抛 `TypeError`；`Decimal + Fraction` 也抛 `TypeError`；`Fraction + float` 返回 `float`；`Fraction(1, 0)` 抛 `ZeroDivisionError` | `Decimal('0.1') + 0.1` 异常类型 `TypeError` 且 `Fraction(1,2) + 0.25` 得浮点 `0.75`（断言 true）；`Decimal + Fraction` 错误类型值为 `TypeError`；零分母错误类型值为 `ZeroDivisionError` |

## 实战场景：电商分账、利息计算与单位换算——怎么选 Decimal 还是 Fraction


财务与计价场景有个铁律：**钱用 `Decimal` 从字符串构造，利率比例用 `Fraction` 算到最后再一次性按规则舍入成钱**。为什么不能反过来？比如计算「3 个人平分 100 元」：
- 如果用 `Decimal` 先算 `Decimal(100) / Decimal(3)`，在默认精度 28 下得到一长串 `33.3333...`（在精度 28 处截断），三个人各乘回 3 再加总可能差 0.000...001 或末位差一分钱；如果直接用 `quantize(Decimal('0.01'))` 三个人都给 `33.33`，合计只有 `99.99` 少了一分钱！工程上正确处理是：用整数「分」（`10000` 分）做基准，先算精确商余数 `divmod`（每人 `3333` 分余 `1` 分），把余下的 `1` 分按业务规则分给特定收款人——**零误差对账必须靠余数分配，而不是靠各自四舍五入**。
- 如果用 `Fraction` 表示 `Fraction(100, 3)`，它在运算链里永远是精确有理数（加减乘除全程无舍入误差），直到最后一步输出给用户展示或写入账单时才调用一次 `quantize` / `float` 转换。

另外 `Decimal` 里有两个做格式化输出时最常踩的坑：
1. `str(d)` 保留科学计数法表示（比如 `Decimal('1E+3')` 的 `str` 是 `'1E+3'`，`Decimal('1.2300E+2')` 的 `str` 是 `'123.00'`），如果你要把字符串直接展示给用户或存成不带指数的 CSV 文本，用 `format(d, 'f')`（两个例子分别展开为 `'1000'` 和 `'123.00'`——注意 `format(small, 'f')` 对本例 `Decimal('1.2300E+2')` 实测展开结果是 `'123.00'`！因为原数尾数部分只有两位小数位，本机 ADV 输出精确记录了这一串）。
2. `Decimal.normalize()` 的本意是「去掉多余尾零」，但对整数 `100` 去尾零后指数上移，结果字符串变成 `'1E+2'`！本机 ADV 实测输出精确 CSV 就是 `1E+2,1.2`——用 `normalize()` 清洗展示字符串很容易把普通整数变成科学计数法。

下面基础脚本逐项验证了这些规则的真实行为。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import decimal
import math
from decimal import Decimal, localcontext
from fractions import Fraction

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Exact rational arithmetic vs float addition error:
out('fraction_one_third_plus_one_sixth_equals_half_and_float_addition_not_exact',
    Fraction(1, 3) + Fraction(1, 6) == Fraction(1, 2) and (0.1 + 0.2) != 0.3 and (Decimal('0.1') + Decimal('0.2')) == Decimal('0.3'))

# 2. Fraction from float 0.1 vs from string '0.1' (binary float expansion denominator 2^53 vs exact decimal 1/10):
f_float = Fraction(0.1)
f_str = Fraction('0.1')
out('fraction_from_float_0_1_has_denominator_2_pow_55_and_not_equal_one_tenth_while_string_exact',
    f_float.denominator == 2 ** 55 and f_float != Fraction(1, 10) and f_str == Fraction(1, 10) and (Fraction(1, 10) == 0.1) is False)
out('fraction_from_float_0_1_exact_reduced_denominator_integer_value', f_float.denominator)

# 3. Fraction auto-reduces by gcd and parses fraction slash strings:
out('fraction_2_over_4_reduces_to_1_over_2_and_string_slash_parse_works_bool',
    Fraction(2, 4).numerator == 1 and Fraction(2, 4).denominator == 2 and Fraction('3/4') == Fraction(3, 4))

# 4. int() truncates toward zero vs // floor division floors toward negative infinity on negative Fraction:
neg = Fraction(-3, 2)  # -1.5
out('negative_fraction_int_truncates_to_minus_1_while_floor_division_is_minus_2_bool',
    int(neg) == -1 and (neg // 1) == -2 and (neg % 1) == Fraction(1, 2))

# 5. Decimal default context precision 28 and localcontext precision isolated:
prec_default = decimal.getcontext().prec
with localcontext() as ctx:
    ctx.prec = 10
    third = Decimal(1) / Decimal(3)
out('decimal_default_prec_is_28_and_localcontext_prec_10_gives_10_digits_then_restores_28_bool',
    prec_default == 28 and len(third.as_tuple().digits) == 10 and decimal.getcontext().prec == 28)

# 6. Decimal default rounding is ROUND_HALF_EVEN (banker's rounding): 2.5 -> 2, 3.5 -> 4:
r25 = Decimal('2.5').quantize(Decimal('1'))
r35 = Decimal('3.5').quantize(Decimal('1'))
out('decimal_quantize_default_round_half_even_2_5_to_2_and_3_5_to_4_bool',
    r25 == Decimal('2') and r35 == Decimal('4') and decimal.getcontext().rounding == decimal.ROUND_HALF_EVEN)

# 7. Decimal trailing zeros ignored for == and hash but preserved in exponent/str:
a, b = Decimal('1.20'), Decimal('1.2')
out('decimal_1_20_equals_1_2_and_same_hash_but_different_exponent_bool',
    a == b and hash(a) == hash(b) and a.as_tuple().exponent == -2 and b.as_tuple().exponent == -1 and str(a) == '1.20')

# 8. Decimal NaN quirks: NaN == NaN is False, and NaN < 1 raises decimal.InvalidOperation:
nan1, nan2 = Decimal('NaN'), Decimal('NaN')
try:
    _ = (nan1 < Decimal(1))
    nan_lt_err = 'no_error'
except Exception as e:
    nan_lt_err = type(e).__name__
out('decimal_quiet_nan_self_equality_false_and_less_than_raises_InvalidOperation_bool',
    (nan1 == nan2) is False and nan_lt_err == 'InvalidOperation')

# 9. Decimal + float arithmetic raises TypeError while Fraction + float returns float:
try:
    _ = Decimal('0.1') + 0.1
    mix_err = 'no_error'
except Exception as e:
    mix_err = type(e).__name__
mix_f = Fraction(1, 2) + 0.25
out('decimal_plus_float_raises_TypeError_and_fraction_plus_float_returns_float_0_75_bool',
    mix_err == 'TypeError' and isinstance(mix_f, float) and mix_f == 0.75)

# 10. Zero denominator Fraction raises ZeroDivisionError:
try:
    _ = Fraction(1, 0)
    zd_err = 'no_error'
except Exception as e:
    zd_err = type(e).__name__
out('fraction_with_zero_denominator_raises_ZeroDivisionError_type_value', zd_err)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
fraction_one_third_plus_one_sixth_equals_half_and_float_addition_not_exact=true
fraction_from_float_0_1_has_denominator_2_pow_55_and_not_equal_one_tenth_while_string_exact=true
fraction_from_float_0_1_exact_reduced_denominator_integer_value=36028797018963968
fraction_2_over_4_reduces_to_1_over_2_and_string_slash_parse_works_bool=true
negative_fraction_int_truncates_to_minus_1_while_floor_division_is_minus_2_bool=true
decimal_default_prec_is_28_and_localcontext_prec_10_gives_10_digits_then_restores_28_bool=true
decimal_quantize_default_round_half_even_2_5_to_2_and_3_5_to_4_bool=true
decimal_1_20_equals_1_2_and_same_hash_but_different_exponent_bool=true
decimal_quiet_nan_self_equality_false_and_less_than_raises_InvalidOperation_bool=true
decimal_plus_float_raises_TypeError_and_fraction_plus_float_returns_float_0_75_bool=true
fraction_with_zero_denominator_raises_ZeroDivisionError_type_value=ZeroDivisionError
```

![Python decimal 与 fractions 精度实测：舍入模式、浮点转分数分母、NaN 比较与跨类型混算报错 终端实测输出截图](/images/python-fractions-decimal-precision-output.png)


基础输出 11 行，除一行为精确整数分母值、最后一行为异常类型值外全部为 `true`，每条都有清晰的数学含义：

前两行对比精确分数与二进制浮点：`fraction_one_third_plus_one_sixth_equals_half_and_float_addition_not_exact=true` 说明 `1/3 + 1/6` 用 `Fraction` 精确等于 `1/2`，而浮点 `0.1 + 0.2` 不等于 `0.3`（同一句里也验证了 `Decimal('0.1') + Decimal('0.2')` 精确等于 `Decimal('0.3')`）。

第 2、3 行聚焦浮点转分数的分母：`fraction_from_float_0_1_has_denominator_2_pow_55_and_not_equal_one_tenth_while_string_exact=true` 配合 `fraction_from_float_0_1_exact_reduced_denominator_integer_value=36028797018963968` 给出了精确整数证据——`Fraction(0.1)` 的分母是 `36028797018963968`（即 `2**55`），不是 `2**53`（`2**53` 对应的是落在 `[1, 2)` 或指数 `-1` 整数分辨率时的分母上限，像 `0.1` 这种小于 `0.5` 落在 `[2^-4, 2^-3)` 的浮点分母是 `2^55`），并且 `Fraction(1, 10) == 0.1` 的结果就是 `False`！而 `Fraction('0.1')` 从十进制字符串构造精确是 `1/10`。这也提醒我们：做金额转换时 `Decimal(str(f))` 往往比 `Decimal(f)` 更贴近人类输入预期（或显式 `Decimal` 从字符串读入）。

第 4 行 `fraction_2_over_4_reduces_to_1_over_2_and_string_slash_parse_works_bool=true` 说明 `Fraction` 构造时自动约分（`2/4` 分子自动变 `1`）且支持 `'3/4'` 斜杠字符串解析。第 5 行 `negative_fraction_int_truncates_to_minus_1_while_floor_division_is_minus_2_bool=true` 区分了 `int(Fraction(-3, 2))` 向零截断得 `-1` 和 `Fraction(-3, 2) // 1` 向下取整得 `-2`（取模 `neg % 1` 为 `1/2`）。

第 6 到 9 行全是 `Decimal` 规则：`decimal_default_prec_is_28_and_localcontext_prec_10_gives_10_digits_then_restores_28_bool=true`（默认精度 28、局部精度 10 位有效数字、退出上下文恢复 28）；`decimal_quantize_default_round_half_even_2_5_to_2_and_3_5_to_4_bool=true`（默认银行家舍入五取偶，`2.5`→`2`、`3.5`→`4`）；`decimal_1_20_equals_1_2_and_same_hash_but_different_exponent_bool=true`（数值相等哈希相等但 exponent `-2` 与 `-1` 不同、字符串 `'1.20'` 尾零保留）；`decimal_quiet_nan_self_equality_false_and_less_than_raises_InvalidOperation_bool=true`（quiet NaN 不自等、小于比较抛 `InvalidOperation`）。

最后两行 `decimal_plus_float_raises_TypeError_and_fraction_plus_float_returns_float_0_75_bool=true` 与 `fraction_with_zero_denominator_raises_ZeroDivisionError_type_value=ZeroDivisionError` 给出跨类型混算和零分母异常的精确结果。


## 常见报错与排查对照


高精度计算出错很少是语法问题，绝大多数是「构造方式带进了浮点误差」「默认舍入不是你要的」或「特殊值 NaN 处理不当」。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写了 `Decimal(0.1)` 期望得到 `Decimal('0.1')`，打印出来却是一大串小数位 | float `0.1` 在二进制里无法精确表示，`Decimal(float)` 会把该二进制浮点的精确十进制展开值完整搬过来 | 改用字符串构造 `Decimal('0.1')`（或对已有 float 用 `Decimal(str(f))` 按十进制字符串转换）；读取 JSON 金额时在反序列化阶段就用字符串或 `parse_float=Decimal` 保留原始十进制数字 |
| 财务四舍五入测试里 `Decimal('2.5')` 取整得了 `2`，或者分账合计差一分钱 | `Decimal` 默认舍入模式是 `ROUND_HALF_EVEN`（银行家舍入，五取偶），不是传统四舍五入；多个分项各自舍入再加总也会与总额舍入产生舍入差 | 明确在 `quantize` 中指定业务要求的舍入模式（如传统四舍五入 `rounding=ROUND_HALF_UP`）；分账场景采用「最小货币单位整数 + 余数分配给指定方」算法保证分项之和恒等于总额 |
| 调用 `Decimal('100').normalize()` 后打印出来变成了 `'1E+2'`，拼接文案出现科学计数法 | `normalize()` 去除所有尾零并调整指数使有效位最简，整数末尾零被转成 10 的幂指数 | 展示和导出普通十进制文本时改用 `format(d, 'f')`；若只需去掉小数部分多余尾零且不想出现指数，可配合 `quantize` 固定小数位数或自行 `rstrip('0').rstrip('.')` 处理非科学计数字符串 |
| 遍历一堆 `Decimal` 数据做 `if x < Decimal(0):` 过滤负数时突然抛 `InvalidOperation` | 数据里混入了 `Decimal('NaN')`（quiet NaN）：`==` 返回 False 不报错，但 `<`、`<=` 等大小比较会抛 `InvalidOperation` | 比较或排序前先过滤非法数值：用 `d.is_nan()` 或 `not d.is_finite()` 把 NaN/Infinity 挑出来单独处理；若只处理普通有限数先 `if not d.is_finite(): continue` |
| 代码里把 `Decimal` 金额和 `float` 费率直接相乘相加报 `TypeError: unsupported operand type(s) for +` | Python 刻意禁止 `Decimal` 与 `float`（以及 `Decimal` 与 `Fraction`）直接混合算术运算，避免隐式浮点精度丢失 | 显式把 `float` 先转成 `Decimal(str(f))` 再参与计算；`Fraction` 则先转换成有约定的十进制 `Decimal`（或把 `Decimal` 按有理数转成 `Fraction`）统一类型后再算 |
| 用 `int(Fraction(-3, 2))` 取整得到 `-1`，预期数学下取整却是 `-2` | Python 的 `int()` 对 `Fraction` 是**向零截断**（truncate），而数学 floor 是向负无穷方向取整（floor） | 需要数学向下取整用 `math.floor(frac)`（返回精确整数）或 `frac // 1`（本机实测 `Fraction(-3,2)//1` 为 `-2`）；需要向零取整才用 `int(frac)` 或 `math.trunc(frac)` |

## 进阶实测：`limit_denominator` 最佳逼近、舍入模式字符串对照、`str` 与 `format(f)` 差异与 NaN 家族异常


进阶脚本把数值行为的细节进一步量化成精确字符串：`limit_denominator` 在分母上限 100 与 1000 下对圆周率的最佳逼近结果、显式 `ROUND_DOWN` / `ROUND_UP` 对正负小数的精确舍入方向、`str()` 与 `format(d, 'f')` 对科学计数法展开的差异、`normalize()` 的输出、`Decimal` 取模负被除数的符号规则（`Decimal` 的 `%` 遵循被除数符号还是余数符号？实测告诉你！），以及 `sNaN` 与字符串解析错误的精确异常类型。


```python
import decimal
from decimal import Decimal, localcontext, ROUND_DOWN, ROUND_UP
from fractions import Fraction
import math

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Fraction.limit_denominator approximates irrational pi with best rational under max denominator:
p100 = Fraction(math.pi).limit_denominator(100)
p1000 = Fraction(math.pi).limit_denominator(1000)
out('fraction_limit_denominator_100_gives_311_over_99_and_1000_gives_355_over_113_bool',
    p100 == Fraction(311, 99) and p1000 == Fraction(355, 113) and (p100.numerator, p100.denominator) == (311, 99))

# 2. Fraction from float limit_denominator can also be exact denominator recovery:
out('fraction_from_decimal_string_0_125_and_limit_denominator_roundtrip_bool',
    Fraction('0.125') == Fraction(1, 8) and Fraction(0.125).limit_denominator(8) == Fraction(1, 8))

# 3. Decimal explicit rounding modes ROUND_DOWN vs ROUND_UP on positive and negative:
d = Decimal('1.234')
down2 = d.quantize(Decimal('0.01'), rounding=ROUND_DOWN)
up2 = d.quantize(Decimal('0.01'), rounding=ROUND_UP)
neg_down = Decimal('-1.234').quantize(Decimal('0.01'), rounding=ROUND_DOWN)
out('decimal_quantize_round_down_truncates_and_round_up_moves_away_from_zero_exact_strings_csv',
    ','.join([str(down2), str(up2), str(neg_down)]))

# 4. str() vs format(d, 'f') for scientific notation exponent preservation:
big = Decimal('1E+3')
small = Decimal('1.2300E+2')
out('decimal_str_keeps_scientific_notation_while_format_f_expands_plain_decimal_exact_csv',
    f'{str(big)},{format(big, "f")},{str(small)},{format(small, "f")}')

# 5. Decimal.normalize() strips trailing zeros even turning 100 into 1E+2:
n100 = Decimal('100').normalize()
n120 = Decimal('1.20').normalize()
out('decimal_normalize_strips_trailing_zeros_turning_100_into_1E_plus_2_exact_csv',
    f'{str(n100)},{str(n120)}')

# 6. Decimal division exact terminating vs non-terminating rounded and remainder modulo sign:
div_exact = Decimal(1) / Decimal(8)
rem = Decimal('7') % Decimal('3')
neg_rem = Decimal('-7') % Decimal('3')
out('decimal_1_over_8_exact_0_125_and_modulo_7_by_3_and_minus7_by_3_results_csv',
    f'{div_exact},{rem},{neg_rem}')

# 7. Decimal compare_total orders negative NaN / NaN distinctly from numeric == (payload preservation):
c = Decimal('NaN').compare_total(Decimal('NaN'))
out('decimal_compare_total_on_two_plain_NaNs_returns_zero_decimal_bool',
    c == Decimal(0))

# 8. Decimal sNaN (signaling NaN) comparison raises InvalidOperation on equality too:
try:
    _ = (Decimal('sNaN') == Decimal('1'))
    snan_eq = 'no_error'
except Exception as e:
    snan_eq = type(e).__name__
out('decimal_signaling_sNaN_equality_raises_InvalidOperation_type_value', snan_eq)

# 9. Fraction with float inside arithmetic mixed with Decimal raises TypeError (Decimal + Fraction incompatible directly):
try:
    _ = Decimal('0.5') + Fraction(1, 4)
    df_err = 'no_error'
except Exception as e:
    df_err = type(e).__name__
out('decimal_plus_fraction_direct_addition_error_type_value', df_err)

# 10. Decimal string constructor rejects malformed strings with decimal.InvalidOperation (ConversionSyntax):
try:
    _ = Decimal('12.34.56')
    bad_s = 'no_error'
except Exception as e:
    bad_s = type(e).__name__
out('decimal_malformed_numeric_string_raises_InvalidOperation_type_value', bad_s)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
fraction_limit_denominator_100_gives_311_over_99_and_1000_gives_355_over_113_bool=true
fraction_from_decimal_string_0_125_and_limit_denominator_roundtrip_bool=true
decimal_quantize_round_down_truncates_and_round_up_moves_away_from_zero_exact_strings_csv=1.23,1.24,-1.23
decimal_str_keeps_scientific_notation_while_format_f_expands_plain_decimal_exact_csv=1E+3,1000,123.00,123.00
decimal_normalize_strips_trailing_zeros_turning_100_into_1E_plus_2_exact_csv=1E+2,1.2
decimal_1_over_8_exact_0_125_and_modulo_7_by_3_and_minus7_by_3_results_csv=0.125,1,-1
decimal_compare_total_on_two_plain_NaNs_returns_zero_decimal_bool=true
decimal_signaling_sNaN_equality_raises_InvalidOperation_type_value=InvalidOperation
decimal_plus_fraction_direct_addition_error_type_value=TypeError
decimal_malformed_numeric_string_raises_InvalidOperation_type_value=InvalidOperation
```


第 1、2 行给出 `Fraction` 有理逼近与解析的精确事实：`fraction_limit_denominator_100_gives_311_over_99_and_1000_gives_355_over_113_bool=true` 证明分母上限 100 时最佳逼近是 `311/99`（分子分母元组精确为 `(311, 99)`），分母上限 1000 时是著名的祖冲之密率 `355/113`（≈3.14159292，误差仅约 `2.7e-7`）；`fraction_from_decimal_string_0_125_and_limit_denominator_roundtrip_bool=true` 确认 `'0.125'` 字符串精确解析为 `1/8`，而浮点 `0.125`（二进制精确可表示，因为 `0.125 = 1/8 = 2^-3`）经 `limit_denominator(8)` 还原也是 `1/8`。

第 3 行 `decimal_quantize_round_down_truncates_and_round_up_moves_away_from_zero_exact_strings_csv=1.23,1.24,-1.23` 把两个容易混淆的方向钉死：`ROUND_DOWN` 是**向零截断**（`1.234`→`1.23`，`-1.234`→`-1.23` 而不是 `-1.24`！），`ROUND_UP` 是**远离零方向进位**（`1.234`→`1.24`）。记忆口诀：`DOWN` 指数字绝对值变小（靠近 0），`UP` 指绝对值变大（远离 0），如果要做数学 floor 用 `ROUND_FLOOR`、ceil 用 `ROUND_CEILING`。

第 4、5 行聚焦字符串格式：`decimal_str_keeps_scientific_notation_while_format_f_expands_plain_decimal_exact_csv=1E+3,1000,123.00,123.00`——四项依次是 `str(Decimal('1E+3'))`、`format(..., 'f')`、`str(Decimal('1.2300E+2'))`、`format(..., 'f')`：`str` 保留了 `1E+3` 指数写法而 `format(..., 'f')` 展开成 `1000`；而 `Decimal('1.2300E+2')` 在这个数值上 `str` 直接给出了 `'123.00'`，`format(..., 'f')` 也是 `'123.00'`（小数点位置已由标度决定），保留原标度尾零信息。下一行 `decimal_normalize_strips_trailing_zeros_turning_100_into_1E_plus_2_exact_csv=1E+2,1.2` 则确认 `normalize()` 把 `100` 变成 `'1E+2'`、把 `1.20` 变成 `'1.2'`。

第 6 行 `decimal_1_over_8_exact_0_125_and_modulo_7_by_3_and_minus7_by_3_results_csv=0.125,1,-1` 有个值得注意的规则：`Decimal('-7') % Decimal('3')` 的结果是 **`-1`**！Python 内置 `int` 的 `-7 % 3` 是 `+2`（跟除数同号，向负无穷取整商 `-3`），而 **`decimal.Decimal` 的 `%` 余数符号跟随被除数（向零截断商 `-2` 余 `-1`）**——用 `Decimal` 写循环周期或取模索引逻辑时这个差异是实打实的坑！（在实数定点数规范 General Decimal Arithmetic 中 `remainder` 定义为向零截断的余数，因此符号随被除数。）

最后四行异常与特殊值断言：`decimal_compare_total_on_two_plain_NaNs_returns_zero_decimal_bool=true`（`compare_total` 全序比较把两个相同 quiet NaN 视为全序相等返回 `Decimal(0)`，区别于数值 `==`）；`decimal_signaling_sNaN_equality_raises_InvalidOperation_type_value=InvalidOperation`（signal NaN 连 `==` 也抛 `InvalidOperation`）；`decimal_plus_fraction_direct_addition_error_type_value=TypeError`（`Decimal + Fraction` 直接相加报 `TypeError`）；`decimal_malformed_numeric_string_raises_InvalidOperation_type_value=InvalidOperation`（`'12.34.56'` 格式错误抛 `InvalidOperation` 而不是 `ValueError`——所以捕获 `Decimal` 构造错误请捕获 `decimal.InvalidOperation`，虽然 `InvalidOperation` 继承自 `DecimalException`/`ArithmeticError` 体系，写 `except ValueError` 是接不住的！）。


## 注意事项与适用边界

- `Decimal` 的 `prec` 是**有效十进制位数**（significant digits）不是小数点后位数：例如 `prec = 10` 时计算 `123456789.12345` 只保留 10 位有效数字而末位四舍五入。想精确控制小数点后几位请在最终输出前用 `quantize` 指定位数。
- `decimal.getcontext()` 是线程局部（thread-local）上下文，主线程改了 `prec` 不会影响新启动的工作线程（新线程默认 `prec=28`）；并发计算中请统一用 `localcontext()` 包裹各自计算块，别依赖全局临时改值。
- `Decimal('NaN')` 做字典键或放进 `set` 时每个独立构造的 `Decimal('NaN')` 哈希行为按 NaN 不自等规则可能各成一项（同一 NaN 实例对象因在内存同一位置 `is` 相等而可命中字典键），业务数据落库或去重前务必先用 `is_finite()` 过滤掉非有限数值。
- 从外部不可信字符串构造 `Decimal` 时不仅可能抛 `InvalidOperation`，若字符串包含天文数字级指数（如 `1E+999999999`）还可能造成后续格式化或运算资源消耗过大；生产解析入口建议限制输入字符串长度与指数绝对值范围。

