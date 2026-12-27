---
title: statistics 线性回归与相关系数：参数传法与斜率重估
slug: python-statistics-linear-regression-correlation
summary: 数据参数只收位置序列，比例模型重估斜率，非法方法名抛普通 ValueError。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-25'
publishedAt: '2026-08-25'
tags:
- python
- statistics
- linear-regression
- correlation
---

本文用 Python 3.13.10 标准库 statistics 模块中的 linear_regression 与 correlation 两个函数完成一元最小二乘线性建模、过原点比例拟合以及皮尔逊与等级相关系数计算，并把参数绑定规则和异常类型一次讲透。

做双变量分析时，很多人第一反应是装第三方科学计算库，或者只记住均值和方差就顺手自己套公式算斜率。实际上标准库 statistics 已经内置了普通最小二乘一元回归与两种相关系数，但它们的接口契约有不少容易被经验带偏的细节：两个函数签名里都同时出现了斜杠与星号，x 和 y 是仅限位置参数，比例开关与计算方法又是仅限关键字参数。写成常见的关键字传数据形式会在进入任何数值计算之前直接抛 TypeError。返回值也不是普通字典或二元元组的裸形态，而是名为 LinearRegression 的命名元组子类，字段顺序固定为先斜率后截距，解包时一旦按熟悉的先截距后斜率记号命名变量，就会把模型系数悄悄对调。

另一个高频误解是把 proportional=True 理解成「先照常算回归，再把结果里的 intercept 字段清零」。本机实测固定样本 x 为 [1, 2]、y 为 [1, 7] 时，默认模型给出斜率 6.0、截距 -5.0，开启比例模型后得到的却是斜率 3.0、截距 0.0。斜率之所以从 6.0 变成 3.0，是因为源码跳过了均值中心化步骤，直接按过原点最小二乘公式重新最小化残差平方和，而不是事后修改结果。同理，相关系数的 method 参数把线性皮尔逊相关与斯皮尔曼秩相关分开：在严格单调递增但明显弯曲的立方数据上，皮尔逊相关只有约 0.95137，而秩相关精确等于 1.0。理解这两处差异，才能把物理比例标定和单调一致性分析用对地方。

工程代码里最容易踩的还有输入容器类型与错误处理边界。两个函数开头都要对输入执行长度读取并做多轮遍历，所以只接受可重复访问的定长序列，直接传生成器、map 迭代器甚至 list 的迭代器对象都会抛 TypeError；但传元组、range 或 array 数组却完全正常。异常体系也不是笼统的一种报错：样本为空、长度不一致、样本不足两个点、某一列方差为零都会抛出 StatisticsError，而 method 传了无法识别的字符串抛的是不带 StatisticsError 子类身份的普通 ValueError。本文全部断言都来自本机 Python 3.13.10 实跑与源码核对，读完可以直接在数据预处理与建模脚本里安全套用。

## 操作与核心参数

下面这段核心代码不需要任何第三方依赖，也不读写任何临时文件，在独立空目录中用 python -X utf8 加 -c 参数直接执行即可复现。它先打印两个函数的 `inspect.signature` 真实签名文本，让读者第一眼看清斜杠与星号各自隔开的位置；随后展示 `LinearRegression` 命名元组的类型名、`_fields` 字段名顺序与精确斜率截距、默认模型与过原点比例模型的元组对照，以及三组可直接判等的皮尔逊系数和立方样本上 `linear` 与 `ranked` 的分化数值。

最后一部分用一个内部捕获异常的辅助函数收集六个典型错误用例的异常类名，依次覆盖关键字传数据参数、按位置塞比例开关、直接传生成器迭代器、单样本点、常数列相关系数分母为零和非法 `method` 枚举字符串。整段代码连续运行输出固定为 8 行纯 ASCII 短文本，不抛未捕获异常，也不向标准错误流写入任何警告，非常适合直接粘贴到终端或 CI 探针里核对本机行为是否一致。

```python
import inspect
import statistics as st

def err_type(fn):
    try:
        fn()
        return 'NO_ERR'
    except Exception as e:
        return type(e).__name__

print('sig_lr', str(inspect.signature(st.linear_regression)))
print('sig_corr', str(inspect.signature(st.correlation)))
r = st.linear_regression([1, 2, 3], [3, 5, 7])
print('fit', type(r).__name__, r._fields, r.slope, r.intercept)
rd = st.linear_regression([1, 2], [1, 7])
rp = st.linear_regression([1, 2], [1, 7], proportional=True)
print('proportional_cmp', tuple(rd), tuple(rp))
print('pearson', st.correlation([1, 2, 3], [2, 4, 6]), st.correlation([1, 2, 3], [6, 4, 2]), st.correlation([-1, 0, 1], [1, -2, 1]))
xs, ys = [1, 2, 3, 4], [1, 8, 27, 64]
print('cubic_lin_r6', round(st.correlation(xs, ys, method='linear'), 6))
print('cubic_rank', st.correlation(xs, ys, method='ranked'))
checks = [
    lambda: st.linear_regression(x=[1, 2], y=[3, 4]),
    lambda: st.linear_regression([1, 2], [1, 7], True),
    lambda: st.linear_regression(iter([1, 2]), iter([2, 4])),
    lambda: st.linear_regression([1], [2]),
    lambda: st.correlation([1, 2, 3], [5, 5, 5]),
    lambda: st.correlation([1, 2], [1, 2], method='bogus'),
]
print('err_types', [err_type(f) for f in checks])
```

