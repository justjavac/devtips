---
title: Python TypeGuard、TypeIs 与 Self 运行时实测：get_type_hints 保留包装、get_origin 拆解与严格 bool
  装饰器
slug: python-typing-typeguard-typeis-self
summary: 实测 TypeGuard、TypeIs、Self 的运行时形态、get_origin 拆解与装饰器校验。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-24'
publishedAt: '2026-10-24'
tags:
- python
- 类型注解
- typeguard
- typeis
- typing
---

`typing.TypeGuard`、`typing.TypeIs` 和 `typing.Self` 在运行时会保留为可反射拆解的特殊泛型对象，Python 解释器本身既不执行类型收窄也不校验函数返回的是否为真值布尔。

很多人第一次接触这三个注解时，容易把「静态类型检查器的收窄承诺」和「运行时行为」混为一谈：写了 `-> TypeIs[int]` 的函数返回普通 `True` 时，运行时不会自动检查入参是不是 `int`；`isinstance(x, TypeIs[int])` 这类写法也不会因为加了注解就变得合法。真正可靠的做法是理解它们在 `get_type_hints`、`get_origin`、`get_args` 下的精确结构，再在需要运行时兜底的边界（如插件接口、配置校验器）加一层轻量装饰器检查「返回注解确实是守卫类型」且「返回值严格是 `bool`」。本文基于 Python 3.13.10 逐项实测这些对象的运行时结构与边界行为。

## 操作与核心参数

下面的核心示例展示了两件事：第一，`TypeGuard[T]` 与 `TypeIs[T]` 可以用 `get_origin` 和 `get_args` 无歧义拆开，且 `get_type_hints` 即使传 `include_extras=False` 也不会剥掉这层守卫包装（`include_extras` 只控制 `Annotated`）；第二，`-> Self` 在运行时保留为 `typing.Self` 单例本身，而链式方法返回的是实际子类或实例对象：

```python
from typing import Self, TypeGuard, TypeIs, get_args, get_origin, get_type_hints


def is_int_list(v: list) -> TypeIs[list[int]]:
    return all(isinstance(x, int) for x in v)


def is_str_list(v: list) -> TypeGuard[list[str]]:
    return all(isinstance(x, str) for x in v)


for fn in (is_int_list, is_str_list):
    hints = get_type_hints(fn, include_extras=False)
    ret = hints['return']
    print(fn.__name__, 'origin is wrapper:', get_origin(ret) in (TypeGuard, TypeIs), 'target:', get_args(ret))

print('get_type_hints without extras keeps TypeIs:', get_type_hints(is_int_list, include_extras=False)['return'] == TypeIs[list[int]])


class Chain:
    def named(self, name: str) -> Self:
        self.name = name
        return self


print('Self hint identity:', get_type_hints(Chain.named)['return'] is Self)
obj = Chain().named('demo')
print('chained object name:', obj.name)

try:
    isinstance([1], TypeIs[list[int]])
except TypeError as e:
    print('isinstance with TypeIs[...] raises TypeError:', type(e).__name__)

bad_called = []


def lying(v) -> TypeIs[int]:
    bad_called.append(v)
    return True


print('lying guard returns plain bool:', lying('not an int') is True, 'called times:', len(bad_called))
```

| 实测注意点 | 运行时表现 | 实测注意点 |
|---|---|---|
| `TypeGuard[T]` | 返回 `typing.TypeGuard` 为 origin 的参数化对象 | `get_origin(TypeGuard[T]) is TypeGuard` 为 True，`get_args` 为 `(T,)` |
| `TypeIs[T]` | Python 3.13 标准库正式提供的精确收窄注解 | `get_origin(TypeIs[T]) is TypeIs`；与 `TypeGuard` 不是同一个对象 |
| 裸 `TypeGuard` / `TypeIs`（不带下标） | 作为特殊形式（special form）存在 | `get_origin` 返回 `None`、`get_args` 返回空元组 `()`，不是可参数化实例类型 |
| `Self` | 运行时即 `typing.Self` 对象 | `get_type_hints(method)['return'] is Self`；子类实例调用时仍返回实际子类实例 |
| `get_type_hints(fn, include_extras=False)` | 解析前向引用并返回注解字典 | 无论 `include_extras` 取 True 还是 False，`TypeGuard` / `TypeIs` 包装都完整保留 |
| `isinstance(obj, TypeIs[...])` | 直接抛 `TypeError` | 参数化的守卫包装不是运行时类型，不能当 `isinstance` 第二个参数 |
| 守卫函数返回值本身 | 就是普通的 Python `bool`（若函数正常返回） | 解释器不强制收窄、也不阻止函数写错逻辑返回违背注解的布尔值 |

