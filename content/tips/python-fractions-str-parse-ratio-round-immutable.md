---
title: Fraction 字符串解析与 round 类型分裂及不可变性
slug: python-fractions-str-parse-ratio-round-immutable
summary: 字符串只认整数比与小数科学计数法，round 传 ndigits 才保留分数类型。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-06'
publishedAt: '2026-08-06'
tags:
- python
- fractions
- stdlib
---

本篇承接有理数构造的基础用法，聚焦字符串字面量解析文法、`as_integer_ratio` 有理数协议、`round` 的返回类型规则与不可变性四条底层契约。

很多人第一次把外部文本交给 `Fraction` 时会凭直觉猜测文法：以为计算器里的带分数写法 `3 1/2` 可以直接传入，以为字符串分母也能像整数参数那样写负号，以为科学计数法或十六进制前缀会被统一处理。在 Python 3.13.10 实测中，`Fraction('3 1/2')` 连同负号、正号、小数带分数在内 6 种混排形态全部抛 `ValueError`，分母带正负号的 `'3/-4'`、`'-3/-4'`、`'3/+4'` 也全部拒绝；但首尾空白 `'  3/4  '`、前导正号 `'+3/4'` 和数字间单下划线 `'1/2_0'` 又能正常解析。字符串小数与科学计数法走的是精确有理数路径，`'1.25'` 精确得到分子分母 `(5, 4)`，`'1e-3'` 精确得到 `(1, 1000)`，完全绕开二进制浮点误差，这正是它适合解析配置与财务输入的根本原因。

第二个容易踩空的地方是返回值类型随调用签名分裂。`round(Fraction(5, 2))` 不传第二个参数时返回内置 `int`，数值为 `2` 而不是直觉四舍五入的 `3`，因为 Python 采用银行家半偶舍入；一旦显式传入 `ndigits`，哪怕只传 `round(x, 0)`，返回值类型立刻变成 `Fraction`，`round(Fraction(7, 3), 1)` 得到分子 `23` 分母 `10` 的精确分数而不是浮点 `2.3`。整除与真除同样分裂：`Fraction(7, 2) // 2` 返回 `int` 值 `1`，`Fraction(7, 2) / 2` 返回 `Fraction` 值 `7/4`，负数整除 `Fraction(-7, 2) // 2` 向负无穷取到 `-2` 而非向零截断成 `-1`。把「不传参」与「传 0」当成同义写法，是类型检查代码里最隐蔽的失误来源。

第三个底层契约是对象不可变与跨类型数值塔一致性。`Fraction` 实例的 `numerator` 与 `denominator` 都是只读属性，试图赋值会抛 `AttributeError`，`f + g` 这类算术永远返回新实例而不改原对象，因此哈希值终身稳定，可以放心放进字典键或集合。但「可哈希」不等于「字典里绝不撞键」：数值塔规定只要 `==` 相等哈希就相同，`Fraction(1, 2)` 与 `0.5` 哈希一致，`Fraction(2, 2)` 与布尔 `True`、整数 `1`、浮点 `1.0` 哈希全部相同，所以 `{1, 1.0, True, Fraction(1, 1)}` 去重后的长度实测是 `1`。另外精确相等看的是数值本身而非十进制字面长相：`Fraction(1, 2) == 0.5` 成立，而 `Fraction(1, 10) == 0.1` 为 False。本文所有断言均在本机 Python 3.13.10 沙盒脚本中逐项验证通过。

## 操作与核心参数

下面这段 45 行核心代码直接在内存中演示五条主线，不需要联网也不落盘。前半段对照字符串接受与拒绝矩阵，展示下划线、小数、科学计数法的精确分子分母，以及统一异常消息公式；中间段对比 `as_integer_ratio()` 的三类返回与往返重建、`round` 在省略参数和传 `0` 时的类型差异、半偶舍入列表与负十位舍入；后半段验证向下取整方向、非原地加法、浮点精确相等与集合键合并计数。运行后每行都是固定 ASCII 标签加数字或布尔值，便于直接核对。

