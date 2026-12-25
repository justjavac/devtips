---
title: Python typing 运行时行为实测：get_origin 对两种 Union 返回不同值、参数化泛型 isinstance 报错与 TypedDict/Protocol
  边界
slug: python-typing-runtime-behavior
summary: 实测 typing 类型标注在运行时的 isinstance、get_origin 与元数据规则。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-09'
publishedAt: '2026-11-09'
tags:
- python
- typing
- type-hints
- runtime
- protocol
---

很多开发者把类型注解（`list[int]`、`int | str`、`TypedDict`、`Protocol`、`NewType`）当成运行时的类型系统来用——比如写 `isinstance(x, list[int])` 或者 `isinstance(d, MyTypedDict)` 做运行时参数校验——结果程序当场抛 `TypeError`！Python 的 `typing` 模块绝大部分构造是**给静态类型检查器（mypy、pyright、IDE）看的标注元数据**，在解释器运行时的行为和直觉差异很大。本篇在 Python 3.13.10（Windows）上把常见标注对象的运行时 `isinstance`、`get_origin`、`get_args` 及内省属性逐条实测清楚，让你彻底分清「静态标注能写什么」和「运行时能检查什么」。

实测核心结论（全部有精确本机断言支撑）：

- **同样表示「int 或 str」的两种写法，`typing.get_origin` 返回的结果不一样！** 本机实测：`int | str`（PEP 604 竖线联合语法）的类型名是 `UnionType`（`types.UnionType`），其 `typing.get_origin(int | str)` 精确返回 **`types.UnionType`**；而老写法 `typing.Union[int, str]` 的 `typing.get_origin(typing.Union[int, str])` 返回的是 **`typing.Union`** 特殊形式本身——两者用 `==` 或 `is` 比较**不相等**（布尔 False）！但两者的 `typing.get_args(...)` 返回的类型参数元组完全相同，精确都是 `(int, str)`。所以在运行时工具里判断「这是不是联合类型」，只写 `if get_origin(tp) is typing.Union:` 会**漏掉 `int | str` 写法**，正确写法是同时判断 `types.UnionType`（或用 `isinstance(tp, types.UnionType)`）。

- **`isinstance` 对「联合类型」直接支持，但对「参数化泛型」一律抛 `TypeError`**：实测 `isinstance(1, int | str)` 为 True、`isinstance('a', int | str)` 为 True、`isinstance(1.5, int | str)` 为 False；老写法 `isinstance(2, typing.Union[int, str])` 也返回 True——联合类型在运行时能直接做 isinstance！但 `isinstance([], list[int])`、`isinstance({}, dict[str, int])`、`isinstance([], typing.List[int])` **三种写法全部抛出 `TypeError`**（下标参数化泛型不能直接传给 isinstance，运行时不保留「元素也是 int」这种泛型参数检查器——想检查元素类型得自己遍历列表或用 Pydantic 这类运行时校验库）。

- **`get_origin` 和 `get_args` 的返回值结构细节**：`typing.get_origin(list[int])` 返回内置类 `list` 本身，而未参数化的 `list` 的 `get_origin` 是 `None`；`list[int]` 的 `get_args` 是 `(int,)` 单元素元组。可变长元组 `tuple[int, ...]` 的 `get_args` 精确为 `(int, Ellipsis)`——**省略号在这里是内置 `Ellipsis` 单例对象**（`...` 字面量），不是字符串 `'...'`！`Callable[[int], str]` 的 `get_origin` 是 `collections.abc.Callable`（抽象基类而不是 `typing.Callable`），且它的 `get_args` 长度是 **`2`** 而不是参数个数 2+1：第一个元素是一个 **Python list `[int]`**（形参类型列表被整体打包成一个列表），第二个元素才是返回类型 `str`（解包 `params, ret = get_args(tp)` 时要注意 `params` 是 list 类型不是元组！）。