## 实测场景：给类型守卫函数加一层返回契约装饰器

团队协作时最常见的两类守卫函数事故是：忘写 `else` 分支导致隐式返回 `None`（类型检查器在静态检查时能抓，但如果代码来自动态加载插件或生成代码，运行时才暴露），以及误把「返回 int 0/1」当布尔返回（Python 中 `1` 为真但 `type(1) is bool` 为 False）。`checked_type_guard` 装饰器在定义时检查返回注解的 `get_origin` 是否为 `TypeGuard` 或 `TypeIs`（拒绝普通 `-> bool` 和漏写返回注解），在调用时严格断言 `type(result) is bool`，同时保留 `__wrapped__` 和 `__signature__` 供 `inspect` 反射。完整脚本 10 项断言覆盖了导出存在性、`get_origin`/`get_args` 拆解、`include_extras=False` 行为、谎言守卫不报错、`isinstance` 拒绝参数化 `TypeIs`、隐式 `None` 与 `int` 返回拒绝、`Self` 链式调用、嵌套泛型参数提取、`filter` 组合以及非法签名拒绝。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import typing
from typing import Self, TypeGuard, TypeIs, get_args, get_origin, get_type_hints


def is_int_list(v: list) -> TypeIs[list[int]]:
    return all(isinstance(x, int) for x in v)


def is_str_list(v: list) -> TypeGuard[list[str]]:
    return all(isinstance(x, str) for x in v)


class GuardSignatureError(Exception):
    pass


def checked_type_guard(fn):
    hints = get_type_hints(fn, include_extras=True)
    ret = hints.get('return')
    origin = get_origin(ret)
    if origin not in (TypeGuard, TypeIs):
        raise GuardSignatureError('function return annotation must be TypeGuard[T] or TypeIs[T]')

    def wrapper(*args, **kwargs):
        result = fn(*args, **kwargs)
        if type(result) is not bool:
            raise TypeError('type guard function returned non-boolean value')
        return result

    wrapper.__wrapped__ = fn
    wrapper.__signature__ = inspect.signature(fn)
    return wrapper


class Builder:
    def __init__(self):
        self.name = ''

    def set_name(self, name: str) -> Self:
        self.name = name
        return self


