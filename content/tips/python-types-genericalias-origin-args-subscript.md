---
title: types.GenericAlias 参数替换、下标个数校验与运行时调用陷阱
slug: python-types-genericalias-origin-args-subscript
summary: GenericAlias 下标按去重后的自由参数个数替换，构造宽松但禁 isinstance、调用不校验元素类型。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-21'
publishedAt: '2026-08-21'
tags:
- python
- types
- generics
---

本篇聚焦 Python 标准库 types 模块中 GenericAlias（如 list[int]、dict[str, T] 这类参数化泛型别名在运行时的真实类型）的三核心属性、显式构造器的宽松规则、下标替换自由 TypeVar 的精确计数语义，以及禁做 isinstance 却能直接调用构造对象的行为反差。

先划清主题边界：types.UnionType 联合类型以及 typing.get_origin、typing.get_args 的通用用法已有 python-typing-runtime-behavior 专文覆盖，python-typing-typeguard-typeis-self 也涉及这些读取函数，因此本篇 100% 围绕 types.GenericAlias 展开，不展开 PEP 604 联合运算或联合去重规则。get_origin 与 get_args 至多一句带过：它们也能读取参数化信息，但 GenericAlias 自身直接暴露 __origin__、__args__ 与 __parameters__ 属性，理解这三者分工更关键。全篇对联合类型只做两处最小对照：联合对象没有 __origin__ 属性而 GenericAlias 有；参数化泛型别名可作为联合对象 __args__ 里的成员元素。

第一块基石是类型身份：type(list[int]) 是 types.GenericAlias，isinstance(ga, types.GenericAlias) 为 True，但 isinstance(ga, type) 为 False——它不是普通类对象，而是记录「哪个 origin 套了哪些类型参数」的描述对象。三个属性分工明确：__origin__ 指向底层原始对象（用 is 比较身份，如 list）；__args__ 是照写顺序保存的完整参数槽位元组（dict[T, T] 里长度为 2）；__parameters__ 是收集出的未绑定自由 TypeVar 元组，按首次出现顺序去重。内置类别名 repr(list[int]) 精确为 list[int]；含自由参数时 Python 3.13 的 TypeVar repr 带波浪号，形如 ~T。

串起这套机制的金钥匙是：下标实参个数由 len(__parameters__) 决定而非 len(__args__)，替换时把同一自由变量在 __args__ 里的所有出现位置一次换掉。与之配套的是「构造宽松、下标严卡个数、调用直接转发」三层反差规则：types.GenericAlias 构造器几乎不校验 origin 和 args 合法性（origin 传整数 123 也能造出 123[int]）；但执行下标严格核对实参个数，多一个少一个都抛 TypeError，无自由参数的具体别名再下标也抛 TypeError。运行时把 list[int] 传给 isinstance 或 issubclass 立刻抛 TypeError，可当函数调用 `list[int]([1, 2])` 却返回普通 list，而且完全不检查元素类型。

## 操作与核心参数

核心代码演示类型身份与三属性、构造器非元组自动包元组、origin 传 123 的宽松构造、dict[str, T] 替换与原对象不变、dict[T, T] 的 __args__ 长度 2 而 __parameters__ 长度 1 的去重对比、下标少参多参与具体别名重下标及 isinstance 的 TypeError 分支，以及 list[int] 调用放进字符串列表也不报错的转发特性。输出全部为固定 ASCII 短行，跨多次运行完全一致。

```python
import types
import typing

T = typing.TypeVar('T')
U = typing.TypeVar('U')
ga = list[int]
print('type_is_generic_alias:', type(ga) is types.GenericAlias, 'is_not_type:', not isinstance(ga, type))
print('origin_is_list:', ga.__origin__ is list, 'args:', repr(ga.__args__), 'params_empty:', ga.__parameters__ == ())
print('repr_eq_str:', str(ga) == repr(ga) and repr(ga) == 'list[int]')
print('explicit_ctor_non_tuple_arg:', repr(types.GenericAlias(list, int)) == 'list[int]')
print('lenient_non_type_origin_repr:', repr(types.GenericAlias(123, (int,))))
gen = types.GenericAlias(dict, (str, T))
print('gen_substitute_eq:', gen[int] == dict[str, int], 'orig_unchanged:', gen.__parameters__ == (T,))
g_dup = types.GenericAlias(dict, (T, T))
print('dup_args_vs_params_len:', len(g_dup.__args__), len(g_dup.__parameters__))
print('dup_one_arg_subscript:', repr(g_dup[int]))
two = types.GenericAlias(tuple, (T, U))
for label, fn in (
    ('two_few_args', lambda: two[int]),
    ('two_many_args', lambda: two[int, str, float]),
    ('concrete_resubscript', lambda: list[int][str]),
    ('isinstance_ga', lambda: isinstance([], list[int])),
):
    try:
        fn()
        print(label + ': no_error')
    except TypeError:
        print(label + ': TypeError')
made = list[int](['x'])
print('call_forwards_origin_ignores_types:', type(made) is list and made == ['x'])
```