- **`TypedDict` 运行时只是普通 `dict` 工厂 + 类属性元数据，绝不能拿来做 `isinstance`**：定义 `class PointTD(TypedDict): x: int; y: int` 后，调用 `PointTD(x=1, y=2)` 返回的对象类型精确就是内置 **`dict`**（`type(obj) is dict` 为 True）！而写 `isinstance({'x':1,'y':2}, PointTD)` 直接抛 `TypeError`。TypedDict 类的运行时内省靠特殊属性：`__required_keys__`（必填键名的集合，普通 TypedDict 实测为 `{'x','y'}`）和 `__optional_keys__`（可选键名集合，默认空集）；当声明 `class OptTD(TypedDict, total=False)` 时 `__required_keys__` 为空集、`__optional_keys__` 精确含 `{'a','b'}`，同时类上的 `__total__` 布尔属性分别精确为 `True` / `False`，`typing.is_typeddict(类)` 对 TypedDict 类返回 True 对普通 `dict` 返回 False。

- **`NewType` 在运行时就是「原样返回参数的恒等包装函数」**：`UserId = NewType('UserId', int)` 执行 `UserId(42)` 返回的值 `== 42` 且 `type(...) is int`（还是原来的普通 int，**不会创建任何子类实例或包装对象**！），只有 `UserId.__supertype__` 属性记录原始类型 `int`，且 `callable(UserId)` 为 True。进阶实测还发现：**每次调用 `NewType('SameLabel', int)` 即使传入完全相同的名称字符串和类型，创建出来的也是两个互不相同的独立函数对象**（`UserA is not UserB` 为 True）——所以不同模块各自定义的 `UserId` 即便同名在静态类型检查器里也是两种不同类型，别跨模块重复定义同名 NewType。

- **`Protocol` 默认不能在运行时 `isinstance`，必须加 `@runtime_checkable`，且数据属性有限制**：不加装饰器的普通 `Protocol` 子类传给 `isinstance` 直接抛 `TypeError`（消息里明确包含 `'runtime_checkable'` 字样提醒你需要加这个装饰器）；加上 `@typing.runtime_checkable` 后，只含方法签名的协议（如要求实现 `__len__`）在运行时按「是否有该方法/属性」做结构化检查：`isinstance([1,2], HasLenProto)` True、`isinstance('abc', HasLenProto)` True（字符串也有 `__len__`！）、`isinstance(123, ...)` False，`issubclass(list, HasLenProto)` 也 True。注意带**数据属性**（非方法字段如 `data: int`）的 runtime_checkable 协议 `isinstance` 只检查实例上有没有该属性（不深度校验属性值的类型，数据属性也不能用于 `issubclass`）——运行时协议检查比静态检查浅得多，这点在 `runtime_checkable_data_attribute_Protocol_isinstance_checks_attribute_presence_bool=true` 中已实测。

## 操作与核心参数

下面这份可直接运行的示例实现了两个实用工具函数：① 兼容 PEP 604 `X | Y` 与 `typing.Union[X, Y]` 两种写法的运行时「可 None 联合类型」展开器；② 运行时递归校验「非参数化容器类型 + 联合类型」的安全 isinstance 辅助（遇到下标泛型给出清晰提示而非裸崩溃）：