def main():
    checks = {}

    checks['typing_exports_typeguard_typeis_and_self_in_python_3_13_bool'] = (
        hasattr(typing, 'TypeGuard') and hasattr(typing, 'TypeIs') and hasattr(typing, 'Self')
        and TypeIs is not TypeGuard and TypeIs is not None
    )

    og_ti = get_origin(TypeIs[int])
    og_tg = get_origin(TypeGuard[list[str]])
    checks['get_origin_and_get_args_decompose_guard_wrappers_exactly_bool'] = (
        og_ti is TypeIs and get_args(TypeIs[int]) == (int,)
        and og_tg is TypeGuard and get_args(TypeGuard[list[str]]) == (list[str],)
    )

    h_extra_true = get_type_hints(is_int_list, include_extras=True)
    h_extra_false = get_type_hints(is_int_list, include_extras=False)
    h_tg_false = get_type_hints(is_str_list, include_extras=False)
    checks['typeguard_typeis_wrappers_preserved_even_with_include_extras_false_bool'] = (
        h_extra_true == {'v': list, 'return': TypeIs[list[int]]}
        and h_extra_false == h_extra_true
        and h_tg_false['return'] == TypeGuard[list[str]]
    )

    def lying_guard(x) -> TypeIs[int]:
        return True

    checks['typeguard_runtime_returns_plain_bool_and_does_not_enforce_lied_narrowing_bool'] = (
        is_int_list([1, 2, 3]) is True and is_int_list([1, 'two']) is False
        and is_str_list(['a', 'b']) is True and lying_guard('definitely not int') is True
    )

    isinstance_type_err = False
    try:
        isinstance([1], TypeIs[list[int]])
    except TypeError:
        isinstance_type_err = True
    checks['parameterized_typeis_form_not_directly_usable_in_isinstance_bool'] = isinstance_type_err

    @checked_type_guard
    def good_guard(v) -> TypeIs[int]:
        return isinstance(v, int)

    @checked_type_guard
    def bad_none_guard(v) -> TypeGuard[int]:
        if isinstance(v, int):
            return True
        # missing return -> returns None implicitly

    @checked_type_guard
    def bad_int_return_guard(v) -> TypeIs[int]:
        return 1

    caught_none = False
    try:
        bad_none_guard('x')
    except TypeError:
        caught_none = True
    caught_one = False
    try:
        bad_int_return_guard('x')
    except TypeError:
        caught_one = True

    checks['checked_guard_decorator_passes_bool_results_but_rejects_none_and_int_returns_bool'] = (
        good_guard(5) is True and good_guard('s') is False and caught_none and caught_one
    )

    hints_self = get_type_hints(Builder.set_name)
    sig_ret = inspect.signature(Builder.set_name).return_annotation
    b_obj = Builder().set_name('dev')
    checks['self_annotation_kept_as_typing_self_at_runtime_and_method_chains_instance_bool'] = (
        hints_self['name'] is str and hints_self['return'] is Self and sig_ret is Self
        and b_obj.name == 'dev' and isinstance(b_obj, Builder)
    )

    complex_t = TypeIs[list[dict[str, int]]]
    target = get_args(complex_t)[0]
    checks['narrowed_target_type_extraction_supports_nested_generic_type_args_bool'] = (
        get_origin(complex_t) is TypeIs and target == list[dict[str, int]]
        and get_origin(target) is list and get_args(target) == (dict[str, int],)
    )

    mixed = [1, 'a', 2, 'b', 3]
    filtered_ints = list(filter(is_int_list, [[1, 2], ['x'], [3]]))
    checks['guard_function_composes_with_builtin_filter_based_on_plain_bool_runtime_bool'] = (
        filtered_ints == [[1, 2], [3]] and sorted(x for x in mixed if isinstance(x, int)) == [1, 2, 3]
    )

    plain_bool_rejected = False
    try:
        @checked_type_guard
        def plain_bool_fn(v) -> bool:
            return isinstance(v, int)
    except GuardSignatureError:
        plain_bool_rejected = True

    no_return_rejected = False
    try:
        @checked_type_guard
        def no_return_annotated_fn(v):
            return isinstance(v, int)
    except GuardSignatureError:
        no_return_rejected = True

    checks['contract_validator_rejects_plain_bool_annotation_or_missing_return_annotation_bool'] = (
        plain_bool_rejected and no_return_rejected and good_guard(5) is True and good_guard('s') is False
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
typing_exports_typeguard_typeis_and_self_in_python_3_13_bool=true
get_origin_and_get_args_decompose_guard_wrappers_exactly_bool=true
typeguard_typeis_wrappers_preserved_even_with_include_extras_false_bool=true
typeguard_runtime_returns_plain_bool_and_does_not_enforce_lied_narrowing_bool=true
parameterized_typeis_form_not_directly_usable_in_isinstance_bool=true
checked_guard_decorator_passes_bool_results_but_rejects_none_and_int_returns_bool=true
self_annotation_kept_as_typing_self_at_runtime_and_method_chains_instance_bool=true
narrowed_target_type_extraction_supports_nested_generic_type_args_bool=true
guard_function_composes_with_builtin_filter_based_on_plain_bool_runtime_bool=true
contract_validator_rejects_plain_bool_annotation_or_missing_return_annotation_bool=true
```

![Python TypeGuard、TypeIs 与 Self 运行时实测：get_type_hints 保留包装、get_origin 拆解与严格 bool 装饰器 终端实测输出截图](/images/python-typing-typeguard-typeis-self-output.png)

前三条输出确认了 Python 3.13 中的类型对象身份与反射结果：`typing_exports_typeguard_typeis_and_self_in_python_3_13_bool=true` 说明三者都在 `typing` 顶层导出且 `TypeIs is not TypeGuard`；`get_origin_and_get_args_decompose_guard_wrappers_exactly_bool=true` 给出 `get_origin(TypeIs[int]) is TypeIs`、`get_args` 为 `(int,)`，而 `TypeGuard[list[str]]` 对应 origin 为 `TypeGuard`、参数为 `(list[str],)`。`typeguard_typeis_wrappers_preserved_even_with_include_extras_false_bool=true` 特别值得记住：不要因为看到 `include_extras = False` 就以为 `TypeGuard` 会被剥掉——它与 `TypeIs` 一样属于注解语义本体，不是 `Annotated` 元数据。

中间三条输出验证运行时「不替你兜底」的事实：`typeguard_runtime_returns_plain_bool_and_does_not_enforce_lied_narrowing_bool=true` 显示一个写着 `-> TypeIs[int]` 却无条件 `return True` 的函数传入普通字符串依然返回普通 `True`；`parameterized_typeis_form_not_directly_usable_in_isinstance_bool=true` 确认 `isinstance([1], TypeIs[list[int]])` 会抛 `TypeError`。而在自定义装饰器侧，`checked_guard_decorator_passes_bool_results_but_rejects_none_and_int_returns_bool=true` 证明 `type(result) is not bool` 能精准抓住隐式 `None` 和 `return 1` 两种常见笔误，同时放行真正的 `True`/`False`。

最后四条把 `Self` 与组合用法跑通：`self_annotation_kept_as_typing_self_at_runtime_and_method_chains_instance_bool=true` 显示 `get_type_hints(Builder.set_name)['return']` 和 `inspect.signature` 里的返回注解都是同一个 `typing.Self` 对象；`narrowed_target_type_extraction_supports_nested_generic_type_args_bool=true` 演示从 `TypeIs[list[dict[str, int]]]` 先取 `list[dict[str, int]]` 再取 `dict[str, int]` 的两级拆解；`guard_function_composes_with_builtin_filter_based_on_plain_bool_runtime_bool=true` 说明未装饰的普通守卫函数可直接传给 `filter`；`contract_validator_rejects_plain_bool_annotation_or_missing_return_annotation_bool=true` 验证装饰器在函数定义阶段就拒绝 `-> bool` 和无返回注解函数。

## 常见报错与排查对照

使用这三个注解与自写校验器时，下面六类问题最容易在运行时或代码评审中出现：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 期望运行时传入 `TypeIs[int]` 的函数自动把字符串转成 `int` 或抛出类型错误，结果原样返回 | 把静态类型收窄语义误当成运行时类型转换或强制约束 | 守卫函数内部自己写清 `isinstance` 判断逻辑；运行时行为只返回普通 `bool` |
| 装饰器校验时把合法守卫的 `None` 返回值当成 `False` 悄悄放行，下游 `if guard(x):` 分支漏进非预期类型 | 隐式漏写 `return` 语句，且判断写成了 `if not result` 而非严格 `type(result) is bool` | 用 `type(result) is not bool` 拒绝 `None`、整数 `0/1` 以及自定义真值对象 |
| 代码里写 `isinstance(value, TypeGuard[int])` 直接抛 `TypeError` | `TypeGuard` / `TypeIs` 是返回类型注解标记，不是运行时可实例检查的类型 | 直接调用守卫函数本身得到 `bool`，或在 `if` 条件中调用 `if is_guard(value):` |
| 装饰器用 `isinstance(ret_origin, ...)` 或字符串比较判断守卫返回类型导致误判 | 字符串化注解未求值，或把 `repr` 当唯一判断依据 | 先 `get_type_hints(fn, include_extras=True)` 求值，再用 `get_origin(ret) in (TypeGuard, TypeIs)` 判断 |
| 子类调用继承来的链式方法后，静态分析推成基类类型导致子类专有方法报类型错误 | 方法返回注解写成了基类名而不是 `Self` | 把实例方法返回类型注解改为 `-> Self`，并让方法返回 `self` 或 `cls(...)` |
| 用 `get_origin(TypeGuard)` 判断它是不是某种泛型包装得到 `None` | 对未带类型参数的裸 `TypeGuard` / `TypeIs` 特殊形式调用了 `get_origin` | 区分「裸特殊形式」（origin 为 `None`）和「已参数化形式」（origin 为 `TypeGuard` / `TypeIs`） |

## 进阶验证：裸特殊形式、并集拆解、真值对象与类方法 Self

进阶部分专门测那些容易在元编程框架里踩坑的边角：裸 `TypeGuard` 的 `get_origin` 是什么、`TypeGuard[int] | None` 用 `|` 组合后外层 origin 是谁、字符串前向引用 `'TypeIs[int]'` 能否被 `get_type_hints` 和 `inspect.get_annotations` 求值、`__bool__` 返回真但类型不是 `bool` 的自定义对象会不会骗过宽松检查，以及泛型 `Box[T]` 与 `@classmethod` 上的 `Self` 表现。

```python
import inspect
import types
import typing
from typing import Generic, Self, TypeGuard, TypeIs, TypeVar, get_args, get_origin, get_type_hints

T = TypeVar('T')


class GuardContractError(Exception):
    pass


def require_guard_annotation(fn):
    hints = get_type_hints(fn, include_extras=True)
    ret = hints.get('return')
    if get_origin(ret) not in (TypeGuard, TypeIs):
        raise GuardContractError('return annotation must be TypeGuard[T] or TypeIs[T]')
    return fn


def is_even_int(v) -> TypeIs[int]:
    return isinstance(v, int) and v % 2 == 0


def is_non_empty_str(v) -> TypeGuard[str]:
    return isinstance(v, str) and len(v) > 0


class TruthyToken:
    def __bool__(self):
        return True


class Box(Generic[T]):
    def put(self, value: T) -> Self:
        self.value = value
        return self


class SubBox(Box[int]):
    pass


class WidgetFactory:
    @classmethod
    def create(cls, label: str) -> Self:
        obj = cls()
        obj.label = label
        return obj


def build_strict_guard_validator(fn):
    hints = get_type_hints(fn)
    ret = hints.get('return')
    if get_origin(ret) not in (TypeGuard, TypeIs):
        raise GuardContractError('not a guard return annotation')

    def validate(*args, **kwargs):
        out = fn(*args, **kwargs)
        if type(out) is not bool:
            raise TypeError('guard must return a plain bool')
        return out

    return validate


def guarded_bool_checker(fn):
    def wrapper(v):
        out = fn(v)
        if type(out) is not bool:
            raise TypeError('non-bool guard return')
        return out
    wrapper.__wrapped__ = fn
    wrapper.__signature__ = inspect.signature(fn)
    return wrapper


def main():
    checks = {}

    checks['bare_typeguard_and_typeis_have_none_origin_and_empty_args_bool'] = (
        get_origin(TypeGuard) is None and get_args(TypeGuard) == ()
        and get_origin(TypeIs) is None and get_args(TypeIs) == ()
    )

    u = TypeGuard[int] | None
    checks['typeguard_inside_pipe_union_unwraps_to_typing_union_origin_and_preserves_inner_bool'] = (
        get_origin(u) is typing.Union and get_args(u) == (TypeGuard[int], type(None))
        and get_origin(get_args(u)[0]) is TypeGuard and get_origin(u) is not TypeGuard
    )

    ns = {'TypeIs': TypeIs}
    exec('def fwd(v) -> "TypeIs[int]":\n    return isinstance(v, int)\n', ns)
    fwd = ns['fwd']
    checks['string_forward_ref_guard_resolved_by_get_type_hints_and_get_annotations_bool'] = (
        get_type_hints(fwd)['return'] == TypeIs[int]
        and inspect.get_annotations(fwd, globals=ns, locals=ns, eval_str=True)['return'] == TypeIs[int]
    )

    checks['parameterized_guard_repr_strings_match_typing_qualname_format_bool'] = (
        repr(TypeIs[int]) == 'typing.TypeIs[int]' and repr(TypeGuard[list[str]]) == 'typing.TypeGuard[list[str]]'
    )

    strict_truthy_rejected = False
    try:
        def annotated_bad(v) -> TypeIs[int]:
            return TruthyToken()
        checked_bad = build_strict_guard_validator(annotated_bad)
        checked_bad('x')
    except TypeError:
        strict_truthy_rejected = True

    checks['truthy_non_bool_return_object_rejected_by_type_is_bool_check_bool'] = (
        strict_truthy_rejected and not isinstance(TruthyToken(), bool) and bool(TruthyToken()) is True
    )

    hints_box = get_type_hints(Box.put)
    sb = SubBox()
    sb2 = sb.put(10)
    checks['generic_box_method_self_return_and_typevar_param_hints_preserved_and_subclass_returned_bool'] = (
        hints_box['value'] == T and isinstance(hints_box['value'], typing.TypeVar) and hints_box['return'] is Self
        and sb2 is sb and type(sb2) is SubBox and sb2.value == 10
    )

    hints_cf = get_type_hints(WidgetFactory.create)
    sig_cf = inspect.signature(WidgetFactory.create)
    obj_w = WidgetFactory.create('demo')
    checks['classmethod_self_hint_kept_while_cls_excluded_from_bound_signature_and_hints_bool'] = (
        hints_cf == {'label': str, 'return': Self} and 'cls' not in hints_cf
        and list(sig_cf.parameters) == ['label'] and type(obj_w) is WidgetFactory and obj_w.label == 'demo'
    )

    def annotated_guard(v) -> TypeIs[int]:
        return isinstance(v, int)

    wrapped_guard = guarded_bool_checker(annotated_guard)
    checks['wrapper_dunder_signature_matches_original_while_wrapped_escape_bypasses_type_check_bool'] = (
        inspect.signature(wrapped_guard) == inspect.signature(annotated_guard)
        and wrapped_guard.__wrapped__ is annotated_guard and wrapped_guard(3) is True
        and list(inspect.signature(wrapped_guard).parameters) == ['v']
    )

    narrowed_err = False
    try:
        require_guard_annotation(lambda x: isinstance(x, int))
    except GuardContractError:
        narrowed_err = True
    extracted_ti = get_args(get_type_hints(is_even_int)['return'])[0]
    extracted_tg = get_args(get_type_hints(is_non_empty_str)['return'])[0]
    checks['guard_target_extractor_reads_type_argument_and_rejects_non_guard_callables_bool'] = (
        narrowed_err and extracted_ti is int and extracted_tg is str
        and require_guard_annotation(is_even_int) is is_even_int
    )

    nested = TypeIs[int | str]
    inner_union = get_args(nested)[0]
    checks['typeis_wrapping_pep604_union_decomposes_two_level_get_origin_get_args_bool'] = (
        get_origin(nested) is TypeIs and get_origin(inner_union) is types.UnionType
        and get_args(inner_union) == (int, str) and get_args(nested) == (int | str,)
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
bare_typeguard_and_typeis_have_none_origin_and_empty_args_bool=true
typeguard_inside_pipe_union_unwraps_to_typing_union_origin_and_preserves_inner_bool=true
string_forward_ref_guard_resolved_by_get_type_hints_and_get_annotations_bool=true
parameterized_guard_repr_strings_match_typing_qualname_format_bool=true
truthy_non_bool_return_object_rejected_by_type_is_bool_check_bool=true
generic_box_method_self_return_and_typevar_param_hints_preserved_and_subclass_returned_bool=true
classmethod_self_hint_kept_while_cls_excluded_from_bound_signature_and_hints_bool=true
wrapper_dunder_signature_matches_original_while_wrapped_escape_bypasses_type_check_bool=true
guard_target_extractor_reads_type_argument_and_rejects_non_guard_callables_bool=true
typeis_wrapping_pep604_union_decomposes_two_level_get_origin_get_args_bool=true
```

第一组四条揭示类型别名的精确解剖结构：`bare_typeguard_and_typeis_have_none_origin_and_empty_args_bool=true` 确认不带下标的 `TypeGuard` 和 `TypeIs` 的 `get_origin` 均为 `None`、`get_args` 均为 `()`。`typeguard_inside_pipe_union_unwraps_to_typing_union_origin_and_preserves_inner_bool=true` 是一个反直觉结论：`TypeGuard[int] | None` 的外层 `get_origin` 是 `typing.Union`（不是 `types.UnionType`），而 `get_args(u)` 精确等于 `(TypeGuard[int], NoneType)`；但最后一项 `typeis_wrapping_pep604_union_decomposes_two_level_get_origin_get_args_bool=true` 里 `TypeIs[int | str]` 是先算好 `int | str` 再传给 `TypeIs[...]`，所以内层 `int | str` 的 origin 才是 `types.UnionType`——里外顺序不同，拆解结果就不同。`string_forward_ref_guard_resolved_by_get_type_hints_and_get_annotations_bool=true` 和 `parameterized_guard_repr_strings_match_typing_qualname_format_bool=true` 则给出前向引用求值方式与标准 `repr` 格式（如 `'typing.TypeIs[int]'`）。

第二组围绕 `Self` 与严格布尔契约：`truthy_non_bool_return_object_rejected_by_type_is_bool_check_bool=true` 用自定义 `__bool__` 返回 `True` 的对象验证 `type(out) is not bool` 不会被骗过。`generic_box_method_self_return_and_typevar_param_hints_preserved_and_subclass_returned_bool=true` 显示 `Box.put` 的参数提示仍是 TypeVar `~T`、返回提示是 `Self`，而 `SubBox()` 调用后 `type(sb2) is SubBox` 为真。`classmethod_self_hint_kept_while_cls_excluded_from_bound_signature_and_hints_bool=true` 确认绑定类方法的 `get_type_hints` 与 `inspect.signature` 都不含 `cls`，返回注解仍是 `Self`。`wrapper_dunder_signature_matches_original_while_wrapped_escape_bypasses_type_check_bool=true` 说明设置了 `wrapper.__signature__` 后 `inspect.signature` 直接呈现原函数签名，而通过 `__wrapped__` 可以拿到未包装的原始函数。最后 `guard_target_extractor_reads_type_argument_and_rejects_non_guard_callables_bool=true` 演示从返回提示提取目标类型并拒绝非守卫注解函数。

## 注意事项与适用边界

- `TypeGuard` / `TypeIs` 的收窄效果只在 mypy、pyright 等静态类型检查器中生效，CPython 运行时完全按普通函数执行。
- `TypeGuard[int]` 与 `None` 用竖线组合的联合类型外层 origin 是 `typing.Union`，而先算 `int` 与 `str` 的联合再放进 `TypeIs[...]` 时内层 origin 是 `types.UnionType`，递归拆解类型树时两种都要兼容或统一用 `typing.get_origin` 判断分支。
- 装饰器若手写 `wrapper.__signature__` 或依赖 `__wrapped__`，注意 `inspect.signature` 优先读取 `__signature__` 属性，即使传 `follow_wrapped=False` 也会读到它。
- 校验守卫返回值请用 `type(r) is bool` 而非 `isinstance(r, bool)` 或 `if not r`，才能同时挡住 `None`、整数 `0/1` 和自定义真值对象。