| 属性 / 操作 / 构造方式 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `__origin__` 属性 | 底层被参数化的原始类或对象（如 list、dict） | 身份比较 is list 为 True；显式构造传非类对象（如整数 123）也原样保留为 origin |
| `__args__` 参数槽位元组 | 完整按书写位置保存的全部类型实参元组，包含重复变量 | dict[T, T] 中长度为 2；构造器收到非元组第二参时自动包装成长度 1 的元组 |
| `__parameters__` 自由变量 | 收集参数树中尚未绑定的自由 TypeVar，去重并按首现排序 | list[int] 为空元组 ()；dict[T, T] 中长度为 1；元素 TypeVar 在 3.13 的 repr 形如 ~T |
| 显式构造 `GenericAlias(o, a)` | 把 origin 与 args 包装成 GenericAlias 实例 | 不校验 origin 类型与参数个数合法性；123 作 origin 可得 repr 为 123[int] 的实例 |
| 下标替换 `alias[type_args]` | 按 __parameters__ 的位置映射替换自由 TypeVar | 实参个数必须恰好等于 __parameters__ 长度；不支持少参部分应用，多余实参也抛 TypeError |
| 无自由参数别名再下标 | 对已填满参数的 GenericAlias（如 list[int]）再执行 [] | 抛 TypeError，消息形如 list[int] is not a generic class，与原类是否内置无关 |
| 调用构造与 isinstance 检查 | callable 转发 origin 构造；isinstance 类型检查第二参 | `list[int](...)` 返回普通 list 且忽略元素类型；isinstance 或 issubclass 传别名直接抛 TypeError |

## 开发注解驱动分派注册表与泛型工具函数时的边界处理

设想你在实现一个按类型注解注册处理器的轻量框架：业务方把处理 list[int] 和 dict[str, int] 的函数注册为注解键对应的处理器，框架按注解查找处理器，并在内部工具里给含自由变量的泛型模板填充实参。团队最初踩了三个坑：有人把注解转成字符串 "list[int]" 当字典键，遇到嵌套或空格格式差异就匹配失败；有人直接拿 list[int] 做 isinstance 校验数据，运行期立刻抛 TypeError；还有人在泛型工厂里对模板做部分下标，以为传一个实参可以先填第一个参数，遇到 dict[T, T] 这种重复参数模板时彻底算错该传的个数。

规范落地分四步。第一步注册键直接用 GenericAlias 对象：实测两个独立写出的 list[int] 用 == 相等且哈希相等，把 list[int] 与 dict[str, int] 作字典键后能用新写的同结构字面量查回；读参数个数时分清 __args__（全部槽位）与 __parameters__（待填自由变量）。第二步写模板替换器时先取 params = alias.__parameters__，核对传入的类型实参元组长度恰好等于 len(params) 再执行下标；若 __parameters__ 是空元组，说明已完全参数化，直接当作具体类型别名使用而不再下标。第三步处理部分填充需求：实测 GenericAlias 不支持一次只填部分当前自由参数（两个自由参数传 1 个直接抛 TypeError），必须一次给齐当前全部自由参数；若确实想保留一个占位变量继续传递，可以像实测验证的那样用另一个自由 TypeVar 作实参（如 gen[U]），结果别名会带新的自由参数 U，之后再填具体类型与一次填到底等价。

第四步把类型描述与值校验彻底分开：不要用 isinstance(data, list[int]) 校验入参，先用 isinstance(data, list)（普通 list 合法返回 True）判断外层容器，再用 all(isinstance(x, int) for x in data) 这类显式逻辑检查元素。若框架想按注解构造空容器或包装实例，可以利用 GenericAlias 的可调用性，但必须在接口契约里写明 `list[int](items)` 只是调用底层 list 构造器、忽略类型标注——实测传入字符串列表原样返回字符串列表，绝不能把它当成带元素过滤的校验器。预期结果是注册查找稳定、模板实参个数错误在入口暴露、运行期不再误抛 parameterized generic 异常，也不会让未经检查的数据借别名调用混进系统。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import types
import typing