```python
import math
import sys
from fractions import Fraction

sys.stdout.reconfigure(newline='\n')


def nd(s):
    f = Fraction(s)
    return (f.numerator, f.denominator)


print('str_exact', nd('1.25'), nd('1e-3'), nd('1_000/2_000'), nd('1/2_0'))
rejected = ['3 1/2', '3/-4', '1__0/2', '0x10', '1.5/2', 'nan']
hits = []
for s in rejected:
    try:
        Fraction(s)
        hits.append(False)
    except ValueError as e:
        hits.append(e.args[0] == f'Invalid literal for Fraction: {s!r}')
print('reject_uniform_msg', all(hits), len(rejected))
print('mixed_alt_add', Fraction(3) + Fraction(1, 2) == Fraction(7, 2))
fn = Fraction(3, -4)
print('int_neg_denom_norm', (fn.numerator, fn.denominator))
try:
    Fraction(1, 0)
except ZeroDivisionError as e:
    print('int_zero_denom', type(e).__name__, e.args[0] == 'Fraction(1, 0)')
f_neg = Fraction(-2, 4)
air = f_neg.as_integer_ratio()
print('air_frac', air, type(air).__name__, Fraction(*air) == f_neg)
air01 = (0.1).as_integer_ratio()
print('air_float_01', air01, Fraction(*air01).as_integer_ratio() == air01)
v = Fraction(7, 3)
r_none, r_zero, r_two = round(v), round(v, 0), round(v, 2)
print('round_types', type(r_none).__name__, type(r_zero).__name__, type(r_two).__name__)
print('round_r2_parts', (r_two.numerator, r_two.denominator), round(Fraction(125, 1), -1).numerator)
print('half_even', [round(Fraction(a, 2)) for a in (5, 7, -5, -7)])
print('div_floor_ceil', Fraction(7, 2) // 2, Fraction(-7, 2) // 2, math.floor(Fraction(-7, 2)), math.ceil(Fraction(-7, 2)))
f0 = Fraction(1, 3)
f1 = f0 + Fraction(1, 6)
print('immutable_math', f0 == Fraction(1, 3), f1 == Fraction(1, 2), f0 is not f1)
print('float_eq_hash', Fraction(1, 2) == 0.5, Fraction(1, 10) == 0.1, hash(Fraction(1, 2)) == hash(0.5))
print('set_merge_len', len({1, 1.0, True, Fraction(1, 1)}))
```

| 边界规则与注意事项 | 返回类型与实测结果 | 边界规则与注意事项 |
|---|---|---|
| `Fraction(s)` 整数比分数字符串 | `"3/4"`、带首尾空白或前导正号均约分为对应分子分母 | 斜杠两侧只收整数文法，负号只能写在整体或分子最前面 |
| `Fraction(s)` 小数与科学计数法串 | `"1.25"` 得 `(5, 4)`，`"1e-3"` 得 `(1, 1000)`，`".5"` 得 `(1, 2)` | 不经过 float 中转，`"1E+2"` 得 `(100, 1)`，末尾单小数点也合法 |
| `Fraction(s)` 下划线分隔符 | `"1_000/2_000"` 约分为 `(1, 2)`，`"1/2_0"` 得 `(1, 20)` | 下划线只能夹在数字之间，`"1__0/2"`、`"_10/20"`、`"10_/20"` 全拒 |
| `Fraction(s)` 被拒字面量统一报错 | 统一抛 `ValueError` 且消息为 `Invalid literal for Fraction: ` 加原串 repr | 带分数、分母带符号、十六进制、多斜杠与空串共 21 个样例全命中同一模板 |
| `Fraction(n, d)` 两整数构造 | `Fraction(3, -4)` 规范化分子为 `-3` 分母为 `4` | 分母为零抛 `ZeroDivisionError` 且消息为 `Fraction(1, 0)`，与字符串文法错误不同类 |
| `x.as_integer_ratio()` 零参方法 | 返回二元 `tuple`，`Fraction` 分母恒正，`int` 分母为 `1` | `(0.5)` 返回 `(1, 2)`，`0.1` 返回精确二进制分子分母，多传一个位置参数抛 `TypeError` |
| `round(frac)` 不传 `ndigits` | 返回 `int`，按半偶舍入，`5/2` 得 `2`、`7/2` 得 `4` | 负半中点同样取偶，`-5/2` 得 `-2`、`-7/2` 得 `-4`，`1/3` 得 `0` |
| `round(frac, ndigits)` 显式传参 | 返回 `Fraction`，保留精确有理数类型与值 | 传 `0` 返回分子 `2` 分母 `1` 的 `Fraction`，负 `ndigits` 对十位取偶，如 `125` 舍到 `120` |

## 配料权重精确比例与预算舍入汇总场景

设想你在维护一个配方配比与预算分摊工具，上游 Excel 导出或表单提交的比例值可能是 `"3/4"`、`"1.25"`、`"0.1"` 或带千分位下划线的文本，有时用户还会误填计算器风格的带分数 `"3 1/2"`。下游汇总环节要求：中间运算全部保持精确有理数，最终按比例取整的份数用整数返回，而按指定小数位或十位预算档位归档时仍保留 `Fraction` 供后续累加。如果直接用 `float` 承接再算，比例之间的加减会积累二进制尾差，最终导致同一批配料分几次汇总后总和差出一个最小单位。用 `Fraction` 作为唯一中间表示，就能让每一次加法、乘除和比较都在精确分数域内闭合。