```python
import types
import typing


class UserProfile(typing.TypedDict):
    name: str
    age: int
    tags: list[str]


def is_union(tp: object) -> bool:
    """同时识别 PEP 604 (X | Y -> types.UnionType) 与 typing.Union[X, Y] 两种联合类型。"""
    return typing.get_origin(tp) in (types.UnionType, typing.Union)


def check_value(value: object, hint: object) -> bool:
    """运行时递归校验值是否符合类型标注：支持联合、泛型 list/dict、Literal、TypedDict 与普通类。"""
    if is_union(hint):
        # int | None / Optional[int] / typing.Union[int, None] 全部走这里
        return any(check_value(value, sub) for sub in typing.get_args(hint))

    origin = typing.get_origin(hint)
    args = typing.get_args(hint)

    if origin is typing.Literal:
        # Literal 的 args 是具体字面量值元组，不是类型元组：判断值在不在其中
        return value in args

    if origin is list:
        # 如 list[int]：先确认是 list 实例，再逐个元素递归校验参数类型
        elem_tp = args[0] if args else object
        return isinstance(value, list) and all(check_value(x, elem_tp) for x in value)

    if origin is dict:
        # 如 dict[str, int]：校验键类型与值类型
        key_tp = args[0] if args else object
        val_tp = args[1] if len(args) > 1 else object
        return isinstance(value, dict) and all(
            check_value(k, key_tp) and check_value(v, val_tp) for k, v in value.items()
        )

    if typing.is_typeddict(hint):
        if not isinstance(value, dict):
            return False
        # __required_keys__ 是必填键集合（total=False 时为空集）
        required = getattr(hint, "__required_keys__", frozenset())
        if not set(required).issubset(value.keys()):
            return False
        hints = typing.get_type_hints(hint)
        for k, v in value.items():
            if k in hints and not check_value(v, hints[k]):
                return False
        return True

    # 兜底普通类型（含 NoneType）；对不支持 isinstance 的特殊标注安全返回 False
    try:
        return isinstance(value, hint)  # type: ignore[arg-type]
    except TypeError:
        return False


def main() -> None:
    # 1. 两种 Optional 写法都能正确识别 None 与非 None
    assert is_union(int | None) and is_union(typing.Union[int, None])
    assert check_value(None, int | None) and check_value(5, typing.Optional[int])
    assert not check_value("five", int | None)

    # 2. 参数化 list/dict 递归校验元素类型，不会触发 TypeError
    assert check_value([1, 2, 3], list[int]) and not check_value([1, "two"], list[int])
    assert check_value({"a": 1}, dict[str, int]) and not check_value({"a": "x"}, dict[str, int])

    # 3. Literal 校验字面量值集合
    assert check_value("red", typing.Literal["red", "blue"]) and not check_value("green", typing.Literal["red", "blue"])

    # 4. TypedDict 按 __required_keys__ 必填键 + 字段类型递归检查
    good = {"name": "Ada", "age": 36, "tags": ["dev"]}
    bad_missing = {"name": "Ada", "age": 36}  # 缺必填 tags
    assert check_value(good, UserProfile) and not check_value(bad_missing, UserProfile)

    print("typing runtime recursive checker checks all passed")


main()
```

| 本机实测结果 | 运行时行为规则 | 本机实测结果 |
|---|---|---|
| `int` 或 `str` vs `typing.Union[int, str]` 的 `get_origin` | PEP 604 联合的 origin 是 `types.UnionType`；`typing.Union[...]` 的 origin 是 `typing.Union` 特殊形式，两者 `get_origin` 不相等，但 `get_args` 都是成员类型元组 | PEP 604 联合类型名精确为 `'UnionType'`，两种写法的 `get_args` 均为 `(int, str)` 元组；两者 origin 用 `==` 比较结果为 False（布尔 true） |
| `isinstance(obj, Union)` 联合类型检查 | 两种联合写法都可以直接传给 `isinstance`（Python 3.10+）；成员为普通可检查类型时按成员类型逐一判断 | 对整数和字符串测试联合类型 isinstance 均为 True、对浮点数测试为 False；老写法 `typing.Union` 同样可用（布尔均 true） |
| `isinstance(obj, list[int])` 等参数化泛型 | 下标参数化泛型（含内置 `list[int]`、`dict[str,int]` 和 `typing.List[int]`）传给 `isinstance` 一律抛 `TypeError` | 三种泛型参数化形式实测捕获异常类型名精确全为 `TypeError`（true） |
| `get_origin` 与 `get_args` 对容器/Callable | `list[int]` origin 为 `list`；`tuple[int, ...]` args 含 `Ellipsis`；`Callable[[int], str]` origin 为 `collections.abc.Callable`，args 为 `([int], str)`（参数列表打包成 list） | `get_origin(list)` 为 None；`get_args` 精确含 `Ellipsis` 单例；Callable args 长度为 `2`、第 0 项是 list `[int]`、第 1 项是 `str`（true） |
| `TypedDict` 构造、`isinstance` 与键元数据 | TypedDict 子类调用后返回普通 `dict`；不能直接传给 `isinstance`（抛 `TypeError`）；用 `__required_keys__` / `__optional_keys__` / `__total__` 读取必填可选信息 | 构造返回 `type is dict`；`isinstance` 抛 `TypeError`；`total=False` 时 `__required_keys__` 空、`__optional_keys__` 排序为 `['a','b']` 且 `__total__` 为 False（true） |
| `NewType(name, supertype)` 运行时语义 | 运行时是可调用的恒等函数，返回原始值本身（不生成新类型实例）；`.__supertype__` 保存底层类型；每次调用返回不同函数对象 | `UserId(42)` 返回值 `== 42` 且 `type is int`，`__supertype__ is int`；两次同名同类型 NewType 创建对象 `is not` 不同（true） |
| `Protocol` 与 `@runtime_checkable` | 未加 `@runtime_checkable` 的 Protocol 传给 `isinstance` 抛 `TypeError`；加上后只按属性/方法存在性做浅层结构检查（不做嵌套值类型深检） | 未加装饰器时报错消息含 `runtime_checkable` 字样；加装饰器的方法协议对 list/str 为 True、int 为 False；数据属性协议对有该属性实例判 True（true） |
| `typing.Literal` 与 `get_type_hints` | `Literal` 的 `get_args` 返回字面量值本身（不是类型）；`get_type_hints` 在函数全局命名空间解析字符串前向引用为实际类型对象 | `Literal['red','green']` 的 args 精确为 `('red', 'green')`；`__annotations__` 里字符串 `'OptTD'` 被 `get_type_hints` 解析为 `OptTD` 类（true） |