T = typing.TypeVar('T')
U = typing.TypeVar('U')


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def capture_err(fn):
    try:
        fn()
    except Exception as e:
        return (type(e).__name__, str(e))
    return None


def check_type_identity_and_origin():
    ga = list[int]
    return (
        type(ga) is types.GenericAlias
        and isinstance(ga, types.GenericAlias)
        and not isinstance(ga, type)
        and types.GenericAlias.__module__ == 'types'
        and types.GenericAlias.__name__ == 'GenericAlias'
        and ga.__origin__ is list
        and type(ga.__args__) is tuple and ga.__args__ == (int,)
        and ga.__parameters__ == ()
    )


def check_repr_and_equality():
    handlers = {}
    handlers[list[int]] = 'ints_handler'
    handlers[dict[str, int]] = 'dict_handler'
    return (
        repr(list[int]) == 'list[int]'
        and repr(dict[str, int]) == 'dict[str, int]'
        and str(list[int]) == repr(list[int])
        and list[int] == list[int]
        and hash(list[int]) == hash(list[int])
        and list[int] != list[str]
        and repr(list[dict[str, int]]) == 'list[dict[str, int]]'
        and len({list[int], list[int], list[str]}) == 2
        and handlers[list[int]] == 'ints_handler'
        and handlers[dict[str, int]] == 'dict_handler'
    )


def check_ctor_lenient_wrapping():
    g_tuple = types.GenericAlias(list, (int,))
    g_single = types.GenericAlias(list, int)
    return (
        repr(g_tuple) == 'list[int]'
        and repr(g_single) == 'list[int]'
        and type(g_single.__args__) is tuple
        and g_single.__args__ == (int,)
        and g_single == g_tuple
        and g_single.__origin__ is list
    )


def check_ctor_origin_not_validated():
    g1 = types.GenericAlias(123, (int,))
    g2 = types.GenericAlias(123, int)
    g_arity = types.GenericAlias(list, (int, str))
    return (
        repr(g1) == '123[int]' and repr(g2) == '123[int]'
        and type(g1.__origin__) is int and g1.__origin__ == 123
        and g1 == g2
        and repr(g_arity) == 'list[int, str]'
        and g_arity.__origin__ is list and g_arity.__parameters__ == ()
    )


def check_origin_args_params_roles():
    gen = types.GenericAlias(dict, (str, T))
    return (
        gen.__origin__ is dict
        and type(gen.__args__) is tuple and len(gen.__args__) == 2
        and gen.__args__[0] is str and gen.__args__[1] is T
        and type(gen.__parameters__) is tuple and len(gen.__parameters__) == 1
        and gen.__parameters__[0] is T
        and tuple(p.__name__ for p in gen.__parameters__) == ('T',)
        and repr(T) == '~T'
        and repr(gen) == 'dict[str, ~T]'
    )


def check_subscript_substitutes_free_var():
    gen = types.GenericAlias(dict, (str, T))
    sub = gen[int]
    return (
        sub == dict[str, int]
        and type(sub) is types.GenericAlias
        and sub is not gen
        and sub.__origin__ is dict
        and sub.__parameters__ == ()
        and sub.__args__ == (str, int)
        and tuple(p.__name__ for p in gen.__parameters__) == ('T',)
        and gen.__args__[1] is T
    )


def check_duplicate_typevar_dedup():
    g_dup = types.GenericAlias(dict, (T, T))
    e_many = capture_err(lambda: g_dup[str, int])
    return (
        len(g_dup.__args__) == 2
        and len(g_dup.__parameters__) == 1
        and tuple(p.__name__ for p in g_dup.__parameters__) == ('T',)
        and repr(g_dup) == 'dict[~T, ~T]'
        and g_dup[int] == dict[int, int]
        and g_dup[str] == dict[str, str]
        and e_many == ('TypeError', 'Too many arguments for dict[~T, ~T]; actual 2, expected 1')
    )


def check_subscript_arity_strict():
    two = types.GenericAlias(tuple, (T, U))
    e_few = capture_err(lambda: two[int])
    e_many = capture_err(lambda: two[int, str, float])
    e_tup = capture_err(lambda: two[(int,)])
    e_done = capture_err(lambda: list[int][str])
    return (
        two.__origin__ is tuple and two[str, int] == tuple[str, int]
        and e_few == ('TypeError', 'Too few arguments for tuple[~T, ~U]; actual 1, expected at least 2')
        and e_many == ('TypeError', 'Too many arguments for tuple[~T, ~U]; actual 3, expected 2')
        and e_tup is not None and e_tup[0] == 'TypeError'
        and e_done == ('TypeError', 'list[int] is not a generic class')
    )