具体落地时建议把解析入口写成窄接口：先用白名单正则或直接调用 `Fraction(text)` 包一层受控函数，在调用处捕获 `(ValueError, ZeroDivisionError)` 两类异常并附上原始字段名。遇到用户确实输入了整数空格加真分数的习惯写法，不要试图靠 `eval` 或手工替换空格去拼字符串，直接按「整数部分加分数部分」拆成 `Fraction(3) + Fraction(1, 2)` 这种明确的构造式得到 `Fraction(7, 2)`，或者用带符号整数参数 `Fraction(3, -4)` 让构造器自动把负号归一到分子。需要兼容小数写法时直接传字符串给 `Fraction`，不要为了省事先转 `float` 再传入——一旦先经过 `float("0.1")`，二进制近似值就已经固化进分子里了。

汇总与展示阶段要把「取整份数」和「保留精度的档位舍入」分成两个显式步骤，并在类型注解与测试里写死返回值类型。计算最终包数用 `round(total)` 明确拿到 `int`，此时要清楚半偶规则下 `5/2` 会落到 `2`；如果业务规则要求四舍五入远离零，应自己按符号加半再向下取整，而不是误以为内置 `round` 会替你做四舍五入。计算按角或按十元归档的金额时写 `round(amount, 2)` 或 `round(amount, -1)` 拿到 `Fraction`，其中 `round(Fraction(125, 1), -1)` 会落到 `120`，这两个环节都不能把结果再偷偷转回浮点数。最后用 `as_integer_ratio()` 与外部协议对接时，直接星号解包给 `Fraction(n, d)` 往返无损，但缓存键若要求区分布尔与数值 `1`，务必在键外加一层类型标签。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
from fractions import Fraction

sys.stdout.reconfigure(newline='\n')


def nd(s):
    f = Fraction(s)
    return (f.numerator, f.denominator)


def bad_literal(s):
    try:
        Fraction(s)
    except ValueError as e:
        return bool(e.args) and e.args[0] == f'Invalid literal for Fraction: {s!r}'
    except Exception:
        return False
    return False


def check_str_basic_forms_ok():
    cases = [('3/4', (3, 4)), ('  3/4  ', (3, 4)), ('+3/4', (3, 4)), ('-3/4', (-3, 4))]
    return all(nd(s) == expected for s, expected in cases)


def check_str_decimal_sci_exact():
    cases = [
        ('1.25', (5, 4)), ('-1.25', (-5, 4)), ('1e-3', (1, 1000)),
        ('1E+2', (100, 1)), ('.5', (1, 2)), ('1.', (1, 1)),
    ]
    return all(nd(s) == expected for s, expected in cases)


def check_underscore_rules_exact():
    good = [('1_000/2_000', (1, 2)), ('1_0/2_0', (1, 2)), ('1/2_0', (1, 20))]
    bad = ['1__0/2', '_10/20', '10_/20']
    return all(nd(s) == expected for s, expected in good) and all(bad_literal(s) for s in bad)


def check_mixed_number_all_rejected():
    bad = ['3 1/2', '-3 1/2', '+3 1/2', '3 -1/2', '3 0/2', '3 1/0']
    repl = Fraction(3) + Fraction(1, 2) == Fraction(7, 2) and nd('7/2') == (7, 2)
    return all(bad_literal(s) for s in bad) and repl


def check_denom_sign_str_vs_int():
    bad_ok = all(bad_literal(s) for s in ['3/-4', '-3/-4', '3/+4'])
    f = Fraction(3, -4)
    return bad_ok and f.numerator == -3 and f.denominator == 4 and f == Fraction(-3, 4)


def check_bad_literals_uniform_error():
    bad = ['0x10', '0x10/0x20', '1.5/2', '', '1/2/3', 'abc', 'nan', 'inf', 'Infinity']
    return len(bad) == 9 and all(bad_literal(s) for s in bad)


def check_zero_denom_exception_split():
    try:
        Fraction(1, 0)
        int_zero_ok = False
    except ZeroDivisionError as e:
        int_zero_ok = bool(e.args) and e.args[0] == 'Fraction(1, 0)'
    except Exception:
        int_zero_ok = False
    mixed_zero_ok = bad_literal('3 1/0')
    slash_zero_type = False
    try:
        Fraction('1/0')
    except ZeroDivisionError as e:
        slash_zero_type = bool(e.args) and e.args[0] == 'Fraction(1, 0)'
    except Exception:
        slash_zero_type = False
    both_caught = False
    try:
        Fraction('3 1/0')
    except (ValueError, ZeroDivisionError) as e:
        both_caught = isinstance(e, ValueError)
    return int_zero_ok and mixed_zero_ok and slash_zero_type and both_caught


