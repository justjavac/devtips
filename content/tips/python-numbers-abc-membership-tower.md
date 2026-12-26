---
title: numbers 数值 ABC 类型塔实测：Decimal 不在 Real 下、Fraction 非 Integral、虚拟注册与 34 抽象方法
slug: python-numbers-abc-membership-tower
summary: 实测 numbers 类型塔继承关系、Decimal/Fraction 归属与虚拟注册规则。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-16'
publishedAt: '2026-10-16'
tags:
- python
- numbers
- 抽象基类
- 类型检查
- abc
---

Python 标准库 `numbers` 模块定义了一套数值抽象基类（ABC）类型塔，让库函数可以用 `isinstance(x, numbers.Real)` 或 `numbers.Integral` 判断参数是不是数值，而不必把内置 `int`、第三方库标量、`fractions.Fraction` 等写死枚举。

但 `numbers` 的类型归属规则跟很多人的数学直觉**并不完全一致**，尤其在 `Decimal`、单分母 `Fraction`、`bool` 和鸭子类型上容易写错条件。我们在 Python 3.13.10 上用 `isinstance` 和 `issubclass` 对全部塔层做了矩阵实测，得到了一组必须记住的精确事实：类型塔的单链继承顺序是 `Integral` → `Rational` → `Real` → `Complex` → `Number`（`issubclass` 逐级为 True），因此 `int` 既是 `Integral` 也是 `Real` 和 `Number`，`complex` 是 `Complex` 但**不是** `Real`。而内置 `bool` 是 `int` 的子类，所以 **`isinstance(True, numbers.Integral)` 结果是 True**——用 `Integral` 做「拒绝布尔值」的类型检查必须额外排除 `bool`！

两个最常见的翻车点都被实锤了：第一，**`Decimal` 确实是 `numbers.Number` 的子类/实例，但它不在 `Real`（甚至不在 `Complex`）分支下**——实测 `isinstance(Decimal('1.5'), numbers.Number)` 为 True，而 `Real`、`Complex`、`Rational`、`Integral` **全为 False**！所以写 `isinstance(x, numbers.Real)` 去收所有实数会漏掉 `Decimal`，写 `isinstance(x, numbers.Number)` 又会把复数也放进来（如果你的函数不支持复数就不能简单收 `Number`）。第二，**`Fraction(3, 1)` 即使数值上就是整数 3，它的类型也不是 `numbers.Integral`**（`isinstance` 为 False）——ABC 成员资格由类型注册决定而不是数值是否恰好是整数！

此外，`numbers` 的 ABC **不按 `__int__`、`__float__` 方法做鸭子类型匹配**：你自己写一个带 `__int__` 方法的类，`isinstance(obj, numbers.Integral)` 默认是 False，必须显式 `numbers.Integral.register(你的类)` 注册后才会变成 True——而注册又会立刻让它的所有上层塔类（`Rational`、`Real` 等）`isinstance` 全变 True。本文还实测了虚拟注册不检查方法实现、注册可作为类装饰器使用、`numbers.Integral` 有 34 个抽象方法且不含抽象 `__index__`、真实子类继承虚拟成员资格等关键细节。

## 操作与核心参数

核心示例演示数值塔成员矩阵、`Decimal`/`Fraction` 的特殊位置、显式虚拟注册前后变化以及直接继承 ABC 的实例化限制：

```python
import numbers
from decimal import Decimal
from fractions import Fraction

samples = [
    ('int 42', 42),
    ('bool True', True),
    ('float 1.5', 1.5),
    ('complex', 1 + 2j),
    ('Fraction(1,2)', Fraction(1, 2)),
    ('Fraction(3,1)', Fraction(3, 1)),
    ('Decimal(1.5)', Decimal('1.5')),
]

print('name | Integral | Rational | Real | Complex | Number')
for label, x in samples:
    flags = [
        isinstance(x, numbers.Integral),
        isinstance(x, numbers.Rational),
        isinstance(x, numbers.Real),
        isinstance(x, numbers.Complex),
        isinstance(x, numbers.Number),
    ]
    print(label, '|', ' '.join('Y' if f else '-' for f in flags))

class MyNumericLike:
    def __int__(self):
        return 7

print('before register Integral?', isinstance(MyNumericLike(), numbers.Integral))
numbers.Integral.register(MyNumericLike)
obj = MyNumericLike()
print('after register Integral / Real / Number?',
      isinstance(obj, numbers.Integral), isinstance(obj, numbers.Real), isinstance(obj, numbers.Number))

class BareRegistered:
    pass
numbers.Integral.register(BareRegistered)
print('BareRegistered has __int__?', hasattr(BareRegistered, '__int__'), 'isinstance Integral?', isinstance(BareRegistered(), numbers.Integral))

print('Integral abstractmethods count:', len(numbers.Integral.__abstractmethods__), 'type:', type(numbers.Integral.__abstractmethods__).__name__)
```