def check_isinstance_issubclass_forbidden():
    e_inst = capture_err(lambda: isinstance([], list[int]))
    e_sub = capture_err(lambda: issubclass(list, list[int]))
    return (
        e_inst == ('TypeError', 'isinstance() argument 2 cannot be a parameterized generic')
        and e_sub == ('TypeError', 'issubclass() argument 2 cannot be a parameterized generic')
        and list[int].__parameters__ == ()
        and isinstance([], list) is True
        and issubclass(list, object) is True
        and callable(list[int]) is True
    )


def check_call_forwards_to_origin_no_check():
    v = list[int]([1, 2])
    vs = list[int](['not_an_int'])
    vd = dict[str, int](a=1)
    return (
        callable(list[int]) is True
        and type(v) is list and v == [1, 2]
        and vs == ['not_an_int']
        and list[int]() == []
        and vd == {'a': 1} and type(vd) is dict
        and type(list[int]) is types.GenericAlias
    )


results = [
    ('type_identity_and_origin_ok', run_check(check_type_identity_and_origin)),
    ('repr_and_equality_ok', run_check(check_repr_and_equality)),
    ('ctor_lenient_wrapping_ok', run_check(check_ctor_lenient_wrapping)),
    ('ctor_origin_not_validated_ok', run_check(check_ctor_origin_not_validated)),
    ('origin_args_params_roles_ok', run_check(check_origin_args_params_roles)),
    ('subscript_substitutes_free_var_ok', run_check(check_subscript_substitutes_free_var)),
    ('duplicate_typevar_dedup_ok', run_check(check_duplicate_typevar_dedup)),
    ('subscript_arity_strict_ok', run_check(check_subscript_arity_strict)),
    ('isinstance_issubclass_forbidden_ok', run_check(check_isinstance_issubclass_forbidden)),
    ('call_forwards_to_origin_no_check_ok', run_check(check_call_forwards_to_origin_no_check)),
]
assert len(results) == 10 and len({k for k, _ in results}) == 10
assert all(v is True for _, v in results), [k for k, v in results if not v]
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
type_identity_and_origin_ok=true
repr_and_equality_ok=true
ctor_lenient_wrapping_ok=true
ctor_origin_not_validated_ok=true
origin_args_params_roles_ok=true
subscript_substitutes_free_var_ok=true
duplicate_typevar_dedup_ok=true
subscript_arity_strict_ok=true
isinstance_issubclass_forbidden_ok=true
call_forwards_to_origin_no_check_ok=true
```

![types.GenericAlias 参数替换、下标个数校验与运行时调用陷阱 终端实测输出截图](/images/python-types-genericalias-origin-args-subscript-output.png)

第 1 行 `type_identity_and_origin_ok=true` 验证 type(list[int]) is types.GenericAlias、isinstance 为 True 而 not isinstance(ga, type) 为 True——参数化别名不是普通类对象；__origin__ is list、__args__ 为元组 (int,)、__parameters__ 为空元组 ()。 第 2 行 `repr_and_equality_ok=true` 核对 repr(list[int]) 精确为 list[int]、dict[str, int] 的 repr 精确为 dict[str, int]、str 与 repr 相同、list[int] 相等且哈希值相等、与 list[str] 不等；set 去重后长度为 2，作字典键也能存取回对应值，全程不打印哈希整数。 第 3 行 `ctor_lenient_wrapping_ok=true` 对比 types.GenericAlias(list, (int,)) 与第二参直接传单个 int 的两种调用：结果 == 相等、repr 都是 list[int]，非元组第二参被自动包装成单元素元组 (int,)，type(g_single.__args__) is tuple 且 g_single.__origin__ is list，说明构造器在保存前统一把实参收敛成元组容器。

第 4 行 `ctor_origin_not_validated_ok=true` 把普通整数 123 当 origin 传入（第二参分别传元组 (int,) 与裸 int）也成功且两者 == 相等，得到 __origin__ 类型为 int、值等于 123、repr 精确为 123[int] 的对象；list 配两个参数也造出 repr 为 list[int, str]、__parameters__ 为空的实例——构造阶段只保存结构，不校验 origin 是不是类，也不校验参数个数是否匹配泛型定义。 第 5 行 `origin_args_params_roles_ok=true` 在 gen = types.GenericAlias(dict, (str, T)) 上核对分工：__origin__ is dict，__args__ 长 2 且分别为 str、T，__parameters__ 长 1 且元素 is T；并断言 Python 3.13 下 repr(T) 为 ~T、repr(gen) 为 dict[str, ~T]。

第 6 行 `subscript_substitutes_free_var_ok=true` 验证 gen[int] == dict[str, int]、结果 type 仍是 GenericAlias 但 sub is not gen，新对象 __origin__ is dict 且 __parameters__ 为 ()，原 gen 仍保留自由参数 T 与 __args__ 原值——替换返回新对象不改原模板。 第 7 行 `duplicate_typevar_dedup_ok=true` 是核心考点：g_dup 为 dict 套 (T, T)，__args__ 长 2 而 __parameters__ 长 1，repr 精确为 dict[~T, ~T]；g_dup[int] 传 1 个实参即得 dict[int, int]，传 2 个实参抛消息精确为 Too many arguments for dict[~T, ~T]; actual 2, expected 1 的 TypeError。 第 8 行 `subscript_arity_strict_ok=true` 在 two = types.GenericAlias(tuple, (T, U)) 上验证：two[str, int] == tuple[str, int]；two[int] 抛 TypeError 且消息精确为 Too few arguments for tuple[~T, ~U]; actual 1, expected at least 2，传 3 个实参消息含 actual 3, expected 2，two[(int,)] 因键元组长 1 也只算 1 个实参抛 TypeError；list[int][str] 抛消息精确为 list[int] is not a generic class 的 TypeError。

第 9 行 `isinstance_issubclass_forbidden_ok=true` 断言 isinstance([], list[int]) 抛消息为 isinstance() argument 2 cannot be a parameterized generic 的 TypeError，issubclass 同样抛对应消息；即使 __parameters__ 为空也拒绝，而未参数化的 list 作参数均返回 True，callable(list[int]) 为 True。 第 10 行 `call_forwards_to_origin_no_check_ok=true` 验证调用转发：`list[int]([1, 2])` 返回 type 精确为 list 的普通列表且值相等；传入含 not_an_int 字符串的单元素列表后原样返回相等结果不报错；无参 `list[int]()` 返回空列表 []；带关键字参数 `dict[str, int](a=1)` 返回包含键 a 值为 1 的普通字典——__call__ 把位置与关键字参数交给 __origin__ 构造，完全忽略 __args__ 里的类型标注。

## 常见报错与排查对照

下面这张排查表覆盖 GenericAlias 在构造、下标替换、运行时类型检查与直接实例化调用四条路径上的典型 TypeError 和结构误判，第一列保留本机实测的精确错误消息或结构现象。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: list[int] is not a generic class | 对已参数化、__parameters__ 为空元组的别名继续下标取参数 | 下标前先判断 alias.__parameters__ 是否非空；已具体化的别名直接作为类型注解值使用 |
| TypeError: Too few arguments for ... actual 1 | 自由参数有 2 个却只下标传 1 个实参，或给元组键计数不足 | 按 len(__parameters__) 备齐全部当前自由实参一次传入，不要尝试部分下标偏应用 |
| TypeError: Too many arguments for dict[~T, ~T] | 键值用了同一个 TypeVar 去重后只剩 1 个自由参数，却传了 2 个实参 | 用 len(__parameters__) 而不是 len(__args__) 计算需要接收的外部类型实参个数 |
| TypeError: argument 2 cannot be a parameterized generic | 把 list[int] 等 GenericAlias 直接传给 isinstance 或 issubclass 第二参 | 先拆 __origin__ 用普通类做外层类型判断，元素类型再用显式循环逻辑自行校验 |
| 字典键查不到预期的泛型别名处理器 | 把类型注解转成字符串做键，或混用了不同结构的类型描述对象 | 直接用 GenericAlias 对象作字典键（实测相等且哈希一致），并用 == 做结构比较 |
| 以为 `list[int](data)` 会过滤掉非整数元素 | 把 GenericAlias.__call__ 误当成带运行时类型校验的工厂函数 | 记住调用只是转发给 __origin__ 构造；需要纯净数据时在调用前后写显式元素校验 |
| repr 与预期相差模块名前缀或波浪号 | 对用户自定义类或 TypeVar 的 repr 格式凭内置类印象硬编码比对 | 内置类 repr 形如 list[int]，用户类带模块与限定名前缀，3.13 TypeVar 带 ~ 前缀；比较优先用 == 或 is |

## 嵌套自由参数收集、元组下标键展开与拷贝同一性

进阶脚本深入验证 GenericAlias 的结构树性质与更隐蔽的语法细节：嵌套在内部 GenericAlias 深处的自由 TypeVar 如何被外层收集去重、显式元组下标键与逗号下标键何时等价、非类型 origin 模板替换后的变化、用户类 origin 的 repr 模块前缀、深拷贝后 TypeVar 身份保持，以及 PEP 585 语法糖与显式构造器的结构等价性。

```python
import copy
import types
import typing