def check_air_basic_tuple_positive():
    f = Fraction(-2, 4)
    af = f.as_integer_ratio()
    ai = (5).as_integer_ratio()
    ah = (0.5).as_integer_ratio()
    return (
        isinstance(af, tuple) and af == (-1, 2) and af[1] > 0
        and isinstance(ai, tuple) and ai == (5, 1)
        and isinstance(ah, tuple) and ah == (1, 2)
    )


def check_round_ndigits_type_split():
    r_def = round(Fraction(5, 2))
    r_zero = round(Fraction(7, 3), 0)
    r_one = round(Fraction(7, 3), 1)
    return (
        type(r_def) is int and r_def == 2
        and type(r_zero) is Fraction and r_zero == Fraction(2, 1)
        and type(r_one) is Fraction and r_one == Fraction(23, 10)
        and not isinstance(r_zero, int)
    )


def check_immutable_attr_readonly():
    f = Fraction(1, 2)
    errs = []
    for attr, val in (('numerator', 5), ('denominator', 7)):
        try:
            setattr(f, attr, val)
            errs.append('NO_ERR')
        except Exception as e:
            errs.append(type(e).__name__)
    return errs == ['AttributeError', 'AttributeError'] and f.numerator == 1 and f.denominator == 2


results = [
    ('str_basic_forms_ok', check_str_basic_forms_ok()),
    ('str_decimal_sci_exact', check_str_decimal_sci_exact()),
    ('underscore_rules_exact', check_underscore_rules_exact()),
    ('mixed_number_all_rejected', check_mixed_number_all_rejected()),
    ('denom_sign_str_vs_int', check_denom_sign_str_vs_int()),
    ('bad_literals_uniform_error', check_bad_literals_uniform_error()),
    ('zero_denom_exception_split', check_zero_denom_exception_split()),
    ('air_basic_tuple_positive', check_air_basic_tuple_positive()),
    ('round_ndigits_type_split', check_round_ndigits_type_split()),
    ('immutable_attr_readonly', check_immutable_attr_readonly()),
]
failed = [k for k, ok in results if ok is not True]
if failed:
    raise AssertionError('failed checks: ' + ','.join(failed))