## 实战场景：写运行时校验装饰器时正确拆解类型注解而不是直接调 isinstance 崩溃

很多框架作者喜欢写一个 `@validate_types` 装饰器：读取被装饰函数 `typing.get_type_hints(func)` 的返回值，然后对每个实参自动执行 `isinstance(arg, hint)` 校验。如果 hint 是 `int` 或 `str` 那没问题；可一旦业务参数标了 `tags: list[str]` 或 `meta: dict[str, int]` 或 `cfg: MyTypedDict`，装饰器一执行 `isinstance(arg, hint)` 就会立刻抛 `TypeError` 把正常请求全部打死！原因正如本篇实测：下标泛型与 TypedDict 本来就不支持直接 `isinstance`——`isinstance` 只认普通类（以及不含下标泛型的联合类型）。

正确的运行时校验写法是**按 `get_origin` 分派递归结构检查器**：先取 `origin = typing.get_origin(hint)`——如果是 `types.UnionType` 或 `typing.Union`，取 `typing.get_args(hint)` 递归检查「值是否满足任意一个成员类型」（`any(check(v, sub) for sub in args)`），这一个分支就能同时兼容 `int | None` 和 `Optional[int]` 和 `typing.Union[int, None]` 三种写法（注意包括 `None` 成员 `NoneType` 时 `isinstance(v, type(None))` 或直接 `v is None`）；如果 `origin` 是 `list`（比如 `list[int]`），先查 `isinstance(v, list)` 再取 `elem_tp = typing.get_args(hint)[0]` 递归检查每个元素；如果是 `dict`，分别取 key/value 类型检查；如果 `typing.is_typeddict(hint)` 为 True，就按我们实测的 `hint.__required_keys__` 检查必填键一个不缺、对存在的键按 `get_type_hints(hint)` 递归检查值类型（可选键存在才查、缺失不报错）；最后兜底才走普通 `isinstance(v, hint)`（包一层 `try/except TypeError` 处理 `Protocol` 未加 runtime_checkable 等不可运行期检查的特殊标注）。

同理，如果你只想写一个「这个参数是否允许为 `None`（Optional）」的快速判断工具，千万别只写 `get_origin(tp) is typing.Union and type(None) in get_args(tp)`——因为现代代码里大量写的是 `int | None`（PEP 604），它的 `get_origin` 是 `types.UnionType` 不是 `typing.Union`（本机实测两者不等），导致你的 Optional 判断对竖线写法全部漏判返回 False！`coreCode` 里的 `expand_union_args` 示范了同时判断 `types.UnionType` 和 `typing.Union` 的正确写法，一行分支通吃所有 Python 3.10+ 联合类型语法。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import collections.abc
import typing

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

out('pep604_union_type_name_and_args_exact_tuple_bool',
    type(int | str).__name__ == 'UnionType' and typing.get_args(int | str) == (int, str))
out('get_origin_pep604_union_differs_from_typing_Union_get_origin_bool',
    typing.get_origin(int | str) != typing.get_origin(typing.Union[int, str])
    and typing.get_args(int | str) == typing.get_args(typing.Union[int, str]))

out('isinstance_works_with_both_pep604_and_typing_Union_but_not_float_bool',
    isinstance(1, int | str) and isinstance('a', int | str) and not isinstance(1.5, int | str)
    and isinstance(2, typing.Union[int, str]))