T = typing.TypeVar('T')
U = typing.TypeVar('U')


class Box:
    def __init__(self, x=0, *, tag='none'):
        self.x = x
        self.tag = tag


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def capture_err(fn):
    try:
        fn()
    except Exception as e:
        return (type(e).__name__, str(e))
    return None


def check_nested_tree_structure():
    nested = list[dict[str, int]]
    inner = nested.__args__[0]
    outer_p = types.GenericAlias(dict, (types.GenericAlias(list, (T,)), str)).__parameters__
    deep_p = types.GenericAlias(
        dict, (types.GenericAlias(list, (types.GenericAlias(set, (T,)),)),)
    ).__parameters__
    return (
        repr(nested) == 'list[dict[str, int]]'
        and nested.__origin__ is list
        and type(inner) is types.GenericAlias
        and inner.__origin__ is dict
        and inner.__args__[0] is str and inner.__args__[1] is int
        and nested.__parameters__ == ()
        and len(outer_p) == 1 and outer_p[0] is T
        and len(deep_p) == 1 and deep_p[0] is T
    )


def check_param_order_first_seen_dedup():
    p1 = types.GenericAlias(dict, (U, T, U)).__parameters__
    g = types.GenericAlias(dict, (T, U, T))
    sub = g[int, str]
    return (
        tuple(p.__name__ for p in p1) == ('U', 'T')
        and p1[0] is U and p1[1] is T
        and len(g.__args__) == 3 and len(g.__parameters__) == 2
        and tuple(p.__name__ for p in g.__parameters__) == ('T', 'U')
        and sub.__args__ == (int, str, int)
        and sub == types.GenericAlias(dict, (int, str, int))
    )