sys.stdout.write('\n'.join(f'{k}=true' for k, _ in results) + '\n')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
str_basic_forms_ok=true
str_decimal_sci_exact=true
underscore_rules_exact=true
mixed_number_all_rejected=true
denom_sign_str_vs_int=true
bad_literals_uniform_error=true
zero_denom_exception_split=true
air_basic_tuple_positive=true
round_ndigits_type_split=true
immutable_attr_readonly=true
```

![Fraction 字符串解析与 round 类型分裂及不可变性 终端实测输出截图](/images/python-fractions-str-parse-ratio-round-immutable-output.png)

基础脚本前三个标记覆盖字符串解析最容易混淆的接受面。`str_basic_forms_ok=true` 确认 `'3/4'`、首尾各带两个空格的 `'  3/4  '`、前导正号 `'+3/4'` 和负号 `'-3/4'` 分别约分为 `(3, 4)`、`(3, 4)`、`(3, 4)`、`(-3, 4)`，说明外层空白会在文法匹配前剥掉，而整体前置符号只作用于分子。`str_decimal_sci_exact=true` 验证 `'1.25'`、`'-1.25'`、`'1e-3'`、`'1E+2'`、`'.5'`、`'1.'` 六组分别得到 `(5, 4)`、`(-5, 4)`、`(1, 1000)`、`(100, 1)`、`(1, 2)`、`(1, 1)`——斜杠文法和小数指数文法互斥但各自精确，指数部分大小写 `e`/`E` 与显式 `+` 号都能识别，连整数部分或小数部分缺省的单点形式也符合文法。`underscore_rules_exact=true` 进一步证明下划线只是数字分组视觉符号：`'1_000/2_000'` 去掉下划线后按 `1000/2000` 约分为 `(1, 2)`，`'1/2_0'` 的分母 `2_0` 是十进制 `20` 所以得到 `(1, 20)`，而连续双下划线、开头或末尾孤立下划线三种非法位置全部被拒。

中间四个标记把「为什么报错」拆成了文法层与数值层两类。`mixed_number_all_rejected=true` 覆盖 `'3 1/2'`、`'-3 1/2'`、`'+3 1/2'`、`'3 -1/2'`、`'3 0/2'`、`'3 1/0'` 六种带分数混排，全部抛 `ValueError`，同时验证正确替代式 `Fraction(3) + Fraction(1, 2)` 精确等于 `Fraction(7, 2)`。`denom_sign_str_vs_int=true` 对照出符号位置的硬规则：字符串 `'3/-4'`、`'-3/-4'`、`'3/+4'` 因为分母文法不收符号全部抛 `ValueError`，而整数构造 `Fraction(3, -4)` 自动规范化出分子 `-3`、分母 `4` 并与 `Fraction(-3, 4)` 相等。`bad_literals_uniform_error=true` 把 `'0x10'`、`'0x10/0x20'`、`'1.5/2'`、空串、`'1/2/3'`、`'abc'`、`'nan'`、`'inf'`、`'Infinity'` 九个失败样例逐一套用消息公式 `e.args[0] == f'Invalid literal for Fraction: {s!r}'` 全部成立，连同前面三组共 21 个字符串拒绝样例零例外，说明 `str(e)` 不稳定的格式担忧可以放下，断言时直接用该表达式拼预期即可。

`zero_denom_exception_split=true` 是排错时最值钱的实测结论之一：整数两参 `Fraction(1, 0)` 抛 `ZeroDivisionError` 且第一参数精确为 `'Fraction(1, 0)'`（并不是普通除法的 `'division by zero'` 文案），而混合带分数串 `'3 1/0'` 在文法阶段就不匹配，抛的是带 `Invalid literal` 前缀的 `ValueError`。本机加测还发现斜杠整数串 `Fraction('1/0')` 能通过斜杠文法、随后在内部进入整数除零分支抛 `ZeroDivisionError`，所以写 `except` 时若只接 `ValueError` 会漏掉真零分母路径，统一接 `(ValueError, ZeroDivisionError)` 最稳妥。脚本随后验证了多类异常一起捕获并按具体子类区分处理的分支行为。

基础脚本最后三个标记打底数值协议与只读契约。`air_basic_tuple_positive=true` 确认 `Fraction(-2, 4)` 的 `as_integer_ratio()` 返回已约分且分母为正的元组 `(-1, 2)`，类型确为 `tuple`，同协议下 `(5).as_integer_ratio()` 为 `(5, 1)`、`(0.5).as_integer_ratio()` 为 `(1, 2)`。`round_ndigits_type_split=true` 同时断言四个细节：省略参数 `round(Fraction(5, 2))` 的类型严格是 `int` 值 `2`；显式 `round(Fraction(7, 3), 0)` 类型严格是 `Fraction` 值等于 `Fraction(2, 1)`，且 `isinstance(r, int)` 为 False，因为 `Fraction` 实现的是有理数抽象接口而非继承 `int`；`round(Fraction(7, 3), 1)` 是精确的 `Fraction(23, 10)`。`immutable_attr_readonly=true` 验证对 `numerator`、`denominator` 分别赋值 5 和 7 时捕获到的异常类型名都是 `'AttributeError'`，且尝试赋值后原分数分子仍为 `1`、分母仍为 `2`，从属性层封死了原地篡改的可能。

## 常见报错与排查对照

下面这张排查表汇总了在字符串构造、舍入、整除、相等比较与字典集合使用中最高频的八类误用现象，左列是触发时的报错类型或反直觉结果，中间列说明底层原因，右列给出可直接替换的稳妥写法。排查顺序建议先看「输入来自字符串还是数值变量」，再看「是否省略了 ndigits」，最后核对跨类型键比较是否触发了数值塔等价合并。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `ValueError` 消息 `Invalid literal for Fraction` | 传入 `'3 1/2'` 等混合带分数或分母带符号字符串 | 改成显式加法 `Fraction(3) + Fraction(1, 2)` 或前置负号字符串 `"-3/4"` |
| `ZeroDivisionError` 消息 `Fraction(1, 0)` | 调用 `Fraction(1, 0)` 或解析纯整数零分母串 `'1/0'` | 捕获时同时接 `ValueError` 和 `ZeroDivisionError`，不要只接其中一类 |
| `round(x, 0)` 返回值不能当 `int` 用 | 显式传了 `ndigits` 后返回类型变成 `Fraction` 而非 `int` | 要内置整数就调用 `int(round(x, 0))` 或直接省略第二参数并确认舍入规则 |
| 半中点舍入结果比预期少 `1` | 内置 `round` 执行半偶舍入，`5/2` 归到偶数 `2` 而非 `3` | 业务若要求传统四舍五入，显式按正负号加半后用向下取整计算 |
| 负数整除结果偏向负无穷而非零 | `-3.5` 向下取整是 `-2`，`//` 与向零截断的 `int` 不同 | 确认业务需要 floor 还是截断，需要截断时明确写 `int(a / b)` 并注意类型 |
| `Fraction(1, 10) == 0.1` 判等为 False | 浮点 `0.1` 是精确二进制近似值而非精确十进制十分之一 | 从十进制文本直接构造 `Fraction("0.1")` 或用 `Fraction(str(x))` 对齐十进制意图 |
| 字典或集合中 `True` 覆盖了数值键 | `True`、`1`、`1.0`、`Fraction(1, 1)` 相等且哈希相同 | 键值需要区分类型时改用带类型标签的二元组作键，例如带上类型名字符串 |
| `AttributeError` 在修改分子分母时抛出 | `Fraction` 设计为不可变对象，公开数值属性只读 | 用新分数变量承接运算结果，不要试图 `setattr` 原地修改已有实例 |