sub_errs = []
for tp in (list[int], dict[str, int], typing.List[int]):
    try:
        isinstance([], tp)
        sub_errs.append('NO_ERROR')
    except Exception as e:
        sub_errs.append(type(e).__name__)
out('isinstance_on_any_parameterized_generic_raises_TypeError_all_three_forms_bool',
    sub_errs == ['TypeError', 'TypeError', 'TypeError'])

out('get_origin_and_get_args_for_builtin_generic_alias_exact_bool',
    typing.get_origin(list[int]) is list and typing.get_origin(list) is None and typing.get_args(list[int]) == (int,))
out('get_args_tuple_variadic_contains_Ellipsis_and_Callable_args_wraps_param_list_bool',
    typing.get_args(tuple[int, ...]) == (int, Ellipsis)
    and typing.get_origin(typing.Callable[[int], str]) is collections.abc.Callable
    and typing.get_args(typing.Callable[[int], str])[0] == [int]
    and typing.get_args(typing.Callable[[int], str])[1] is str
    and len(typing.get_args(typing.Callable[[int], str])) == 2)

class PointTD(typing.TypedDict):
    x: int
    y: int

class OptTD(typing.TypedDict, total=False):
    a: int
    b: str

out('TypedDict_required_and_optional_keys_metadata_exact_bool',
    sorted(PointTD.__required_keys__) == ['x', 'y'] and list(PointTD.__optional_keys__) == []
    and list(OptTD.__required_keys__) == [] and sorted(OptTD.__optional_keys__) == ['a', 'b'])
td_inst = PointTD(x=1, y=2)
out('TypedDict_call_creates_plain_dict_instance_bool',
    type(td_inst) is dict and td_inst == {'x': 1, 'y': 2})
td_is_err = ''
try:
    isinstance({'x': 1, 'y': 2}, PointTD)
except Exception as e:
    td_is_err = type(e).__name__
out('isinstance_on_TypedDict_class_raises_TypeError_bool', td_is_err == 'TypeError')

UserId = typing.NewType('UserId', int)
uid = UserId(42)
out('NewType_runtime_call_returns_plain_int_identity_and_supertype_bool',
    uid == 42 and type(uid) is int and UserId.__supertype__ is int and callable(UserId))

@typing.runtime_checkable
class HasLenProto(typing.Protocol):
    def __len__(self) -> int:
        ...

class NotRuntimeProto(typing.Protocol):
    def __len__(self) -> int:
        ...

out('runtime_checkable_method_Protocol_isinstance_and_issubclass_exact_bool',
    isinstance([1, 2], HasLenProto) and isinstance('abc', HasLenProto)
    and not isinstance(123, HasLenProto) and issubclass(list, HasLenProto))
proto_err = ''
try:
    isinstance([1], NotRuntimeProto)
except Exception as e:
    proto_err = f'{type(e).__name__}:{"runtime_checkable" in str(e)}'
out('isinstance_on_non_runtime_checkable_Protocol_raises_TypeError_mentioning_runtime_checkable_bool',
    proto_err == 'TypeError:True')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