def check_lenient_ctor_deep_subscript():
    g123 = types.GenericAlias(123, (T,))
    s = g123[str]
    g123_done = types.GenericAlias(123, (int,))
    gb = types.GenericAlias(Box, (int,))
    b = gb(5)
    expected_box_repr = f'{Box.__module__}.{Box.__qualname__}[int]'
    return (
        repr(s) == '123[str]' and s.__origin__ == 123 and type(s) is types.GenericAlias
        and s.__parameters__ == ()
        and capture_err(lambda: g123_done[str]) == ('TypeError', '123[int] is not a generic class')
        and expected_box_repr == '__main__.Box[int]'
        and repr(gb) == expected_box_repr and type(b) is Box and b.x == 5
    )


def check_nested_free_typevar_subscript():
    outer = types.GenericAlias(dict, (types.GenericAlias(list, (T,)), str))
    sub = outer[int]
    three = types.GenericAlias(dict, (T, types.GenericAlias(list, (T,)), T))
    s3 = three[str]
    expected_mid = types.GenericAlias(list, (str,))
    return (
        three.__parameters__ == (T,)
        and sub == types.GenericAlias(dict, (list[int], str))
        and type(sub.__args__[0]) is types.GenericAlias
        and sub.__args__[0].__origin__ is list and sub.__args__[0].__args__ == (int,)
        and len(three.__args__) == 3 and len(three.__parameters__) == 1
        and s3.__args__[0] is str and s3.__args__[2] is str
        and s3.__args__[1] == expected_mid and type(s3.__args__[1]) is types.GenericAlias
    )


def check_subscript_key_tuple_rules():
    one = types.GenericAlias(list, (T,))
    two = types.GenericAlias(tuple, (T, U))
    lst_sub = one[[int]]
    e_one_two = capture_err(lambda: one[(int, str)])
    return (
        one[int] == one[(int,)] == one[int,] == list[int]
        and two[int, str] == two[(int, str)] == tuple[int, str]
        and capture_err(lambda: two[(int,)]) is not None
        and capture_err(lambda: two[(int,)])[0] == 'TypeError'
        and e_one_two == ('TypeError', 'Too many arguments for list[~T]; actual 2, expected 1')
        and lst_sub.__args__ == ([int],) and lst_sub.__args__[0] == [int]
        and repr(lst_sub) == 'list[[int]]'
    )