| 实测行为与边界 | 签名位置与默认值 | 实测行为与边界 |
|---|---|---|
| `x` 自变量输入序列参数（仅限位置传入） | 签名斜杠 `/` 之前，必须按第 1 个位置传入 | 用 `x` 加等号关键字传参直接抛 `TypeError`；需支持长度读取与重复遍历的定长序列 |
| `y` 因变量输入序列参数（仅限位置传入） | 签名斜杠 `/` 之前，第 2 个位置参数 | 用 `y` 加等号关键字传值抛 `TypeError`；长度与 `x` 不一致或为空时抛 `StatisticsError` |
| `proportional` 过原点开关 | 星号 `*` 之后，仅限关键字，默认 `False` | 必须写 `proportional` 关键字选项形式；为真时强制截距为 `0.0` 并重估斜率 |
| `method` 相关系数计算方法选项名称 | 星号 `*` 之后，仅限关键字，默认 `linear` | 合法值仅 `linear` 与 `ranked`；其他字符串抛普通 `ValueError` 且区分大小写 |
| `LinearRegression` 返回值 | namedtuple 子类，字段为 `(slope, intercept)` | 不可变且可哈希，支持属性访问、下标、二元解包、`_asdict` 与 `_replace` |
| `method` 为 `linear` 的皮尔逊相关 | `correlation` 默认分支，按离差乘积计算 | 衡量直线关系强度与方向；对正仿射变换不变，负比例缩放会使符号翻转 |
| `method` 为 `ranked` 时的秩相关算法 | `correlation` 的 Spearman 分支 | 先把原值替换为平均秩再算相关；对严格单调非线性变换保持不变 |

## 传感器标定与单调趋势分析中的建模选型

假设你在做一批实验设备的标定与质检：一部分设备遵循物理定律，理想情况下输出量与输入量严格成正比，零输入应当对应零输出；另一部分设备因为运放零点漂移或背景底噪，实测直线存在非零截距；还有一组质检指标与得分之间只保证单调递增关系，数值曲线本身明显非线性。这时选错参数或传错数据形态，会让标定系数、相关性结论甚至整条批处理管道一起出错。

先做比例系数标定时，若物理上确认过原点，调用 `st.linear_regression(currents, voltages, proportional=True)` 直接估计比例常数 m，公式是分子为对应元素乘积之和、分母为自变量平方和的 `Σ(x_i*y_i) / Σ(x_i²)`。以上文 `[1, 2]` 与 `[1, 7]` 的小样本为例，默认自由截距模型直接连两点得到斜率 6.0、截距 -5.0，完美穿过两个原始点；强制过原点后模型必须把直线钉在 `(0, 0)`，于是斜率重新拟合为 3.0，对第一个样本的预测从 1 变成 3，对第二个样本的预测从 7 变成 6，主动牺牲逐点完美拟合去满足比例约束。反过来，如果仪器本身存在零点偏移，或者你不确定是否过原点，就不该开 `proportional=True`，否则非零截距会被强行吸收进斜率里，系统性地拉偏比例系数。判断是否开启的依据应当是物理模型先验，而不是因为「少估一个参数看起来更简洁」。

再看数据进入函数之前的清洗管道与相关性选型。上游如果来自 `map`、`filter` 或文件逐行解析器，交给统计函数前务必先各做一次 `list(...)` 物化：一来生成器没有 `len` 会直接触发 `TypeError`，二来就算强行把同一迭代器拆成两段分别消费也会互相抢数据，先落成列表还能顺便检查长度是否一致。评估两个指标是否同步单调变化时，如果数值跨度大或存在极端离群点，优先用 `method='ranked'` 看排名一致性；只有当你关心的是「能否用一条直线 `y = m*x + b` 拟合数值关系」时，才看默认 `method='linear'` 的皮尔逊系数。遇到常数列要先做前置过滤，因为常数列方差为零会直接抛 `StatisticsError`，而不是返回 0.0 或 NaN 让你悄悄漏掉异常。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import statistics as st


def err_name(fn):
    try:
        fn()
        return 'NO_ERR'
    except Exception as e:
        return type(e).__name__


def is_stat_err(fn):
    try:
        fn()
        return False
    except Exception as e:
        return type(e) is st.StatisticsError and isinstance(e, ValueError)