| Python 3.13.10 实测精确结果 | 直觉误区 | Python 3.13.10 实测精确结果 |
|---|---|---|
| ABC 类型塔继承链 | 以为 `Real` 直接继承 `Number`，或层级顺序记反 | 严格单链 `issubclass` 全为 True：`Integral` 是 `Rational` 子类，`Rational` 是 `Real` 子类，`Real` 是 `Complex` 子类，`Complex` 是 `Number` 子类（即 `Integral ⊂ Rational ⊂ Real ⊂ Complex ⊂ Number`）；反方向不成立（如 `issubclass(numbers.Real, numbers.Integral)` 为 False） |
| 内置 `int` 与 `bool` | 以为 `bool` 不算 `Integral` 或 `int` 只属于 `Integral` 不属于 `Real` | `isinstance(42, numbers.Integral)` 为 True，`isinstance(True, numbers.Integral)` 也是 **True**（因为 `issubclass(bool, int)` 为 True，而反方向 `issubclass(int, bool)` 为 False）；`int` 同时在 `Real`、`Complex`、`Number` 中都为 True |
| 内置 `float` 与 `complex` | 以为 `float` 是 `Rational` 或 `complex` 是 `Real` | `1.5`：`Real` True、`Rational` **False**、`Integral` False（`issubclass(float, numbers.Rational)` 也为 False）；`1+2j`：`Complex` True、`Real` False；普通整数 `2` 在 `Complex` 和 `Number` 也为 True |
| 字符串与 `None` | 以为数字字符串可被数值 ABC 识别 | `isinstance('42', numbers.Number)` 为 False，`isinstance(None, numbers.Number)` 为 False——`numbers` 只做类型/注册归属判断，不做可解析性转换 |
| `fractions.Fraction` | 以为分母为 1 的 `Fraction` 会被认作 `Integral`，或 `Fraction` 不是 `Real` | `Fraction` 类注册在 `Rational` 下：`issubclass(Fraction, numbers.Rational)` 和 `Real` 均 True，`Integral` False；实例 `Fraction(1, 2)` 是 `Rational` 和 `Real` True，而 `Fraction(3, 1)`（数值等于 3.0）`isinstance(..., numbers.Integral)` 仍为 **False**——归属只看类不看你当前这个分数的值 |
| `decimal.Decimal` 的位置 | 以为 Decimal 是十进制实数所以属于 `numbers.Real`，或者完全不属于任何 `numbers` ABC | 实测 `Decimal('1.5')`：**`numbers.Number` 为 True**，但 **`numbers.Real`、`numbers.Complex`、`numbers.Rational`、`numbers.Integral` 全为 False**（`issubclass(Decimal, ...)` 结果相同）！`Decimal` 直接挂在根 `Number` 下而不在 `Complex`/`Real` 分支内，因此 `isinstance(Decimal('2'), (float, numbers.Real))` 返回 False，只有把它放进 `(float, numbers.Number)` 元组才是 True |
| 鸭子类型与 `__int__` / `__float__` 方法 | 以为类只要实现了 `__int__` 或 `__float__`，`isinstance` 就会自动认它是 `Integral`/`Real` | 自定义 `DuckInt`（实现了 `__int__`）和 `FloatLike`（实现了 `__float__`）在未注册前 `isinstance` 对 `Integral` 或 `Real`/`Complex` **全为 False**——`numbers` ABC 不做结构性鸭子匹配，只看继承或显式虚拟注册 |
| `ABC.register(cls)` 虚拟注册语法与返回值 | 以为注册会修改类真实基类列表 `__bases__` 或返回 None | `numbers.Integral.register(DuckInt)` 返回被注册的类本身（`ret is DuckInt` 为 True），因此**可以直接当类装饰器写**：`@numbers.Real.register` 装饰一个类后，类变量名仍绑定原类（`__name__` 不变）、实例 `isinstance` 立即生效；原类的普通 Python 继承关系 `__bases__` 不变，但 `issubclass` 与 `isinstance` 立即识别 |
| 虚拟注册的层级传递方向 | 以为注册进中间层会连带「子层」也被认作该 ABC，或者注册进某支会同时进兄弟分支 | 规则是**只向上沿塔顶祖先传递、绝不向子层或兄弟分支传递**：注册进 `Integral` 后，`isinstance` 对 `Integral`/`Rational`/`Real`/`Complex`/`Number` 全 True；注册进中间层 `Rational` 时，对 `Rational`/`Real`/`Complex`/`Number` True，但 `Integral` 为 **False**；注册进 `Complex` 时，对 `Complex`/`Number` True，但 `Real` 和 `Rational` 为 **False** |
| 虚拟注册不校验方法实现 + 普通子类继承虚拟归属 | 以为 `register` 会检查类是否实现了 ABC 的抽象方法，或者以为普通子类不继承虚拟注册 | `register` **不检查方法**：一个完全没有任何方法的空类（`hasattr(Cls, '__int__')` 为 False）注册进 `Integral` 后也能正常实例化（实例化不触发 ABCMeta 抽象方法拦截，因其自身 `__abstractmethods__` 为空）且 `isinstance(inst, numbers.Integral)` 为 True——但调用它没实现的方法（如 `int(obj)`）仍会在运行时失败！另外，以这个被注册的类为普通基类再继承出的真实子类 `Derived(BaseVirtual)` 也自动继承该虚拟 ABC 成员资格（`isinstance` 与 `issubclass` 均 True） |
| 直接继承 `numbers.Integral` 的抽象方法约束 | 以为继承 `numbers.Integral` 写个 `pass` 就能实例化 | `numbers.Integral.__abstractmethods__` 是 **`frozenset`**，元素个数精确为 **34**（包含 `'__int__'`、`'__abs__'`、`'__add__'` 等名字；注意 `'__index__'` **不在**这个抽象集合里——它是 ABC 用 `__int__` 提供的具体默认实现！）；`class IncompleteInt(numbers.Integral): pass` 调用实例化会抛 **`TypeError`** 且消息含 `'abstract'` 字样——继承 ABC 和虚拟注册是两条严格程度完全不同的路径 |