def check_callable_origin_forwarding():
    gb = types.GenericAlias(Box, (int,))
    g_weird = types.GenericAlias(Box, ('weird_arg',))
    b1 = gb(5, tag='ok')
    b2 = gb()
    b3 = g_weird(9)
    g_list_odd = types.GenericAlias(list, (123,))
    v_odd = g_list_odd([7])
    return (
        type(b1) is Box and b1.x == 5 and b1.tag == 'ok'
        and type(b2) is Box and b2.x == 0 and b2.tag == 'none'
        and type(b3) is Box and b3.x == 9
        and v_odd == [7] and type(v_odd) is list
        and g_list_odd.__args__ == (123,)
    )


def check_union_member_attr_contrast():
    ga = list[int]
    u = int | str
    mix = list[int] | str
    return (
        type(u) is types.UnionType
        and not hasattr(u, '__origin__')
        and hasattr(ga, '__origin__')
        and type((list[int] | str).__args__[0]) is types.GenericAlias
        and mix.__args__[0] == ga
    )


def check_immutable_copy_semantics():
    gen = types.GenericAlias(dict, (str, T))
    c1 = copy.copy(gen)
    c2 = copy.deepcopy(gen)
    s1 = gen[int]
    s2 = gen[str]
    return (
        c1 == gen and c2 == gen
        and type(c2) is types.GenericAlias
        and c1 is not gen and c2 is not gen
        and c2.__parameters__[0] is T
        and s1 == dict[str, int] and s2 == dict[str, str]
        and s1 != s2 and gen.__args__[1] is T and gen.__parameters__ == (T,)
    )


def check_sugar_subscript_and_lenient_call():
    g_dup_syntax = dict[T, T]
    sub_dup = g_dup_syntax[int]
    arity_alias = list[int, str]
    v_arity = arity_alias([1, 2])
    return (
        len(g_dup_syntax.__args__) == 2 and len(g_dup_syntax.__parameters__) == 1
        and sub_dup == dict[int, int] and sub_dup.__args__ == (int, int)
        and list[T][int] == list[int]
        and type(arity_alias) is types.GenericAlias and arity_alias.__parameters__ == ()
        and v_arity == [1, 2] and type(v_arity) is list
    )


def check_sugar_matches_ctor():
    return (
        dict[T, T] == types.GenericAlias(dict, (T, T))
        and dict[str, T] == types.GenericAlias(dict, (str, T))
        and list[T] == types.GenericAlias(list, (T,))
        and type(dict[T, T]) is types.GenericAlias
    )