## 精确整数比往返、负十位舍入与数值塔哈希契约

进阶脚本在基础契约之上继续验证三组深层组合：第一组把 `as_integer_ratio()` 放到 `Fraction`、`int` 和 `float` 上统一往返，检验零参数签名与精确二进制还原；第二组把半偶舍入、`ndigits` 正负档位与 `//`、`/`、`math.floor`、`math.ceil` 的方向规则放进同一组断言，消除「数学近似等于类型相同」的混淆；第三组验证非原地算术的对象身份、浮点精确相等、跨类型哈希契约，以及集合和字典在数值相等键上的真实合并行为，并给出带类型标签的安全键方案。

```python
import math
import sys
from fractions import Fraction

sys.stdout.reconfigure(newline='\n')


def to_exact_fraction(x):
    n, d = x.as_integer_ratio()
    return Fraction(n, d)


def check_air_float_exact_roundtrip():
    air = (0.1).as_integer_ratio()
    f_neg = Fraction(-2, 4)
    air_f = f_neg.as_integer_ratio()
    return (
        air == (3602879701896397, 36028797018963968)
        and isinstance(air, tuple)
        and Fraction(air[0], air[1]).as_integer_ratio() == air
        and Fraction(*air_f) == f_neg
        and to_exact_fraction(0.5) == Fraction(1, 2)
    )


def check_air_extra_arg_typeerror():
    try:
        Fraction(1, 2).as_integer_ratio(2)
    except TypeError:
        return True
    except Exception:
        return False
    return False


def check_bankers_round_int_matrix():
    cases = [
        (Fraction(5, 2), 2), (Fraction(7, 2), 4), (Fraction(-5, 2), -2),
        (Fraction(-7, 2), -4), (Fraction(1, 3), 0), (Fraction(2, 3), 1),
        (Fraction(5, 4), 1),
    ]
    return all(type(round(f)) is int and round(f) == expected for f, expected in cases)


def check_round_fraction_precision_kept():
    r1 = round(Fraction(7, 3), 1)
    r2 = round(Fraction(7, 3), 2)
    rn = round(Fraction(7, 3), -1)
    r125 = round(Fraction(125, 1), -1)
    return (
        type(r1) is Fraction and r1 == Fraction(23, 10)
        and type(r2) is Fraction and r2 == Fraction(233, 100)
        and type(rn) is Fraction and rn == Fraction(0, 1)
        and type(r125) is Fraction and r125 == Fraction(120, 1)
        and r2.numerator == 233 and r2.denominator == 100
    )


def check_floor_true_division_types():
    qf = Fraction(7, 2) // 2
    qt = Fraction(7, 2) / 2
    qneg = Fraction(-7, 2) // 2
    return (
        type(qf) is int and qf == 1
        and type(qt) is Fraction and qt == Fraction(7, 4) and qt.numerator == 7 and qt.denominator == 4
        and type(qneg) is int and qneg == -2
        and math.floor(Fraction(-7, 2)) == -4
        and math.ceil(Fraction(-7, 2)) == -3
        and int(Fraction(-7, 2)) == -3
    )


def check_nonmutating_arithmetic_identity():
    f_orig = Fraction(1, 3)
    f_new = f_orig + Fraction(1, 6)
    return (
        f_orig.numerator == 1 and f_orig.denominator == 3
        and f_new == Fraction(1, 2)
        and f_orig is not f_new
        and type(f_new) is Fraction
    )


def check_float_exact_equality_rules():
    return (
        (Fraction(1, 2) == 0.5) is True
        and (Fraction(1, 10) == 0.1) is False
        and (Fraction(2, 5) == 0.4) is False
        and Fraction(str(0.1)) == Fraction(1, 10)
        and Fraction(3, 2) == 1.5
        and (Fraction(1, 3) != 0.3333333333333333) is True
        and to_exact_fraction(0.5) == Fraction(1, 2)
    )


def check_numeric_tower_hash_contract():
    return (
        hash(Fraction(1, 2)) == hash(0.5)
        and hash(Fraction(1, 2)) == hash(Fraction(2, 4))
        and hash(Fraction(2, 2)) == hash(True)
        and hash(Fraction(2, 2)) == hash(1)
        and hash(Fraction(2, 2)) == hash(1.0)
    )


def check_numeric_set_key_collision():
    s = {1, 1.0, True, Fraction(1, 1)}
    d = {1: 'int', 1.0: 'float', True: 'bool', Fraction(1, 1): 'frac'}
    k0 = list(d.keys())[0]
    tagged = {('int', 1), ('float', 1.0), ('bool', True), ('frac', Fraction(1, 1))}
    return len(s) == 1 and len(d) == 1 and type(k0) is int and len(tagged) == 4


def check_generic_ratio_protocol_helper():
    vals = [Fraction(6, 8), 5, 0.5, 0.1]
    rebuilt = [to_exact_fraction(v) for v in vals]
    expected = [Fraction(3, 4), Fraction(5, 1), Fraction(1, 2), Fraction(3602879701896397, 36028797018963968)]
    cmp_ok = (Fraction(1, 2) < 1) and (Fraction(3, 2) == 1.5) and (Fraction(-1, 3) < Fraction(-1, 4))
    return rebuilt == expected and cmp_ok


results = [
    ('air_float_exact_roundtrip', check_air_float_exact_roundtrip()),
    ('air_extra_arg_typeerror', check_air_extra_arg_typeerror()),
    ('bankers_round_int_matrix', check_bankers_round_int_matrix()),
    ('round_fraction_precision_kept', check_round_fraction_precision_kept()),
    ('floor_true_division_types', check_floor_true_division_types()),
    ('nonmutating_arithmetic_identity', check_nonmutating_arithmetic_identity()),
    ('float_exact_equality_rules', check_float_exact_equality_rules()),
    ('numeric_tower_hash_contract', check_numeric_tower_hash_contract()),
    ('numeric_set_key_collision', check_numeric_set_key_collision()),
    ('generic_ratio_protocol_helper', check_generic_ratio_protocol_helper()),
]
failed = [k for k, ok in results if ok is not True]
if failed:
    raise AssertionError('failed checks: ' + ','.join(failed))
sys.stdout.write('\n'.join(f'{k}=true' for k, _ in results) + '\n')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
air_float_exact_roundtrip=true
air_extra_arg_typeerror=true
bankers_round_int_matrix=true
round_fraction_precision_kept=true
floor_true_division_types=true
nonmutating_arithmetic_identity=true
float_exact_equality_rules=true
numeric_tower_hash_contract=true
numeric_set_key_collision=true
generic_ratio_protocol_helper=true
```