## 实测场景：写一个通用数值工具函数（求绝对值/中位数/取整/做数值校验），如何选对 `numbers` ABC 检查条件

在写通用科学计算、校验库或业务计算函数时，`numbers` ABC 比硬编码 `isinstance(x, (int, float))` 优雅得多——但前提是选对层级并清楚三个边界值：`Decimal`、`Fraction`、`bool`。下面按不同函数需求给出经过实测推导的选择准则。

**场景 1：函数只接受「整数个数」参数（例如循环次数、数组长度、重试次数）。**
不要用 `isinstance(n, numbers.Integral)` 一把梭就完事——因为 `True` 和 `False` 也会通过检查（`bool` 是 `Integral`）！用户手滑传了 `True` 进去被当成 `1` 次循环，往往掩盖了调用方传参错误。稳健写法是先判整数类型归属再显式拒绝布尔：`isinstance(n, numbers.Integral) and not isinstance(n, bool)`（对 `Decimal(3)` 和 `Fraction(3, 1)` 这个检查也会返回 False，因为它们都不是 `Integral`——这正好符合「参数必须是整数类型」的语义！）。如果业务上确实想把数值恰为整数的 `Decimal` 也接受进来，那是另一套「值校验」逻辑（检查 `n == int(n)` 并对字符串/NaN 做异常处理），不要和类型 ABC 混为一谈。

**场景 2：函数接受实数但内部用浮点运算（例如数学插值、角度换算）。**
直觉上会写 `isinstance(x, numbers.Real)`——但要意识到它**会放进 `Fraction` 和 `int`/`float`，却会拒绝 `Decimal`**（因为 `Decimal` 不在 `Real` 分支里！）。反过来如果你写 `isinstance(x, numbers.Number)` 想「把 Decimal 也包进来」，就会**连复数 `1+2j` 一起放进来**——一旦函数里后续做大小比较（如 `a < b`，复数不支持 `<` 会抛 `TypeError`）就会崩溃！对于要求可比较大小的实数域函数，两种稳妥方案任选：
- 严格限定实数分支但显式补上 `Decimal`：类型检查写 `isinstance(x, (numbers.Real, Decimal))`（注意 `bool` 若不允许也排除掉）；`Fraction` 已经在 `Real` 里会被一起收进来（`Fraction` 支持与 float/Decimal 部分混合比较，但如果内部与 `Decimal` 混合做加减，`Fraction + Decimal` 在 Python 中是会报 `TypeError` 的！——这是一个组合地雷：同时收 `Decimal` 和 `Fraction` 的函数，内部要么统一显式转成目标精度类型（如先约定全部 `float(x)` 或全部转 `Decimal`），要么按同类型成对运算）。
- 入口统一归一化：例如统一转成 `float` 或 `Decimal` 再算，转换前用明确的可转换白名单校验类型，避免混类型算术异常。