results = [
    ('nested_tree_structure_ok', run_check(check_nested_tree_structure)),
    ('param_order_first_seen_dedup_ok', run_check(check_param_order_first_seen_dedup)),
    ('lenient_ctor_deep_subscript_ok', run_check(check_lenient_ctor_deep_subscript)),
    ('nested_free_typevar_subscript_ok', run_check(check_nested_free_typevar_subscript)),
    ('subscript_key_tuple_rules_ok', run_check(check_subscript_key_tuple_rules)),
    ('callable_origin_forwarding_ok', run_check(check_callable_origin_forwarding)),
    ('union_member_attr_contrast_ok', run_check(check_union_member_attr_contrast)),
    ('immutable_copy_semantics_ok', run_check(check_immutable_copy_semantics)),
    ('sugar_subscript_and_lenient_call_ok', run_check(check_sugar_subscript_and_lenient_call)),
    ('sugar_matches_ctor_structural_ok', run_check(check_sugar_matches_ctor)),
]
assert len(results) == 10 and len({k for k, _ in results}) == 10
assert all(v is True for _, v in results), [k for k, v in results if not v]
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
nested_tree_structure_ok=true
param_order_first_seen_dedup_ok=true
lenient_ctor_deep_subscript_ok=true
nested_free_typevar_subscript_ok=true
subscript_key_tuple_rules_ok=true
callable_origin_forwarding_ok=true
union_member_attr_contrast_ok=true
immutable_copy_semantics_ok=true
sugar_subscript_and_lenient_call_ok=true
sugar_matches_ctor_structural_ok=true
```

第 1 行 `nested_tree_structure_ok=true` 解析 list[dict[str, int]]：外层 __origin__ is list、__parameters__ 为空，外层 __args__[0] 是 type 为 GenericAlias 的内层节点（__origin__ is dict，参数为 str 与 int）。嵌套或深两层把 T 包在内部别名里，外层 __parameters__ 仍递归收集到同一个 T（长度 1 且 is T）。 第 2 行 `param_order_first_seen_dedup_ok=true` 验证首现去重顺序与映射：对 (U, T, U) 收集参数名元组为 (U, T)（p1[0] is U、p1[1] is T，不按字母排序）；对三槽位 (T, U, T) 模板下标 g[int, str] 只传 2 个实参得 __args__ 为 (int, str, int)，T 对应 int、U 对应 str 并同步写回两处。 第 3 行 `lenient_ctor_deep_subscript_ok=true` 给 origin 为 123 的含 T 模板下标 str，得到 repr 为 123[str]、__origin__ == 123 且 __parameters__ 清空的新实例；而 123[int] 再下标抛消息为 123[int] is not a generic class 的 TypeError。顶层类 Box 别名 repr 精确为模块加限定名拼出的 __main__.Box[int]（局部类会带 <locals> 路径），调用 gb(5) 返回 x 为 5 的实例。

第 4 行 `nested_free_typevar_subscript_ok=true` 验证嵌套同步替换：outer 内层放 list[T] 时 outer[int] 使 __args__[0] 变为 __origin__ is list、参数为 (int,) 的新别名；对三槽位 (T, list[T], T) 模板，__args__ 长 3 而 __parameters__ 仅 (T,)，一次下标传 str 把内外层所有 T 全换成 str。 第 5 行 `subscript_key_tuple_rules_ok=true` 理清元组键语法：one[int] == one[(int,)] == one[int,] == list[int]；two[int, str] == two[(int, str)]，而 two[(int,)] 因键元组长 1 只算 1 个实参抛 TypeError。给 one 传二元组键抛消息为 Too many arguments for list[~T]; actual 2, expected 1 的 TypeError；one[[int]] 甚至把列表 [int] 塞进参数槽得到 repr 为 list[[int]] 的别名。

第 6 行 `callable_origin_forwarding_ok=true` 测试自定义类 Box 的转发：gb(5, tag='ok') 得到 x = 5 且 tag = 'ok' 的实例，gb() 走默认 x = 0；__args__ 放字符串 weird_arg 或整数 123 的别名调用 origin 构造器照样成功（返回正常 Box 或列表 [7]），实参值是不是类型完全不影响调用。 第 7 行 `union_member_attr_contrast_ok=true` 严格只做限定两点对照：type(u) is types.UnionType 且 not hasattr(u, '__origin__')，而 GenericAlias 有 __origin__；同时 list[int] 与 str 联合体的 __args__[0] 的 type 是 types.GenericAlias 且等于 list[int]。脚本不展开联合规则，也不调用 get_origin 或 get_args。 第 8 行 `immutable_copy_semantics_ok=true` 验证浅深拷贝与不可变性：c1 与 c2 均与原 gen == 相等、类型为 GenericAlias，但 c1 is not gen、c2 is not gen；deepcopy 后 __parameters__[0] is T 身份不变。对原 gen 先后取 gen[int] 与 gen[str] 得到互不相等的两个别名，原 gen 的参数与 __parameters__ 保持不变。

第 9 行 `sugar_subscript_and_lenient_call_ok=true` 核对语法 dict[T, T] 的 __args__ 长 2、__parameters__ 长 1，下标得 __args__ 为 (int, int) 的 dict[int, int]，list[T][int] == list[int]；list[int, str] 的 type 也是 GenericAlias 且 __parameters__ 为空，调用后仍返回普通 list [1, 2]。 第 10 行 `sugar_matches_ctor_structural_ok=true` 断言 dict[T, T]、dict[str, T]、list[T] 分别与对应的 types.GenericAlias 显式构造结果用 == 结构相等，且 type(dict[T, T]) is types.GenericAlias——日常 PEP 585 方括号语法写出的就是同一类运行时对象，共享完全相同的属性结构与下标行为。

## 注意事项与适用边界

- isinstance 与 issubclass 的第二参传 GenericAlias 必抛 TypeError（即使已无自由参数）；运行时校验元素类型请先用 __origin__ 判断容器，再写显式循环检查。
- GenericAlias 调用只是转发给 __origin__ 构造器并忽略 __args__，给 list[int] 传字符串列表也会原样返回；绝不要把别名调用当作类型过滤或数据清洗手段。
- 下标实参个数对齐 __parameters__ 而非 __args__：dict[T, T] 只需传 1 个实参替换两处 T；下标除个数外不校验实参是不是类型，框架使用时应自行校验。
- 显式构造器不检查 origin 或参数合法性，甚至允许把非类型对象放进 __args__；对用户类 origin 比较别名请用 == 或读 __origin__/__args__，别硬编码带模块前缀的 repr。