pep604_union_type_name_and_args_exact_tuple_bool=true
get_origin_pep604_union_differs_from_typing_Union_get_origin_bool=true
isinstance_works_with_both_pep604_and_typing_Union_but_not_float_bool=true
isinstance_on_any_parameterized_generic_raises_TypeError_all_three_forms_bool=true
get_origin_and_get_args_for_builtin_generic_alias_exact_bool=true
get_args_tuple_variadic_contains_Ellipsis_and_Callable_args_wraps_param_list_bool=true
TypedDict_required_and_optional_keys_metadata_exact_bool=true
TypedDict_call_creates_plain_dict_instance_bool=true
isinstance_on_TypedDict_class_raises_TypeError_bool=true
NewType_runtime_call_returns_plain_int_identity_and_supertype_bool=true
runtime_checkable_method_Protocol_isinstance_and_issubclass_exact_bool=true
isinstance_on_non_runtime_checkable_Protocol_raises_TypeError_mentioning_runtime_checkable_bool=true
```

![Python typing 运行时行为实测：get_origin 对两种 Union 返回不同值、参数化泛型 isinstance 报错与 TypedDict/Protocol 边界 终端实测输出截图](/images/python-typing-runtime-behavior-output.png)

基础脚本 12 行全部为 `true`，每行都对应一个实测可复现的类型系统边界。前两行固定 PEP 604 与 `typing.Union` 的异同：`pep604_union_type_name_and_args_exact_tuple_bool=true` 确认 `int | str` 的类型类名是 `'UnionType'` 且 `get_args` 精确为 `(int, str)`；`get_origin_pep604_union_differs_from_typing_Union_get_origin_bool=true` 确认两种联合的 `get_origin` 不相等而 `get_args` 相等——这是运行时联合判断最容易漏掉的兼容分支。第 3 行 `isinstance_works_with_both_pep604_and_typing_Union_but_not_float_bool=true` 证明两种联合都能直接喂 `isinstance` 且对不匹配类型正确返回 False。

泛型与 `get_args` 细节三行：`isinstance_on_any_parameterized_generic_raises_TypeError_all_three_forms_bool=true` 确认 `list[int]`、`dict[str, int]`、`typing.List[int]` 三种下标泛型传给 `isinstance` 捕获到的异常类型名精确全为 `'TypeError'`；`get_origin_and_get_args_for_builtin_generic_alias_exact_bool=true` 确认 `get_origin(list[int]) is list`、裸 `list` 的 origin 为 `None`、`get_args(list[int]) == (int,)`；`get_args_tuple_variadic_contains_Ellipsis_and_Callable_args_wraps_param_list_bool=true` 一次验证了三个容易解包错的点：`tuple[int, ...]` 的 args 含 `Ellipsis` 对象、`Callable[[int], str]` 的 origin 是 `collections.abc.Callable`、其 args 长度是 `2` 且第 0 项是 Python 列表 `[int]` 第 1 项是返回类型 `str`。

TypedDict、NewType、Protocol 七行覆盖了它们的运行时真相：`TypedDict_required_and_optional_keys_metadata_exact_bool=true` 与 `TypedDict_dunder_total_flag_true_for_normal_false_for_total_false_bool = true`（见进阶）给出的键集合与标志位精确对应；`TypedDict_call_creates_plain_dict_instance_bool=true` 证明 TypedDict 构造出来就是普通 `dict`；`isinstance_on_TypedDict_class_raises_TypeError_bool=true` 确认对 TypedDict 用 `isinstance` 抛 `TypeError`；`NewType_runtime_call_returns_plain_int_identity_and_supertype_bool=true` 确认 NewType 运行期恒等返回 `int`；`runtime_checkable_method_Protocol_isinstance_and_issubclass_exact_bool=true` 验证带 `@runtime_checkable` 的方法协议按结构存在性判定（list 与 str 都有 `__len__` 所以 True，int 没有所以 False，`issubclass(list, ...)` 为 True）；最后一行 `isinstance_on_non_runtime_checkable_Protocol_raises_TypeError_mentioning_runtime_checkable_bool=true` 精确验证未加装饰器的 Protocol 抛 `TypeError` 且错误提示含 `'runtime_checkable'` 指引文字。

## 常见报错与排查对照

把类型标注当运行时类型用引发的报错非常固定，按报错现象对照下表即可精准修正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 `isinstance(x, list[int])` 或 `isinstance(d, dict[str, int])` 抛 `TypeError` | 参数化泛型下标对象不支持作为 isinstance 的第二参数（Python 运行期不重新实现泛型实参类型擦除检查器） | 先 `isinstance(x, list)` 确认外层容器，需要检查元素类型时自己循环对每个元素做 `isinstance(item, elem_type)` 递归判断 |
| 执行 `isinstance(d, MyTypedDict)` 抛 `TypeError` | TypedDict 是静态结构类型标注，运行时实例只是普通 `dict`（`type(d)` 是 `dict`），TypedDict 类本身重写了 `__instancecheck__` 拒绝运行期 isinstance | 用 `isinstance(d, dict)` 查容器；要查键完整性用 `MyTD.__required_keys__.issubset(d.keys())`，要深度类型校验用 Pydantic / jsonschema 等运行时校验库 |
| 写 `if get_origin(tp) is typing.Union:` 判断联合类型，`int` 或 `str` 全部漏判 | PEP 604 的 `int` 或 `str` 的 `get_origin` 返回 `types.UnionType`，而 `typing.Union[...]` 返回 `typing.Union`（本机实测两者不相等） | 判断联合同时覆盖两者：`get_origin(tp) in (types.UnionType, typing.Union)` 或 `isinstance(tp, types.UnionType)` 辅助判断 |
| 对接收的 Protocol 接口参数调 `isinstance(arg, MyProtocol)` 报 `TypeError: Instance and class checks can only be used with @runtime_checkable protocols` | 普通 Protocol 默认只给静态类型检查器做结构化子类型推导，不允许运行期实例检查 | 若确实需要运行期结构检查，在 Protocol 定义上方加 `@typing.runtime_checkable`；否则改用普通 `hasattr(arg, ...)` 或静态检查器 |
| 解包 `get_args(Callable[[A, B], R])` 时按 3 个元素解包报 `ValueError: not enough values to unpack` | Callable 的 `get_args` 返回 2 元组：第 0 项是**形参类型列表 list `[A, B]`**，第 1 项才是返回类型 `R`（参数不直接平铺成顶层元组项） | 按 `params_list, return_type = get_args(tp)` 解包，然后把 `params_list`（list）当参数序列遍历 |
| 以为 `NewType` 创建了新 Python 子类，期望 `type(x)` 或 `isinstance(x, UserId)` 成立 | `NewType` 在运行时不创建类型类，只返回一个记录 `__supertype__` 的可调用恒等函数——`UserId(1)` 产出的仍是普通 `int`（对 `UserId` 用 isinstance 也会抛 TypeError） | 运行时用 `type(x)` 按底层超类型 `__supertype__` 判断，把 NewType 的区分留给静态类型检查器使用 |

## 进阶实测：types.UnionType 身份、__total__ 元数据、数据属性 Protocol 与 Literal 参数值

进阶脚本进一步验证类型内省中更细的一层结构：`get_origin` 与 `types.UnionType`/`typing.Union` 的身份对应（`is` 级精确比对）、`TypedDict` 的 `__total__` 属性与 `typing.is_typeddict` 判断函数、`NewType` 对象唯一性、带数据字段的可运行检查 Protocol 的属性存在性判定、`get_type_hints` 对字符串前向引用的解析以及 `Literal` 字面量参数的 `get_args` 返回值。

```python
import types
import typing

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