**场景 3：给自己的自定义数值类（如定点数、有理数扩展、单位量包装器）接入 `numbers` 生态。**
你有两条路，选哪条取决于你的类是否真正实现了完整运算协议：
- **继承对应 ABC**（如继承 `numbers.Rational` 或 `numbers.Real`）：`ABCMeta` 会强制你在类定义阶段实现全部抽象方法——像 `numbers.Integral` 就有 **34** 个抽象方法（包括算术运算、比较、整除、取整、`__int__` 等，但注意 `__index__` 不在其中，ABC 帮你提供了 `__index__` 默认实现，Python 内置函数如 `operator.index()` 底层会用到索引协议时你仍应检查是否需要显式定义 `__index__` 保证切片/索引兼容）。少实现一个抽象方法就会在实例化时抛 `TypeError` 并列出缺失方法名——**宁可让它在测试期立刻报错，也不要用 `register` 绕过检查结果交出一个跑起来才崩的对象**。真正继承 ABC 的好处是能获得 ABC 自带的一些方法默认实现，且行为契约完整。
- **虚拟注册（`register` 或装饰器）**：适合**你无法修改源码的第三方类**（类是别人包里定义好的，你想让标准库或框架的 `isinstance` 把它认作某种数值）。注册非常轻量、不检查方法、返回类本身可直接做装饰器，而且注册进某个层级只向上赋予祖先 ABC 身份。但正因为它不做检查，**你必须自己保证该类真的履行了该层数值接口的契约**，否则就是骗过了类型检查把 bug 推迟到运算阶段。注册后该类正常的子类也会继承这份虚拟身份，删除或反注册没有简单公开 API，所以注册操作适合放在集成层模块导入时做一次，别在业务请求处理中反复注册一堆一次性临时类。

**场景 4：做 isinstance 元组混合类型检查的小技巧。** `isinstance` 第二参数元组里可以混放具体类型和 ABC（例如 `(str, numbers.Integral)` 或 `(float, Decimal)`）——实测 `Decimal` 与 `(float, numbers.Real)` 匹配为 False、与 `(float, numbers.Number)` 匹配为 True。当你只想收「内置 float + Decimal」而不想收 `Fraction` 和 `int` 时，直接写 `(float, Decimal)` 比绕 `numbers` ABC 更精确。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import numbers
from decimal import Decimal
from fractions import Fraction