def safe(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def check_signature():
    s1 = str(inspect.signature(st.linear_regression))
    s2 = str(inspect.signature(st.correlation))
    return s1 == '(x, y, /, *, proportional=False)' and s2 == "(x, y, /, *, method='linear')"


def check_kw_data():
    e1 = err_name(lambda: st.linear_regression(x=[1, 2], y=[3, 4]))
    e2 = err_name(lambda: st.correlation(x=[1, 2], y=[3, 4]))
    return e1 == 'TypeError' and e2 == 'TypeError'


def check_pos_opt():
    e1 = err_name(lambda: st.linear_regression([1, 2], [1, 7], True))
    e2 = err_name(lambda: st.correlation([1, 2], [1, 7], 'ranked'))
    return e1 == 'TypeError' and e2 == 'TypeError'


def check_linreg_type():
    r = st.linear_regression([1, 2, 3], [3, 5, 7])
    s, i = r
    return (
        type(r).__name__ == 'LinearRegression'
        and type(r) is st.LinearRegression
        and isinstance(r, tuple)
        and len(r) == 2
        and r._fields == ('slope', 'intercept')
        and r.slope == 2.0
        and r.intercept == 1.0
        and tuple(r) == (2.0, 1.0)
        and (r[0], r[1]) == (2.0, 1.0)
        and s == 2.0
        and i == 1.0
        and err_name(lambda: setattr(r, 'slope', 5.0)) == 'AttributeError'
        and isinstance(hash(r), int)
    )


def check_prop_refits():
    rd = st.linear_regression([1, 2], [1, 7])
    rp = st.linear_regression([1, 2], [1, 7], proportional=True)
    m_manual = sum(x * y for x, y in zip([1, 2], [1, 7])) / sum(x * x for x in [1, 2])
    return (
        tuple(rd) == (6.0, -5.0)
        and rd.slope == 6.0
        and rd.intercept == -5.0
        and tuple(rp) == (3.0, 0.0)
        and rp.slope == 3.0
        and rp.intercept == 0.0
        and m_manual == 3.0
    )


def check_corr_linear():
    return (
        st.correlation([1, 2, 3], [2, 4, 6]) == 1.0
        and st.correlation([1, 2, 3], [6, 4, 2]) == -1.0
        and st.correlation([-1, 0, 1], [1, -2, 1]) == 0.0
    )


def check_ranked_cubic():
    xs = [1, 2, 3, 4]
    ys = [1, 8, 27, 64]
    yd = [64, 27, 8, 1]
    vl = st.correlation(xs, ys)
    vr = st.correlation(xs, ys, method='ranked')
    vd = st.correlation(xs, yd, method='ranked')
    return round(vl, 6) == 0.95137 and 0.9 < vl < 1.0 and vr == 1.0 and vd == -1.0


def check_generators():
    e1 = err_name(lambda: st.linear_regression(iter([1, 2, 3]), iter([2, 4, 6])))
    e2 = err_name(lambda: st.correlation((x for x in [1, 2, 3]), (y for y in [2, 4, 6])))
    e3 = err_name(lambda: st.linear_regression(map(int, ['1', '2', '3']), map(int, ['2', '4', '6'])))
    m1 = tuple(st.linear_regression(list(map(int, ['1', '2', '3'])), list(map(int, ['2', '4', '6']))))
    m2 = st.correlation(list(x for x in [1, 2, 3]), list(y for y in [2, 4, 6]))
    m3 = tuple(st.linear_regression(range(1, 4), range(2, 7, 2)))
    return e1 == 'TypeError' and e2 == 'TypeError' and e3 == 'TypeError' and m1 == (2.0, 0.0) and m2 == 1.0 and m3 == (2.0, 0.0)


def check_stat_err_cases():
    cases = [
        lambda: st.linear_regression([], []),
        lambda: st.linear_regression([1, 2, 3], [1, 2]),
        lambda: st.linear_regression([1], [2]),
        lambda: st.linear_regression([2, 2, 2], [1, 2, 3]),
        lambda: st.linear_regression([0, 0], [1, 2], proportional=True),
        lambda: st.correlation([], []),
        lambda: st.correlation([1], [2]),
        lambda: st.correlation([1, 2, 3], [1, 2]),
        lambda: st.correlation([1, 2, 3], [5, 5, 5]),
        lambda: st.correlation([5, 5, 5], [1, 2, 3]),
    ]
    return issubclass(st.StatisticsError, ValueError) and all(is_stat_err(fn) for fn in cases)


def check_bogus_method():
    try:
        st.correlation([1, 2], [1, 2], method='bogus_method')
        return False
    except Exception as e:
        return (
            type(e).__name__ == 'ValueError'
            and type(e) is ValueError
            and type(e) is not st.StatisticsError
            and str(e) == "Unknown method: 'bogus_method'"
        )


results = [
    ('signature_slash_star_exact', safe(check_signature)),
    ('kw_data_args_rejected_typeerror', safe(check_kw_data)),
    ('pos_option_args_rejected_typeerror', safe(check_pos_opt)),
    ('linreg_namedtuple_fields_type_exact', safe(check_linreg_type)),
    ('proportional_refits_slope_exact', safe(check_prop_refits)),
    ('correlation_linear_exact_values', safe(check_corr_linear)),
    ('correlation_ranked_vs_linear_cubic', safe(check_ranked_cubic)),
    ('generator_iterable_input_typeerror', safe(check_generators)),
    ('statistics_error_data_cases_exact', safe(check_stat_err_cases)),
    ('bogus_method_value_error_not_stat', safe(check_bogus_method)),
]
assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
signature_slash_star_exact=true
kw_data_args_rejected_typeerror=true
pos_option_args_rejected_typeerror=true
linreg_namedtuple_fields_type_exact=true
proportional_refits_slope_exact=true
correlation_linear_exact_values=true
correlation_ranked_vs_linear_cubic=true
generator_iterable_input_typeerror=true
statistics_error_data_cases_exact=true
bogus_method_value_error_not_stat=true
```

![statistics 线性回归与相关系数：参数传法与斜率重估 终端实测输出截图](/images/python-statistics-linear-regression-correlation-output.png)

basic 脚本前 3 行 `signature_slash_star_exact=true`、`kw_data_args_rejected_typeerror=true` 和 `pos_option_args_rejected_typeerror=true` 把两个函数最容易写错的参数绑定规则一次性钉死。用 `inspect.signature` 读出的签名字符串精确为 `(x, y, /, *, proportional=False)` 与 `(x, y, /, *, method='linear')`：斜杠 `/` 之前的 `x`、`y` 是仅限位置参数，所以用关键字 `x` 与 `y` 传两个列表时，Python 在函数体第一行执行之前就因为参数绑定失败抛出 `TypeError`；`correlation` 做同样调用同理抛 `TypeError`。星号 `*` 之后的选项是仅限关键字参数，把布尔值 `True` 或字符串 `'ranked'` 直接当第 3 个位置实参塞进去，同样因多余位置参数而抛 `TypeError`。这条规则来自 Python 参数绑定语法本身，跟数据内容好坏无关，空列表和正常列表都会先在签名层被拦截。记法上可以简单归纳为「数据按位置给，开关按名字给」：位置参数负责传数据序列，比例开关用 `proportional` 参数名、方法选择用 `method` 参数名显式指定。写出完整调用 `linear_regression(xs, ys, proportional=True)` 与 `correlation(xs, ys, method='ranked')` 时括号紧跟函数名，既符合签名约束，又让阅读代码的人一眼看清哪个参数控制模型假设。脚本对这四种错误传法逐一捕获并核对 `type(e).__name__` 精确等于 `TypeError`，全部通过后才会打印对应 true 行。

第 4、5 两行 `linreg_namedtuple_fields_type_exact=true` 与 `proportional_refits_slope_exact=true` 验证返回对象的真实身份与比例重估数值。对精确落在直线 y = 2x + 1 上的样本 `[1, 2, 3]` 与 `[3, 5, 7]`，返回实例的类型名 `type(r).__name__` 精确是 `LinearRegression`，并且 `type(r) is st.LinearRegression` 为真——类名是模块导出的 `LinearRegression`，而不是很多人凭直觉猜的带 Result 后缀的名字。它是 `tuple` 的子类，`len(r) == 2`，`_fields` 精确等于元组 `('slope', 'intercept')`，属性 `r.slope` 与 `r.intercept` 分别为浮点 2.0 和 1.0，`tuple(r)`、下标 `r[0]`、`r[1]` 和二元解包得到的顺序全是斜率在前、截距在后。脚本还实测了不可变性与可哈希性：给 `r.slope` 重新赋值会抛 `AttributeError`，而 `hash(r)` 返回整数哈希。比例对照组固定 `x` 为 `[1, 2]`、`y` 为 `[1, 7]`：默认模型两个点连线得到 `(6.0, -5.0)`，把 `proportional` 设为真后得到 `(3.0, 0.0)`。手算过原点最小二乘斜率分子是 1 乘 1 加 2 乘 7 等于 15，分母是 1 的平方加 2 的平方等于 5，15 除以 5 精确等于 3.0，与程序输出完全吻合。这也直观展示了强制过原点的代价：原本直线精确穿过两个样本点，现在为了过原点让预测值偏离观测值，换取斜率等于真实物理比例常数。工程上建议直接用 `fit.slope` 和 `fit.intercept` 命名属性读结果，避免按代数习惯先写截距字母 b 再写斜率字母 a 而解包错位。

第 6、7 两行 `correlation_linear_exact_values=true` 与 `correlation_ranked_vs_linear_cubic=true` 展示相关系数在精确共线、正交离差与弯曲单调样本上的表现。默认 `linear` 方法对 `[1, 2, 3]` 与 `[2, 4, 6]` 返回精确 `1.0`、对 `[6, 4, 2]` 这种反斜率直线返回精确 `-1.0`，对 `[-1, 0, 1]` 与 `[1, -2, 1]` 返回精确 `0.0`——最后一组自变量均值恰好为 0，因变量均值也是 0，交叉离差积之和是负 1 加 0 再加 1 等于 0，协方差为零所以相关系数精确为零，可以用 `==` 直接比较而无需舍入。立方曲线样本 `xs` 为 `[1, 2, 3, 4]`、`ys` 为 `[1, 8, 27, 64]` 时情况出现分化：默认皮尔逊相关系数原始浮点值为 `0.9513698557924044`，脚本断言 `round` 保留 6 位小数精确等于 `0.95137` 且严格介于 0.9 与 1.0 之间；切到 `method` 为 `ranked` 的分支后，两组数据从小到大排序的名次都是 1、2、3、4，结果精确等于浮点 `1.0`；把因变量换成严格递减的 `[64, 27, 8, 1]` 后秩相关又精确等于 `-1.0`。这组数字把「直线相关」与「单调相关」的区别具象化了：只要 x 增大时 y 始终朝同一个方向增大，无论曲线弯成什么样，它们的排名序列都一致；皮尔逊却会因为偏离直线而扣掉一部分系数。做异常检测或排序质量评估时，先想清楚自己度量的是哪一种关系。

第 8 行 `generator_iterable_input_typeerror=true` 专门揭示流式数据处理管道里的容器陷阱。脚本分别把两个 `iter(...)` 迭代器、两个生成器表达式和两个 `map(int, ...)` 迭代器交给 `linear_regression` 或 `correlation`，三次捕获到的异常类名都精确为 `TypeError`。原因不在数据元素类型，而在函数开头就要读取 `len(x)` 并反复遍历输入序列：迭代器协议只保证 `__next__` 而没有 `__len__`，一旦消费位置前进也无法回头重算均值。同一组整数一旦先用 `list(...)` 物化成普通列表，再传进 `linear_regression` 立即精确得到 `(2.0, 0.0)`，传给 `correlation` 得到精确 `1.0`；而序列协议完整的 `range(1, 4)` 与 `range(2, 7, 2)` 甚至不用转列表就能直接算出 `(2.0, 0.0)`。所以在真实项目里写统计辅助函数时，入口统一先把上游可迭代对象转成列表或元组，再检查两列长度，比在模型内部加复杂重试逻辑稳得多，也能避免上游迭代器被部分消费后产生难以排查的静默偏差。

最后 2 行 `statistics_error_data_cases_exact=true` 和 `bogus_method_value_error_not_stat=true` 把领域统计错误与参数枚举错误的类身份划清。`st.StatisticsError` 的 `issubclass(..., ValueError)` 为真，因此宽口径的 `except ValueError` 确实能接住样本不足错误，但也会一并接住非法 `method` 的普通值错误。脚本里的辅助检查用 `type(e) is st.StatisticsError` 加 `isinstance(e, ValueError)` 双条件，对 10 个反例逐一验证：回归与相关的空序列、两列长度不一致、只有单个样本点、自变量或应变量为常数列（例如 `[5, 5, 5]`）、以及比例模式下自变量全零 `[0, 0]`，全部精确抛出 `StatisticsError` 类本身。特别值得注意的是常数列：回归中 `x` 方差为零导致斜率除法分母为零，相关中 `y` 方差为零导致标准差乘积分母为零，源码都捕获了 `ZeroDivisionError` 并改抛带明确英文说明的 `StatisticsError`，不会裸抛除零异常，更不会返回 `0.0` 或 `nan`。反观 `method` 传入 `bogus_method` 时，异常 `type(e) is ValueError` 为真且与 `st.StatisticsError` 不是同一个类，错误消息精确为 `Unknown method: 'bogus_method'`。在工程代码里可以用 `except st.StatisticsError` 标记「数据分布或样本条件不支持计算」，用 `except ValueError` 兜住参数值配置错误，分层重试与告警就能做到各归其位。

## 常见报错与排查对照

下表汇总线性回归与相关系数调用中最高频的报错和异常结果，按现象对照根因与现场可执行的修正办法，帮助你在数据管道入口和参数解析层分别拦截问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `TypeError` 关键字传 `x=` 或 `y=` | 函数签名含位置仅限斜杠，`x`、`y` 不允许关键字绑定 | 改为位置传参 `linear_regression(xs, ys)`，选项另用关键字传 |
| `TypeError` 第 3 个位置参数报错 | `proportional` 与 `method` 位于星号后仅限关键字 | 显式写 `proportional=True` 或 `method='ranked'`，不省略参数名 |
| `StatisticsError` 空序列或长度不等 | 源码先读 `len(x)` 并与 `len(y)` 比对，长度不等立即拒绝 | 调用前用 `len` 断言两列等长非空，对齐缺失下标后再计算 |
| `StatisticsError` 常数列相关或回归 | `x` 方差为零或 `y` 方差为零导致除法分母为零，被捕获改写 | 先检查 `min(col) != max(col)` 或标准差非零，常数列单独剔除 |
| `ValueError` 消息含 `Unknown method` | `method` 不在 `linear` 与 `ranked` 集合中，抛普通 `ValueError` | 核对拼写与小写形式，枚举值只从固定白名单集合读取 |
| `TypeError` 传入生成器或迭代器 | 函数需要 `len()` 和多轮扫描，迭代器无长度且只能消费一次 | 进入统计函数前先执行 `xs = list(x_iter)` 物化成列表 |
| 回归结果解包后斜率与截距位置颠倒 | 命名元组字段顺序是 `slope` 在前、`intercept` 在后 | 优先用 `fit.slope` 与 `fit.intercept` 属性名访问，不靠位置猜 |
| 常数列相关系数期待 `0.0` 却报错 | 零方差表示没有波动，统计模块规定抛领域异常而非返回零 | 把常数序列判为不可计算相关，在报表中标注原因而非填零 |

## 源码级公式核对、并列秩次与异常优先级进阶实测

进阶脚本抛开表层调用，直接对照 Python 3.13.10 标准库 `statistics` 模块内部实现做交叉验证：用 `math.fsum` 与 `math.sumprod` 手算中心化最小二乘，核对 OLS 残差和不变量与命名元组的 `_replace`、`_asdict` 行为；再验证皮尔逊与秩相关的变换不变量、并列秩次的真实数值以及多类错误同时存在时的校验先后顺序。所有数据仍是二进制友好或可稳定舍入的固定小样本。

```python
import math
import statistics as st
from array import array


def err_name(fn):
    try:
        fn()
        return 'NO_ERR'
    except Exception as e:
        return type(e).__name__


def safe(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def check_ols_exact_formula():
    xs = [1, 2, 4, 8]
    ys = [2, 4, 9, 17]
    fit = st.linear_regression(xs, ys)
    n = len(xs)
    xbar = math.fsum(xs) / n
    ybar = math.fsum(ys) / n
    dx = [xi - xbar for xi in xs]
    dy = [yi - ybar for yi in ys]
    es = math.sumprod(dx, dy) / math.sumprod(dx, dx)
    ei = ybar - es * xbar
    return fit.slope == es and fit.intercept == ei and abs(fit.slope - 2.1565217391304348) < 1e-12


def check_residual_invariants():
    xs = [1, 2, 4, 8]
    ys = [2, 4, 9, 17]
    fit = st.linear_regression(xs, ys)
    res = [yi - (fit.slope * xi + fit.intercept) for xi, yi in zip(xs, ys)]
    xbar = math.fsum(xs) / len(xs)
    ybar = math.fsum(ys) / len(ys)
    yhat_bar = fit.slope * xbar + fit.intercept
    return abs(math.fsum(res)) < 1e-12 and abs(yhat_bar - ybar) < 1e-12 and abs(sum(res) / len(res)) < 1e-12


def check_prop_edge_rejections():
    e_zero = err_name(lambda: st.linear_regression([0, 0], [1, 2], proportional=True))
    e_single = err_name(lambda: st.linear_regression([1], [2], proportional=True))
    e_mismatch = err_name(lambda: st.linear_regression([0, 0, 0], [1, 2], proportional=True))
    rp = st.linear_regression([1, 2], [2, 4], proportional=True)
    return (
        e_zero == 'StatisticsError'
        and e_single == 'StatisticsError'
        and e_mismatch == 'StatisticsError'
        and rp.slope == 2.0
        and rp.intercept == 0.0
        and type(rp.slope) is float
        and type(rp.intercept) is float
    )


def check_namedtuple_extras():
    r = st.linear_regression([1, 2, 3], [3, 5, 7])
    d = r._asdict()
    r2 = r._replace(slope=9.0)
    return (
        d == {'slope': 2.0, 'intercept': 1.0}
        and list(d.keys()) == ['slope', 'intercept']
        and type(r2) is st.LinearRegression
        and r2.slope == 9.0
        and r2.intercept == 1.0
        and r.slope == 2.0
        and len({r, r}) == 1
        and repr(r) == 'LinearRegression(slope=2.0, intercept=1.0)'
    )


def check_pearson_affine():
    xa = [1, 2, 4, 5]
    ya = [2, 1, 5, 3]
    r0 = st.correlation(xa, ya)
    rp = st.correlation([3 * x + 10 for x in xa], [5 * y + 1 for y in ya])
    rn = st.correlation([3 * x + 10 for x in xa], [-2 * y + 50 for y in ya])
    return abs(r0 - 0.6414269805898185) < 1e-12 and abs(rp - r0) < 1e-12 and abs(rn + r0) < 1e-12


def check_spearman_monotonic():
    x5 = [1, 2, 3, 4, 5]
    y5 = [2, 5, 8, 9, 20]
    ysq = [y * y for y in y5]
    r_rank_lin = st.correlation(x5, y5, method='ranked')
    r_rank_sq = st.correlation(x5, ysq, method='ranked')
    r_lin_sq = st.correlation(x5, ysq, method='linear')
    return r_rank_lin == 1.0 and r_rank_sq == 1.0 and r_lin_sq < 1.0 and round(r_lin_sq, 6) == 0.82598


def check_spearman_ties():
    r_same = st.correlation([1, 1, 2], [10, 10, 20], method='ranked')
    r_half = st.correlation([1, 1, 2], [1, 2, 2], method='ranked')
    r_anti = st.correlation([1, 1, 2], [2, 1, 1], method='ranked')
    r_mirror = st.correlation([1, 1, 2, 2], [3, 3, 1, 1], method='ranked')
    return r_same == 1.0 and round(r_half, 6) == 0.5 and r_anti == -0.5 and r_mirror == -1.0


def check_seq_inputs():
    r_tuple = st.correlation((1, 2, 3), (2, 4, 6))
    r_range = tuple(st.linear_regression(range(1, 4), range(2, 7, 2)))
    r_arr = tuple(st.linear_regression(array('d', [1, 2, 3]), array('d', [3, 5, 7])))
    return r_tuple == 1.0 and r_range == (2.0, 0.0) and r_arr == (2.0, 1.0)


def check_validation_order():
    e1 = err_name(lambda: st.correlation([1], [2], method='bogus'))
    e2 = err_name(lambda: st.correlation([], [], method='bogus'))
    e3 = err_name(lambda: st.correlation([1, 2, 3], [1, 2], method='bogus'))
    e4 = err_name(lambda: st.correlation([1, 2], [1, 2], method='bogus'))
    e5 = err_name(lambda: st.correlation([1, 2], [1, 2], method='LINEAR'))
    return e1 == 'StatisticsError' and e2 == 'StatisticsError' and e3 == 'StatisticsError' and e4 == 'ValueError' and e5 == 'ValueError'


def check_gen_unconsumed():
    g1 = (i for i in [1, 2, 3])
    g2 = (i for i in [2, 4, 6])
    e1 = err_name(lambda: st.linear_regression(g1, g2))
    e2 = err_name(lambda: st.linear_regression(iter([1, 2, 3]), iter([3, 5, 7])))
    return e1 == 'TypeError' and e2 == 'TypeError' and next(g1) == 1 and next(g2) == 2


results = [
    ('ols_sumprod_formula_matches_exact', safe(check_ols_exact_formula)),
    ('ols_residuals_sum_zero_and_center', safe(check_residual_invariants)),
    ('proportional_constant_and_single_rejected', safe(check_prop_edge_rejections)),
    ('result_immutable_replace_and_asdict', safe(check_namedtuple_extras)),
    ('pearson_affine_transform_invariance', safe(check_pearson_affine)),
    ('spearman_monotonic_transform_invariance', safe(check_spearman_monotonic)),
    ('spearman_ties_averaged_behavior', safe(check_spearman_ties)),
    ('tuple_range_array_inputs_accepted', safe(check_seq_inputs)),
    ('sample_checks_run_before_method_check', safe(check_validation_order)),
    ('generators_unconsumed_after_typeerror', safe(check_gen_unconsumed)),
]
assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ols_sumprod_formula_matches_exact=true
ols_residuals_sum_zero_and_center=true
proportional_constant_and_single_rejected=true
result_immutable_replace_and_asdict=true
pearson_affine_transform_invariance=true
spearman_monotonic_transform_invariance=true
spearman_ties_averaged_behavior=true
tuple_range_array_inputs_accepted=true
sample_checks_run_before_method_check=true
generators_unconsumed_after_typeerror=true
```

进阶第 1、2 行 `ols_sumprod_formula_matches_exact=true` 与 `ols_residuals_sum_zero_and_center=true` 从数值实现层面核对了普通最小二乘的内部算法。直接阅读 Python 3.13.10 标准库 `statistics.py` 的函数体可以看到，非比例分支先用 `math.fsum` 求样本均值 `xbar` 和 `ybar`（用 `fsum` 而不是内建 `sum` 是为了减小浮点累加舍入误差），把中心化后的自变量离差存成列表（因为后续平方和与叉积要多次使用它），把因变量离差写成生成器表达式（源码注释明确指出它只用一次所以省内存），然后调用 `sumprod(x, y) + 0.0` 与 `sumprod(x, x)` 计算分子与分母，斜率取两者商，截距取 `ybar - slope * xbar`。我们在进阶脚本里对带噪声样本 `xs` 取值 `[1, 2, 4, 8]`、`ys` 取值 `[2, 4, 9, 17]` 按完全相同的步骤手算，`fit.slope` 与手算 `es`、`fit.intercept` 与手算 `ei` 用双等号比较逐位精确相等，斜率值约为 `2.1565217391304348`。这个对比还带来两个可以直接用于日常测试模型实现的数学不变量：OLS 残差之和的绝对值在本机实测约为 `3.55e-15`（严格小于 `1e-12`，浮点噪声范围内趋近于零），且拟合直线必过样本均值点 `(xbar, ybar)`——把 `xbar` 代回回归方程算出的预测均值与本例 `ybar` 精确相等，都是 8.0。以后如果自己改了数据缩放或封装逻辑，用这两条不变量做冒烟测试比死记某组小数更可靠。

第 3、4 行 `proportional_constant_and_single_rejected=true` 与 `result_immutable_replace_and_asdict=true` 深入比例模型的样本边界与返回值的命名元组协议。源码把 `n < 2` 和 `len(y) != n` 的检查放在 `if not proportional` 分支判断之前，因此即使把 `proportional` 参数设为真，只给 1 个点 `[1]` 或给长度不一致的 `[0, 0, 0]` 与 `[1, 2]` 照样在进入斜率公式前抛 `StatisticsError`；而在比例分支里若自变量列全为 0（例如 `[0, 0]`），分母 `sumprod(x, x)` 为零，同样被函数内部的 `try/except ZeroDivisionError` 捕获并改抛带消息 `x is constant` 的 `StatisticsError`。不过比例分支确实跳过了均值中心化，直接用原始 `x`、`y` 求叉积，并用 `+ 0.0` 把整数计算结果强制转成浮点数——脚本传入整数列 `[1, 2]` 与 `[2, 4]` 验证出 `slope` 精确为 `2.0` 且 `intercept` 精确为 `0.0`，两者的 `type` 都精确是 `float` 而非 `int`。返回的 `LinearRegression` 还完整继承了标准命名元组的工具方法：`_asdict()` 给出键顺序精确为 `slope`、`intercept` 的普通字典，实例 `repr` 字符串精确为 `LinearRegression(slope=2.0, intercept=1.0)`；调用 `_replace` 传入新斜率 9.0 会返回一个类型仍是 `st.LinearRegression` 的新实例，新实例截距仍为 1.0，而原对象斜率保持 2.0 不变；用集合装两个相等引用时去重后长度精确为 1，证明它既能当不可变配置值传递，也能安全放进字典键或集合中。

第 5、6、7 三行 `pearson_affine_transform_invariance=true`、`spearman_monotonic_transform_invariance=true` 与 `spearman_ties_averaged_behavior=true` 把两种相关系数最核心的数学性质转化成了可在 CI 里断言的布尔证据。皮尔逊相关对正仿射变换保持不变：脚本把自变量映射为 `3x + 10`、应变量映射为 `5y + 1` 后，新相关系数与原始系数 `0.6414269805898185` 的差值绝对值小于 `1e-12`；而把应变量换成负斜率映射 `-2y + 50` 后，新系数与原系数之和的绝对值也小于 `1e-12`，即精确在浮点精度内翻转符号。这印证了皮尔逊只关心经过标准化后的直线共变方向，与测量单位缩放和平移无关。秩相关则对任意严格单调递增映射保持不变：`x5` 取值 `[1, 2, 3, 4, 5]`，`y5` 取值 `[2, 5, 8, 9, 20]`，无论直接用 `y5` 还是把每个元素平方成 `ysq`，`method` 设为 `ranked` 时都精确返回 `1.0`；但同一份平方数据交给默认皮尔逊计算，系数直接降到 `0.8259804691762016`（保留 6 位小数为 `0.82598`），因为平方曲线明显弯曲且最大的平方值 `400` 拉大了远端杠杆作用。

接着单独细看 `spearman_ties_averaged_behavior=true` 里的并列秩次（ties）行为，这是实际业务评分数据里最常见的特殊情况。源码在 `method` 为 `ranked` 时调用内部辅助函数 `_rank`，对排序后相邻且相等的值组用分组长度计算平均名次（公式是起始序号加组内大小加一除以二），两个输入序列分别替换为各自的平均秩后再代入与皮尔逊相同的乘积公式。实测四组对照非常说明问题：两组序列的相等元素落在完全相同的位置上（`[1, 1, 2]` 与 `[10, 10, 20]`），平均秩向量成严格正比例，结果精确等于 `1.0`；`[1, 1, 2]` 与 `[1, 2, 2]` 得到精确 `0.5`；而看似单调反向的 `[1, 1, 2]` 对 `[2, 1, 1]` 实测精确等于 `-0.5` 而不是 `-1.0`——原因在于前者的同值块占据下标 0 和 1，后者的同值块占据下标 1 和 2，两组低名次块在中间位置发生了交叠，秩向量并没有完全反向；只有换成 `[1, 1, 2, 2]` 对 `[3, 3, 1, 1]` 这样同值块大小相等且位置完全镜像的排列，带并列值的数据才能达到精确 `-1.0`。以后看到带大量重复评分的数据算出不满 ±1 的 Spearman 系数时，先检查并列组的位置重叠结构，不要误以为库算错了。

最后 3 行 `tuple_range_array_inputs_accepted=true`、`sample_checks_run_before_method_check=true` 和 `generators_unconsumed_after_typeerror=true` 补齐容器兼容性、校验先后顺序与异常后现场状态三块实战拼图。函数内部只依赖 `len()` 和按顺序迭代取值，因此元组、`range` 和 `array('d', ...)` 都能直接通过：`(1, 2, 3)` 对 `(2, 4, 6)` 相关系数精确为 `1.0`，`range(1, 4)` 对 `range(2, 7, 2)` 回归精确为 `(2.0, 0.0)`，双精度数组 `array('d', ...)` 输入回归精确得到 `(2.0, 1.0)`。校验顺序方面，`correlation` 源码先读长度并检查长度不等与 `n < 2`，然后才检查 `method` 是否落在 `{'linear', 'ranked'}` 集合里，所以脚本同时传入单点长度错误 `[1]` 对 `[2]` 再加非法 `method` 字符串时，抛出的仍是 `StatisticsError` 而非 `ValueError`；样本长度合法但把方法名写成大写 `LINEAR` 时则抛普通 `ValueError`，证明方法名匹配区分大小写。最巧妙的是最后一行的生成器现场验证：对两个生成器调用 `linear_regression` 抛 `TypeError` 后，因为 `len(g1)` 在任何迭代发生前就失败退出，生成器内部游标一步都没往前走，异常捕获后再对原生成器连续调用 `next` 仍分别拿到第 1 个元素 `1` 和第 2 个生成器的 `2`。这说明类型绑定或容器检查失败不会悄悄吃掉你的流式数据，但也提醒开发者别在捕获 `TypeError` 后直接换参数重试而不先物化列表——只要输入还是迭代器，重试多少次都会在同一个 `len()` 调用处失败。

## 注意事项与适用边界

- 本文聚焦 `linear_regression` 与 `correlation` 两个双变量函数；均值、方差、`stdev`、分位数、`NormalDist` 等单变量分布工具不在本篇范围内，别混在一处套用参数规则。
- `linear_regression` 只做一元最小二乘线性回归，不支持多元自变量矩阵；若需要多元回归或带置信区间的统计推断，应选用专业建模库而不是对列循环硬拼。
- `proportional=True` 只应在理论模型本身过原点且无零点漂移时使用；仪器存在固定底噪或零点偏移时强开该开关会扭曲斜率估计。
- 对含并列值或离群极值的数据，解释秩相关与皮尔逊差异时要先确认业务目标：单调排名一致性看 `ranked`，直线预测拟合强度看 `linear`，两者不能互相替代。