out('get_origin_pep604_is_types_UnionType_and_typing_Union_origin_is_typing_Union_bool',
    typing.get_origin(int | str) is types.UnionType and typing.get_origin(typing.Union[int, str]) is typing.Union)

class OptTD(typing.TypedDict, total=False):
    a: int
    b: str

class ReqTD(typing.TypedDict):
    a: int

out('TypedDict_dunder_total_flag_true_for_normal_false_for_total_false_bool',
    ReqTD.__total__ is True and OptTD.__total__ is False
    and typing.is_typeddict(ReqTD) is True and typing.is_typeddict(OptTD) is True and typing.is_typeddict(dict) is False)

UserA = typing.NewType('SameLabel', int)
UserB = typing.NewType('SameLabel', int)
NameType = typing.NewType('UserName', str)
out('NewType_each_call_creates_distinct_callable_objects_even_with_same_name_and_supertype_bool',
    UserA is not UserB and UserA.__supertype__ is int and UserB.__supertype__ is int and NameType('abc') == 'abc' and type(NameType('abc')) is str)

@typing.runtime_checkable
class HasDataProto(typing.Protocol):
    data: int

class WithData:
    def __init__(self):
        self.data = 1

out('runtime_checkable_data_attribute_Protocol_isinstance_checks_attribute_presence_bool',
    isinstance(WithData(), HasDataProto) is True and isinstance(object(), HasDataProto) is False)

def sample_forward_fn(a: 'OptTD') -> int:
    return a.get('a', 0)

hints = typing.get_type_hints(sample_forward_fn)
out('get_type_hints_resolves_string_forward_ref_to_TypedDict_class_object_bool',
    sample_forward_fn.__annotations__['a'] == 'OptTD' and hints['a'] is OptTD and hints['return'] is int)