def main():
    checks = {}

    checks['abc_tower_issubclass_chain_integral_rational_real_complex_number_bool'] = (
        issubclass(numbers.Integral, numbers.Rational)
        and issubclass(numbers.Rational, numbers.Real)
        and issubclass(numbers.Real, numbers.Complex)
        and issubclass(numbers.Complex, numbers.Number)
    )

    checks['int_and_bool_are_integral_and_float_is_real_only_not_rational_or_integral_bool'] = (
        isinstance(42, numbers.Integral) is True
        and isinstance(True, numbers.Integral) is True
        and isinstance(1.5, numbers.Real) is True
        and isinstance(1.5, numbers.Rational) is False
        and isinstance(1.5, numbers.Integral) is False
    )

    checks['complex_type_only_complex_int_also_complex_str_and_none_not_number_bool'] = (
        isinstance(1 + 2j, numbers.Complex) is True
        and isinstance(1 + 2j, numbers.Real) is False
        and isinstance(2, numbers.Complex) is True
        and isinstance(2, numbers.Number) is True
        and isinstance('42', numbers.Number) is False
        and isinstance(None, numbers.Number) is False
    )

    checks['fraction_is_rational_and_real_but_unit_denominator_value_not_integral_type_bool'] = (
        isinstance(Fraction(1, 2), numbers.Rational) is True
        and isinstance(Fraction(1, 2), numbers.Real) is True
        and isinstance(Fraction(3, 1), numbers.Integral) is False
        and float(Fraction(3, 1)) == 3.0
    )

    checks['decimal_is_number_root_but_not_real_complex_rational_or_integral_bool'] = (
        isinstance(Decimal('1.5'), numbers.Number) is True
        and isinstance(Decimal('1.5'), numbers.Real) is False
        and isinstance(Decimal('1.5'), numbers.Complex) is False
        and isinstance(Decimal('1.5'), numbers.Rational) is False
        and isinstance(Decimal('1.5'), numbers.Integral) is False
    )

    class DuckInt:
        def __int__(self):
            return 5
    before = isinstance(DuckInt(), numbers.Integral)
    ret_reg = numbers.Integral.register(DuckInt)
    after = isinstance(DuckInt(), numbers.Integral)
    sub_after = issubclass(DuckInt, numbers.Integral)
    checks['duck_int_method_alone_not_integral_until_register_then_isinstance_and_issubclass_true_bool'] = (
        before is False and ret_reg is DuckInt and after is True and sub_after is True
    )

    class IntoInt:
        pass
    numbers.Integral.register(IntoInt)
    obj_i = IntoInt()
    checks['registering_into_integral_implies_rational_real_complex_and_number_membership_bool'] = (
        isinstance(obj_i, numbers.Integral) is True
        and isinstance(obj_i, numbers.Rational) is True
        and isinstance(obj_i, numbers.Real) is True
        and isinstance(obj_i, numbers.Complex) is True
        and isinstance(obj_i, numbers.Number) is True
    )

    class BareNoMethods:
        pass
    numbers.Integral.register(BareNoMethods)
    checks['virtual_register_bypasses_method_presence_and_abstract_instantiation_checks_bool'] = (
        not hasattr(BareNoMethods, '__int__')
        and len(getattr(BareNoMethods, '__abstractmethods__', frozenset())) == 0
        and isinstance(BareNoMethods(), numbers.Integral) is True
    )

    class IncompleteInt(numbers.Integral):
        pass
    inc_err_type, has_abstract_word = '', False
    try:
        IncompleteInt()
    except Exception as exc:
        inc_err_type = type(exc).__name__
        has_abstract_word = 'abstract' in str(exc)
    checks['integral_has_34_abstract_methods_frozenset_and_incomplete_subclass_typeerror_bool'] = (
        len(numbers.Integral.__abstractmethods__) == 34
        and type(numbers.Integral.__abstractmethods__).__name__ == 'frozenset'
        and inc_err_type == 'TypeError' and has_abstract_word
    )

    checks['subclass_direction_not_reversed_for_tower_or_bool_int_bool_relations_bool'] = (
        issubclass(numbers.Real, numbers.Integral) is False
        and issubclass(numbers.Integral, numbers.Real) is True
        and issubclass(bool, int) is True
        and issubclass(int, bool) is False
        and issubclass(bool, numbers.Integral) is True
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
abc_tower_issubclass_chain_integral_rational_real_complex_number_bool=true
int_and_bool_are_integral_and_float_is_real_only_not_rational_or_integral_bool=true
complex_type_only_complex_int_also_complex_str_and_none_not_number_bool=true
fraction_is_rational_and_real_but_unit_denominator_value_not_integral_type_bool=true
decimal_is_number_root_but_not_real_complex_rational_or_integral_bool=true
duck_int_method_alone_not_integral_until_register_then_isinstance_and_issubclass_true_bool=true
registering_into_integral_implies_rational_real_complex_and_number_membership_bool=true
virtual_register_bypasses_method_presence_and_abstract_instantiation_checks_bool=true
integral_has_34_abstract_methods_frozenset_and_incomplete_subclass_typeerror_bool=true
subclass_direction_not_reversed_for_tower_or_bool_int_bool_relations_bool=true
```

![numbers 数值 ABC 类型塔实测：Decimal 不在 Real 下、Fraction 非 Integral、虚拟注册与 34 抽象方法 终端实测输出截图](/images/python-numbers-abc-membership-tower-output.png)

基础脚本共 10 个检查键，全部在 Python 3.13.10 实测输出 `true`（虚拟注册只作用于脚本内部临时定义的局部测试类，进程结束自动销毁，跨沙盒互不影响）。

前三条锁定塔链与内置类型：`abc_tower_issubclass_chain_integral_rational_real_complex_number_bool=true` 验证五层单链逐级 `issubclass` True；`int_and_bool_are_integral_and_float_is_real_only_not_rational_or_integral_bool=true` 同时确认 `42` 与 `True` 都是 `Integral`，而 `1.5` 是 `Real` 但非 `Rational`/`Integral`；`complex_type_only_complex_int_also_complex_str_and_none_not_number_bool=true` 确认复数 `Complex` True 而 `Real` False、整数 `2` 在 `Complex` 与 `Number` 均 True、`'42'` 与 `None` 非 `Number`。

第四、五条覆盖 `Fraction` 与 `Decimal` 特殊归属：`fraction_is_rational_and_real_but_unit_denominator_value_not_integral_type_bool=true` 确认 `Fraction(1,2)` 属 `Rational`/`Real` 而 `Fraction(3,1)`（数值 3.0）仍非 `Integral`；`decimal_is_number_root_but_not_real_complex_rational_or_integral_bool=true` 同时验证 `Decimal('1.5')` 对 `Number` 为 True、对其余四个塔内类（`Real`/`Complex`/`Rational`/`Integral`）全 False。

第六到第八条验证虚拟注册与继承路径的区别：`duck_int_method_alone_not_integral_until_register_then_isinstance_and_issubclass_true_bool=true` 记录注册前 False、`register` 返回原类对象、注册后 `isinstance` 与 `issubclass` 均 True；`registering_into_integral_implies_rational_real_complex_and_number_membership_bool=true` 确认注册进 `Integral` 自动获得全部上层祖先 ABC；`virtual_register_bypasses_method_presence_and_abstract_instantiation_checks_bool=true` 用无任何方法的空类证明虚拟注册不检查方法且实例化不报抽象类错误。

最后两条验证真实继承 ABC 的严格性与方向：`integral_has_34_abstract_methods_frozenset_and_incomplete_subclass_typeerror_bool=true` 精确核对抽象方法集合长度 **34**、类型 `frozenset`、不完整子类实例化抛含 `'abstract'` 的 `TypeError`；`subclass_direction_not_reversed_for_tower_or_bool_int_bool_relations_bool=true` 验证 `issubclass` 不可逆方向与 `bool`/`int` 子类方向。

## 常见报错与排查对照

使用 `numbers` 模块做类型判断时最容易踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `isinstance(x, numbers.Real)` 做「实数类型」检查并期望包含 `Decimal` | 实测 `Decimal` 不在 `Real`（甚至不在 `Complex`）分支，只挂在根 `Number` 下，会被 `Real` 检查直接拒绝 | 若明确要收 Decimal 就写 `isinstance(x, (numbers.Real, Decimal))`；若只收标准浮点与分数就直接用 `numbers.Real` 并在文档写明不含 `Decimal` |
| 改用 `isinstance(x, numbers.Number)` 想收下 Decimal 结果把复数也放进来 | 复数 `complex` 在 `Complex` 也在 `Number` 下，`Number` 包含复数——后续做大小比较 `x < y` 会对复数抛 `TypeError` | 先想清楚函数是否支持复数：不支持复数就不要收根 `Number`，用 `(numbers.Real, Decimal)` 或显式类型元组 |
| 用 `isinstance(n, numbers.Integral)` 校验整数参数却没排除 `bool` | `True`/`False` 是 `int` 子类也是 `Integral` 实例，布尔值会被当成 1/0 静默通过 | 整数参数校验写成 `isinstance(n, numbers.Integral) and not isinstance(n, bool)`，或需要 `operator.index` 语义时用对应索引协议判断 |
| 以为类定义了 `__int__` 或 `__float__` 方法就能被 `numbers` `isinstance` 识别 | `numbers` ABC 不做鸭子类型结构匹配，未继承或未 `register` 的自定义类一律 `isinstance` 为 False | 库作者需显式继承相应数值 ABC 并完整实现抽象方法；第三方类可在集成层用 `register` 注册，但自己保证接口真的实现 |
| 用 `numbers.Integral.register(空壳类)` 绕过测试里的类型检查 | `register` 完全不检查方法实现，返回 True 的 `isinstance` 会掩盖该类根本没实现数值运算的事实 | 只对确认实现了对应运算协议的第三方成熟类型使用 `register`；自己写的数值类直接继承 ABC 让 34 个抽象方法替你把关 |
| 以为把类注册进 `Integral` 或 `Complex` 也会连带兄弟/子分支全部 True | 虚拟注册只沿「向上到根 Number」的祖先链生效，不会向下（到 Integral）或横向（Complex 到 Real）扩散 | 按函数实际需要的语义层级选最贴近的 ABC 注册；需要多种分支身份时分别确认各 ABC 的 `isinstance` 结果 |

## 进阶验证：中层 `Rational` 与分支 `Complex` 注册的精确边界、装饰器用法、`issubclass` 矩阵与虚拟继承传递

进阶脚本通过 10 个独立检查把「向上祖先传递、不向下不横向」的虚拟注册几何关系、`issubclass` 与 `isinstance` 一致性、装饰器返回值契约和继承传递性逐一验证。10 行输出全部为 `true`。

```python
import numbers
from decimal import Decimal
from fractions import Fraction


def main():
    checks = {}

    class FloatLike:
        def __float__(self):
            return 1.5
    checks['float_dunder_method_alone_does_not_grant_real_or_complex_membership_bool'] = (
        isinstance(FloatLike(), numbers.Real) is False
        and isinstance(FloatLike(), numbers.Complex) is False
    )

    checks['decimal_issubclass_directly_number_but_never_real_or_complex_branch_bool'] = (
        issubclass(Decimal, numbers.Number) is True
        and issubclass(Decimal, numbers.Real) is False
        and issubclass(Decimal, numbers.Complex) is False
        and issubclass(Decimal, numbers.Integral) is False
    )

    checks['fraction_issubclass_rational_real_true_integral_false_multiple_denoms_bool'] = (
        issubclass(Fraction, numbers.Rational) is True
        and issubclass(Fraction, numbers.Real) is True
        and issubclass(Fraction, numbers.Integral) is False
        and isinstance(Fraction(5, 1), numbers.Rational) is True
        and isinstance(Fraction(5, 1), numbers.Integral) is False
    )

    checks['builtin_numeric_issubclass_matrix_int_float_complex_bool'] = (
        issubclass(int, numbers.Integral) is True
        and issubclass(float, numbers.Real) is True
        and issubclass(float, numbers.Rational) is False
        and issubclass(complex, numbers.Complex) is True
        and issubclass(complex, numbers.Real) is False
        and issubclass(int, numbers.Complex) is True
    )

    class RatOnly:
        pass
    pre_rat = issubclass(RatOnly, numbers.Rational)
    numbers.Rational.register(RatOnly)
    ro = RatOnly()
    checks['registering_into_middle_rational_grants_ancestors_but_not_child_integral_bool'] = (
        pre_rat is False
        and isinstance(ro, numbers.Rational) is True
        and isinstance(ro, numbers.Real) is True
        and isinstance(ro, numbers.Complex) is True
        and isinstance(ro, numbers.Number) is True
        and isinstance(ro, numbers.Integral) is False
    )

    @numbers.Real.register
    class DecoratedReal:
        pass
    checks['numbers_abc_register_usable_as_class_decorator_returning_class_bool'] = (
        isinstance(DecoratedReal(), numbers.Real) is True
        and DecoratedReal.__name__ == 'DecoratedReal'
        and isinstance(DecoratedReal(), numbers.Complex) is True
        and isinstance(DecoratedReal(), numbers.Rational) is False
    )

    class ComplexOnly:
        pass
    numbers.Complex.register(ComplexOnly)
    co = ComplexOnly()
    checks['register_into_complex_grants_number_but_not_sibling_real_or_rational_bool'] = (
        isinstance(co, numbers.Complex) is True
        and isinstance(co, numbers.Number) is True
        and isinstance(co, numbers.Real) is False
        and isinstance(co, numbers.Rational) is False
    )

    checks['isinstance_second_arg_tuple_mixing_abc_and_concrete_types_works_bool'] = (
        isinstance(3, (str, numbers.Integral)) is True
        and isinstance('a', (str, numbers.Integral)) is True
        and isinstance(Decimal('2'), (float, numbers.Real)) is False
        and isinstance(Decimal('2'), (float, numbers.Number)) is True
    )

    checks['integral_abstractmethods_frozenset_contains_expected_method_names_bool'] = (
        '__int__' in numbers.Integral.__abstractmethods__
        and '__index__' not in numbers.Integral.__abstractmethods__
        and isinstance(numbers.Integral.__abstractmethods__, frozenset)
    )

    class BaseVirtual:
        pass
    numbers.Integral.register(BaseVirtual)
    class DerivedFromVirtual(BaseVirtual):
        pass
    checks['normal_subclass_of_virtually_registered_class_inherits_abc_membership_bool'] = (
        isinstance(DerivedFromVirtual(), numbers.Integral) is True
        and issubclass(DerivedFromVirtual, numbers.Integral) is True
        and isinstance(DerivedFromVirtual(), numbers.Number) is True
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
float_dunder_method_alone_does_not_grant_real_or_complex_membership_bool=true
decimal_issubclass_directly_number_but_never_real_or_complex_branch_bool=true
fraction_issubclass_rational_real_true_integral_false_multiple_denoms_bool=true
builtin_numeric_issubclass_matrix_int_float_complex_bool=true
registering_into_middle_rational_grants_ancestors_but_not_child_integral_bool=true
numbers_abc_register_usable_as_class_decorator_returning_class_bool=true
register_into_complex_grants_number_but_not_sibling_real_or_rational_bool=true
isinstance_second_arg_tuple_mixing_abc_and_concrete_types_works_bool=true
integral_abstractmethods_frozenset_contains_expected_method_names_bool=true
normal_subclass_of_virtually_registered_class_inherits_abc_membership_bool=true
```

前四条做类型层级交叉核对：`float_dunder_method_alone_does_not_grant_real_or_complex_membership_bool=true` 与 basic 的 `__int__` 对照，证明 `__float__` 同样不触发鸭子类型归属；`decimal_issubclass_directly_number_but_never_real_or_complex_branch_bool=true` 用 `issubclass` 直接验证 `Decimal` 是 `Number` 子类而对 `Real`/`Complex`/`Integral` 均 False；`fraction_issubclass_rational_real_true_integral_false_multiple_denoms_bool=true` 核对 `Fraction` 类级 `issubclass` 和分母为 1 实例的 `isinstance` 归属；`builtin_numeric_issubclass_matrix_int_float_complex_bool=true` 给出 `int`、`float`、`complex` 三者对 6 种 `issubclass` 组合的精确矩阵（含 `int` 是 `Complex` 子类这一常被忽略的点）。

第五到第七条用三种不同位置的虚拟注册把「塔的方向性」彻底画清：`registering_into_middle_rational_grants_ancestors_but_not_child_integral_bool=true` 把类注册进中间层 `Rational`，实例对 `Rational`/`Real`/`Complex`/`Number` 全 True 但对子层 `Integral` 为 False；`numbers_abc_register_usable_as_class_decorator_returning_class_bool=true` 用 `@numbers.Real.register` 装饰器语法验证类名保持 `'DecoratedReal'`、对 `Real` 和 `Complex` True 而对 `Rational` False（因为 Real 不在 Rational 下方）；`register_into_complex_grants_number_but_not_sibling_real_or_rational_bool=true` 把类注册进 `Complex` 分支，验证对 `Complex`/`Number` True 而兄弟分支 `Real`/`Rational` False。

最后三条看组合判断与继承传播：`isinstance_second_arg_tuple_mixing_abc_and_concrete_types_works_bool=true` 验证 `isinstance` 第二参数元组混写 ABC 与普通类正常短路匹配，`Decimal` 在 `(float, numbers.Real)` 下 False、在 `(float, numbers.Number)` 下 True；`integral_abstractmethods_frozenset_contains_expected_method_names_bool=true` 精确验证 `'__int__'` 在 34 个抽象方法 frozenset 中而 `'__index__'` 不在其中（它是具体默认方法）；`normal_subclass_of_virtually_registered_class_inherits_abc_membership_bool=true` 验证先虚拟注册父类 `BaseVirtual` 进 `Integral`，再由普通 `class Derived(BaseVirtual)` 继承后，子类实例 `isinstance` 和类 `issubclass` 对 `Integral` 与 `Number` 均为 True（虚拟注册关系沿普通继承链向下遗传）。

## 注意事项与适用边界

- 不同 Python 版本间个别类型的注册关系或抽象方法集可能微调（本文数值如 34 个抽象方法对应 Python 3.13.10）；业务代码不应硬编码 `len(__abstractmethods__)`，该数字只用于本机验证展示 ABC 严格继承与虚拟注册的区别。
- 通过 `numbers` ABC 判断类型只是静态类型归属判断，并不代表实例数值本身是有限合法的（例如 `float('nan')`、`float('inf')` 都是 `numbers.Real` 实例！需要做 NaN/Inf 业务校验请用 `math.isfinite` 单独检查）。
- 混合不同数值类型做算术时要注意 Python 运算规则差异：`Decimal` 不能直接与 `float` 或 `Fraction` 做加减（会抛 `TypeError`），即使它们一起出现在 `isinstance` 允许的元组里——混收多种数值类型时函数内部应先显式转换成统一目标数值类型。
- 第三方库（如 numpy 的标量类型）在 `numbers` ABC 中的注册情况由该库自身决定且可能随版本变化，涉及特定第三方数值类型时以目标环境实测 `isinstance` 结果为准。