先看整数比协议的两条进阶标记。`air_float_exact_roundtrip=true` 断言 `(0.1).as_integer_ratio()` 精确返回 `(3602879701896397, 36028797018963968)`（分母是 `2` 的 `55` 次方 `36028797018963968`，不是直觉里的 53 次方），并用这两个整数构造出的 `Fraction` 再次调用 `as_integer_ratio()` 与原子组完全相等；同时 `Fraction(*air_f)` 星号解包重建 `Fraction(-2, 4)` 往返相等，自定义泛型辅助函数 `n, d = x.as_integer_ratio()` 再 `Fraction(n, d)` 对四种数值输入同样还原。这解释了为什么 `as_integer_ratio()` 是跨类型统一转精确分数的最干净入口——它不要求你先知道对方是整数、浮点还是分数。`air_extra_arg_typeerror=true` 则验证给零参数方法硬塞第二个位置实参 `as_integer_ratio(2)` 时抛出的确实是 `TypeError`，说明签名层没有隐藏参数。

舍入与整除四组标记把类型矩阵彻底锁死。`bankers_round_int_matrix=true` 对 `5/2`、`7/2`、`-5/2`、`-7/2`、`1/3`、`2/3`、`5/4` 七个分数逐个检查 `type(round(f)) is int` 与精确值 `[2, 4, -2, -4, 0, 1, 1]` 同时成立——半中点永远选偶数整数，不管正负。`round_fraction_precision_kept=true` 确认 `round(Fraction(7, 3), 1)` 为 `(23, 10)`、`round(Fraction(7, 3), 2)` 分子分母精确为 `(233, 100)`（没有变成浮点 `2.33`），`round(Fraction(7, 3), -1)` 是值为 `0` 的 `Fraction`，`round(Fraction(125, 1), -1)` 是值为 `120` 的 `Fraction`——负一位在 `120` 与 `130` 两个十位候选之间同样取偶数 `120`。`floor_true_division_types=true` 区分了四个容易混淆的表达式：`Fraction(7, 2) // 2` 类型为 `int` 值 `1`，`Fraction(7, 2) / 2` 类型为 `Fraction` 分子 `7` 分母 `4`，`Fraction(-7, 2) // 2`（即 `-3.5/2` 向下取整）得 `-2`，而 `math.floor(Fraction(-7, 2))`（即直接对 `-3.5` 取地板）得 `-4`，`math.ceil(Fraction(-7, 2))` 得 `-3`，附带核对 `int(Fraction(-7, 2))` 向零截断为 `-3`。两组负数结果不同全是因为被取整的数不同：一个是商 `-1.75`，一个是原数 `-3.5`。