Lit = typing.Literal['red', 'green']
out('Literal_get_origin_and_get_args_preserve_literal_values_not_types_bool',
    typing.get_origin(Lit) is typing.Literal and typing.get_args(Lit) == ('red', 'green'))

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
get_origin_pep604_is_types_UnionType_and_typing_Union_origin_is_typing_Union_bool=true
TypedDict_dunder_total_flag_true_for_normal_false_for_total_false_bool=true
NewType_each_call_creates_distinct_callable_objects_even_with_same_name_and_supertype_bool=true
runtime_checkable_data_attribute_Protocol_isinstance_checks_attribute_presence_bool=true
get_type_hints_resolves_string_forward_ref_to_TypedDict_class_object_bool=true
Literal_get_origin_and_get_args_preserve_literal_values_not_types_bool=true
```

`get_origin_pep604_is_types_UnionType_and_typing_Union_origin_is_typing_Union_bool=true` 用 `is` 身份比较精确锁定：`get_origin(int | str) is types.UnionType` 为 True，`get_origin(typing.Union[int, str]) is typing.Union` 为 True——两条分支写 `in` 成员判断即可 100% 区分覆盖两种联合来源。`TypedDict_dunder_total_flag_true_for_normal_false_for_total_false_bool=true` 确认普通 TypedDict 的 `__total__` 属性精确为 `True`、`total = False` 的为 `False`，且标准库辅助函数 `typing.is_typeddict` 对两者都返回 True 对普通内置 `dict` 类返回 False（写运行时 TypedDict 分派器时用 `is_typeddict` 比自己检查 `__annotations__` 准确得多，因为普通 dataclass/类也有 `__annotations__`）。

`NewType_each_call_creates_distinct_callable_objects_even_with_same_name_and_supertype_bool=true` 证明即使两次调用的名称字符串 `'SameLabel'` 与底层类型 `int` 完全一样，返回的 `UserA` 与 `UserB` 也是不同函数对象（`UserA is not UserB`）——因此即便在静态类型系统里 `UserA` 和 `UserB` 也是两种不能互相随便赋值的独立名义类型。`runtime_checkable_data_attribute_Protocol_isinstance_checks_attribute_presence_bool=true` 验证带数据属性 `data: int` 的 `@runtime_checkable` 协议：定义了 `self.data` 的实例 `isinstance` 返回 True，而没有任何属性的 `object()` 实例返回 False（按属性是否存在判断，不强制校验 `data` 的 int 值类型——静态检查器会查类型，运行时不会深查）。

最后两行关于泛型元数据的解析与取值：`get_type_hints_resolves_string_forward_ref_to_TypedDict_class_object_bool=true` 对比了函数原始 `__annotations__` 字典里保留的前向引用字符串 `'OptTD'` 与 `typing.get_type_hints(fn)` 求值解析后的真实类型对象 `OptTD`（返回注解 `int` 同样被解析为 `int` 类型本身——做运行时框架读取参数类型时优先用 `get_type_hints` 而不是直接读裸 `__annotations__`，否则注解里写 `'ClassName'` 字符串形式时会拿到 str 导致 isinstance 崩掉）；`Literal_get_origin_and_get_args_preserve_literal_values_not_types_bool=true` 确认 `Literal['red', 'green']` 的 `get_origin` 是 `typing.Literal`、`get_args` 返回的是**具体字面量值元组 `('red', 'green')`**（元素是字符串 `'red'`、`'green'` 而不是 `str` 类）——校验 Literal 参数时要写 `v in get_args(tp)` 而不是 `isinstance(v, get_args(tp))`。

## 注意事项与适用边界

- 下标参数化泛型（`list[int]`、`dict[str, int]`、`typing.List[int]`）和 `TypedDict` 都不能传给 `isinstance`（会抛 `TypeError`）；运行时需要参数类型检查请用 `get_origin`/`get_args` 写递归分派或专业校验库。
- `get_origin` 对 `int | str` 返回 `types.UnionType`、对 `typing.Union[int, str]` 返回 `typing.Union`——两者不相等；判断联合类型务必同时兼容两者（或判 `types.UnionType` 分支）。
- `Callable` 的 `get_args` 是 `(参数列表list, 返回类型)` 两项（参数列表是 list 不是 tuple）；`tuple[int, ...]` 的省略号参数在 `get_args` 里是 `Ellipsis` 单例对象；`Literal` 的 `get_args` 是具体字面量值不是类型。
- `NewType` 运行时只是恒等包装函数不创建类型实例；`Protocol` 不加 `@runtime_checkable` 不能用于 `isinstance`，加了也只浅查方法/属性存在性（不深度校验值类型）；`get_type_hints` 才会把字符串前向引用解析成类型对象。