对象身份与浮点相等两组标记回答「新对象还是原地改、数学相等还是表示相等」。`nonmutating_arithmetic_identity=true` 验证 `Fraction(1, 3)` 加上 `Fraction(1, 6)` 后，原实例分子分母仍为 `1` 和 `3`，结果 `f_new` 等于 `Fraction(1, 2)`，且 `f_orig is not f_new` 为真，证明每次算术都分配新实例。`float_exact_equality_rules=true` 一次性验证六个布尔事实：`Fraction(1, 2) == 0.5` 为 True（`0.5` 是精确二进制值），`Fraction(1, 10) == 0.1` 为 False、`Fraction(2, 5) == 0.4` 为 False（十进制 `0.1`、`0.4` 无精确二进制表示），而 `Fraction(str(0.1)) == Fraction(1, 10)` 为 True——因为 `str(0.1)` 先给出十进制文本 `'0.1'`，再走精确十进制解析；此外 `Fraction(3, 2) == 1.5` 为 True，`Fraction(1, 3) != 0.3333333333333333` 为 True。

最后三个标记解释数值塔对容器行为的支配。`numeric_tower_hash_contract=true` 断言 `hash(Fraction(1, 2)) == hash(0.5)`、与未约分写法 `hash(Fraction(2, 4))` 相同，且 `hash(Fraction(2, 2))` 同时等于 `hash(True)`、`hash(1)`、`hash(1.0)`，完全兑现「相等对象必有相同哈希」的 Python 数据模型契约。`numeric_set_key_collision=true` 进一步在容器里实测：`{1, 1.0, True, Fraction(1, 1)}` 长度是 `1`；字典 `{1: ..., 1.0: ..., True: ..., Fraction(1, 1): ...}` 长度也是 `1` 且保留第一个插入键（类型仍为 `int`），因为后续相等键只覆盖值不替换原键对象；而改用带类型标签的元组键集合后长度变成 `4`，互不合并。`generic_ratio_protocol_helper=true` 收尾确认自写的 `as_integer_ratio` 泛型转换器对 `Fraction(6, 8)`、`5`、`0.5`、`0.1` 四种输入分别产出 `(3, 4)`、`(5, 1)`、`(1, 2)` 和 `0.1` 的精确分数，并且跨类型大小比较 `Fraction(1, 2) < 1`、`Fraction(3, 2) == 1.5`、`Fraction(-1, 3) < Fraction(-1, 4)` 全部正常成立。

## 注意事项与适用边界

- 捕获构造异常不要只接 `ValueError`：文法不符抛 `ValueError`，而 `Fraction(1, 0)` 与纯整数零分母串 `'1/0'` 抛 `ZeroDivisionError`，两类消息模板不同。
- 区分 `round(x)` 与 `round(x, 0)` 的类型：前者给 `int` 且半偶舍入，后者给 `Fraction`；做严格 `type` 判断前先确认调用签名，避免下游分支走错。
- 做缓存键或字典键去重时警惕 `1`、`1.0`、`True`、`Fraction(1, 1)` 因哈希相同且 `==` 为真而合并成一个键；若业务必须区分布尔开关与数值份数，使用带类型标签的元组作键。
- 字符串下划线只允许夹在数字之间，十六进制前缀字符串与带分数空格写法都不支持；从外部导入带分隔符的数字时先做显式格式校验，不要靠反复试错字符串拼接去猜文法。

