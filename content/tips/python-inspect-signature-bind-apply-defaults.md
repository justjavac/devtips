---
title: inspect.signature 参数绑定与 apply_defaults 实测：bind/bind_partial 边界、位置限定参数进 kwargs
  与签名改写
slug: python-inspect-signature-bind-apply-defaults
summary: 实测 signature 的 bind、apply_defaults 与参数 kind 边界规则。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-24'
publishedAt: '2026-10-24'
tags:
- python
- inspect
- 函数签名
- 参数绑定
- 装饰器
---

用 `inspect.signature` 配合 `Signature.bind`、`bind_partial` 与 `BoundArguments.apply_defaults`，可以在不执行函数体的前提下按 Python 调用规则精确校验并补全实参。

写通用装饰器、参数预处理器或 RPC 入口校验时，手工按位置下标去对齐默认值和可变参数既繁琐又容易出错，尤其遇到仅限位置参数（`/` 前）、仅限关键字参数（`*` 后）、`*args` 与 `**kwargs` 时更是如此。`inspect` 模块把 CPython 的参数匹配规则直接暴露成 `Signature` 与 `BoundArguments` 对象：绑定阶段只做参数映射，默认值补全由 `apply_defaults()` 原地完成，补全后的 `args` 与 `kwargs` 还能直接展开回调原函数。本文在 Python 3.13.10 上实测了绑定前后字典差异、四类 `TypeError` 文案、`**kwargs` 对同名仅限位置参数的吸收规则以及签名非变异改写。

## 操作与核心参数

核心流程只有三步：先用 `inspect.signature(fn)` 拿到 `Signature`，再用 `bind(*args, **kwargs)` 做一次严格匹配（任何多余、重复或缺失参数都会立刻抛 `TypeError`），最后调用 `ba.apply_defaults()` 补齐未传入的默认值与可变参数容器。下面代码演示了绑定前后 `arguments` 的变化、`bind_partial` 只补已声明默认值的行为，以及补全后通过 `ba.args` / `ba.kwargs` 等价回调原函数：

```python
import inspect


def greet(name, greeting='你好', *tags, punct='!', **extra):
    return {
        'name': name,
        'greeting': greeting,
        'tags': tags,
        'punct': punct,
        'extra': extra,
    }


sig = inspect.signature(greet)
ba = sig.bind('小林', punct='~')
print('before apply:', dict(ba.arguments))
ret = ba.apply_defaults()
print('apply returns None:', ret is None)
print('after apply:', dict(ba.arguments))
print('call via bound args:', greet(*ba.args, **ba.kwargs) == greet('小林', punct='~'))

bp = sig.bind_partial('小周')
bp.apply_defaults()
print('partial after apply:', dict(bp.arguments))

try:
    sig.bind()
except TypeError as e:
    print('missing arg TypeError:', str(e))

def pos_only(x, /, **kw):
    return x, kw

ba_kw = inspect.signature(pos_only).bind(1, x=99)
print('pos-only name absorbed by kwargs:', dict(ba_kw.arguments))
```

| 实测关键细节 | 作用与返回行为 | 实测关键细节 |
|---|---|---|
| `Signature.bind(*args, **kwargs)` | 严格按调用规则绑定并返回 `BoundArguments` | 不补默认值；参数过多、重复传值、缺必填项或意外关键字立即抛 `TypeError` |
| `Signature.bind_partial(*args, **kwargs)` | 宽松绑定，允许暂时缺少必填参数 | 仍拒绝位置参数过多、重复值与未知关键字；后续 `apply_defaults` 不补未传的必填项 |
| `BoundArguments.apply_defaults()` | 原地补齐声明过的默认值并返回 `None` | `*args` 未传补空元组、`**kwargs` 未传补独立空字典；已传参数保持不变 |
| `BoundArguments.arguments` | 按参数名排列的有序字典视图 | 键顺序遵循形参声明顺序而非调用处关键字书写顺序；补全后可直接读取 |
| `BoundArguments.args` 与 `.kwargs` | 返回可展开调用的元组与字典 | 位置参数进 `args` 元组，仅限关键字与多余关键字进 `kwargs` 字典 |
| `Parameter.empty` 与 `replace()` | 无默认值哨兵与非变异参数/签名替换 | 无默认值时 `default is Parameter.empty`；`y=None` 的默认值是 `None` 而非哨兵 |
| `inspect.get_annotations(obj, eval_str=...)` | 读取函数注解字典，默认保留字符串前向引用 | 默认不改写为类型对象；传 `eval_str=True` 才会把联合类型字符串求值为真实类型 |

## 实测场景：写一个先校验补全再执行原函数的参数守卫装饰器

假设框架入口收到一组外部传入的位置与关键字参数，希望在进入业务函数体之前就完成参数合法性检查，并把默认值一次性补好。直接在装饰器里手写 `fn(*args, **kwargs)` 会让 Python 在函数调用时才抛错，错误栈里混进业务函数帧；若在装饰器里先 `sig.bind(*args, **kwargs)` 再 `apply_defaults()`，不合法的调用会在进入业务体之前就被拦截，且业务体执行计数器保持为 0。补全后再用 `fn(*ba.args, **ba.kwargs)` 转发，还能避免把 `kwargs` 字典漏传给下一层。下面的完整脚本覆盖了 10 组断言：绑定与补全字典精确比对、`bind_partial` 行为、四类 `TypeError` 子串、仅限位置参数在有无 `**kwargs` 时的两种命运、仅限关键字参数拒绝位置传入、`Parameter.empty` 哨兵与非变异 `replace`、以及多次绑定之间可变参数容器互不共享。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect


def sample_f(a, b, c=3, *args, d, e=9, **kwargs):
    return (a, b, c, args, d, e, kwargs)


def sample_g(a, b, c=3):
    return (a, b, c)


def typeerror_msg(fn):
    try:
        fn()
        return None
    except TypeError as e:
        return str(e)


def main():
    sig = inspect.signature(sample_f)
    ba = sig.bind(1, 2, d=4)
    keys_before = sorted(ba.arguments.keys())
    ret_apply = ba.apply_defaults()
    args_after = dict(ba.arguments)

    gs = inspect.signature(sample_g)
    bp = gs.bind_partial(10)
    bp.apply_defaults()

    def many_pos():
        return gs.bind(1, 2, 3, 4)
    def dup_val():
        return gs.bind(1, a=5)
    def missing_req():
        return gs.bind(1)
    def unk_kw():
        return gs.bind(1, 2, unknown=7)

    m1 = typeerror_msg(many_pos)
    m2 = typeerror_msg(dup_val)
    m3 = typeerror_msg(missing_req)
    m4 = typeerror_msg(unk_kw)

    ns = {}
    exec('def pos_only(a, b, /, c, *, d=5):\n    return (a, b, c, d)\n', ns)
    pos_sig = inspect.signature(ns['pos_only'])
    m_pos_kw = typeerror_msg(lambda: pos_sig.bind(1, 2, 3, a=99))

    exec('def pos_kw(a, /, **kw):\n    return (a, kw)\n', ns)
    pos_kw_sig = inspect.signature(ns['pos_kw'])
    ba_pos_kw = pos_kw_sig.bind(1, a=99)

    exec('def k_only(a, *, b=5):\n    return (a, b)\n', ns)
    k_sig = inspect.signature(ns['k_only'])
    m_kpos = typeerror_msg(lambda: k_sig.bind(1, 2))

    exec('def empty_fn(x, y=None):\n    return (x, y)\n', ns)
    e_params = inspect.signature(ns['empty_fn']).parameters

    s1 = inspect.signature(sample_g)
    new_params = []
    for p in s1.parameters.values():
        if p.name == 'c':
            new_params.append(p.replace(default=99))
        else:
            new_params.append(p)
    s2 = s1.replace(parameters=new_params)

    ba_call = sig.bind(1, 2, d=4)
    ba_call.apply_defaults()
    result_via_bound = sample_f(*ba_call.args, **ba_call.kwargs)

    bx1 = sig.bind(7, 8, d=1)
    bx2 = sig.bind(7, 8, d=1)
    bx1.apply_defaults()
    bx2.apply_defaults()

    checks = {
        'bind_before_apply_only_contains_supplied_and_after_fills_defaults_exact_dict_bool': (
            keys_before == ['a', 'b', 'd'] and args_after == {'a': 1, 'b': 2, 'c': 3, 'args': (), 'd': 4, 'e': 9, 'kwargs': {}}
        ),
        'apply_defaults_returns_none_and_mutates_bound_arguments_in_place_bool': (
            ret_apply is None and ba.arguments is not None and ba.arguments['c'] == 3
        ),
        'bind_partial_allows_missing_required_but_apply_defaults_only_fills_declared_defaults_bool': (
            bp.arguments == {'a': 10, 'c': 3} and 'b' not in bp.arguments and m3 is not None
        ),
        'four_bind_typeerror_categories_have_expected_message_substrings_bool': (
            m1 is not None and 'too many positional' in m1
            and m2 is not None and 'multiple values' in m2
            and m3 is not None and 'missing a required argument' in m3
            and m4 is not None and 'unexpected keyword' in m4
        ),
        'positional_only_param_passed_as_keyword_rejected_when_no_kwargs_bool': (
            m_pos_kw is not None and 'unexpected keyword' in m_pos_kw
            and pos_sig.bind(1, 2, 3).arguments == {'a': 1, 'b': 2, 'c': 3}
        ),
        'positional_only_name_as_extra_keyword_captured_in_kwargs_when_kwargs_present_bool': (
            ba_pos_kw.arguments == {'a': 1, 'kw': {'a': 99}} and ns['pos_kw'](1, a=99) == (1, {'a': 99})
        ),
        'keyword_only_param_kind_and_positional_rejection_bool': (
            k_sig.parameters['b'].kind == inspect.Parameter.KEYWORD_ONLY
            and m_kpos is not None and 'too many positional' in m_kpos
            and k_sig.parameters['b'].default == 5
        ),
        'parameter_empty_sentinel_distinct_from_none_default_and_replace_nonmutating_bool': (
            e_params['x'].default is inspect.Parameter.empty and e_params['y'].default is None
            and e_params['x'].default is not None and s1.parameters['c'].default == 3 and s2.parameters['c'].default == 99
        ),
        'bound_arguments_args_and_kwargs_expand_to_equivalent_function_call_bool': (
            result_via_bound == sample_f(1, 2, d=4) and isinstance(ba_call.args, tuple) and isinstance(ba_call.kwargs, dict)
        ),
        'var_positional_and_varkw_defaults_not_shared_mutable_across_binds_bool': (
            bx1.arguments['args'] == () and isinstance(bx1.arguments['kwargs'], dict) and bx1.arguments['kwargs'] == {}
            and bx1.arguments['kwargs'] is not bx2.arguments['kwargs']
        ),
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
bind_before_apply_only_contains_supplied_and_after_fills_defaults_exact_dict_bool=true
apply_defaults_returns_none_and_mutates_bound_arguments_in_place_bool=true
bind_partial_allows_missing_required_but_apply_defaults_only_fills_declared_defaults_bool=true
four_bind_typeerror_categories_have_expected_message_substrings_bool=true
positional_only_param_passed_as_keyword_rejected_when_no_kwargs_bool=true
positional_only_name_as_extra_keyword_captured_in_kwargs_when_kwargs_present_bool=true
keyword_only_param_kind_and_positional_rejection_bool=true
parameter_empty_sentinel_distinct_from_none_default_and_replace_nonmutating_bool=true
bound_arguments_args_and_kwargs_expand_to_equivalent_function_call_bool=true
var_positional_and_varkw_defaults_not_shared_mutable_across_binds_bool=true
```

![inspect.signature 参数绑定与 apply_defaults 实测：bind/bind_partial 边界、位置限定参数进 kwargs 与签名改写 终端实测输出截图](/images/python-inspect-signature-bind-apply-defaults-output.png)

输出中的 `bind_before_apply_only_contains_supplied_and_after_fills_defaults_exact_dict_bool=true` 与 `apply_defaults_returns_none_and_mutates_bound_arguments_in_place_bool=true` 验证了最容易踩的一点：`bind(1, 2, d=4)` 刚结束时 `arguments` 里只有 `a`、`b`、`d` 三个键，连 `c = 3` 都还没进去；调用 `apply_defaults()` 返回 `None`（不是新对象），而是原地修改后变成精确的 `{'a': 1, 'b': 2, 'c': 3, 'args': (), 'd': 4, 'e': 9, 'kwargs': {}}`。

`four_bind_typeerror_categories_have_expected_message_substrings_bool=true` 确认四类常见失败的报错文案分别包含 `too many positional`、`multiple values`、`missing a required argument` 与 `unexpected keyword`，做日志归因时可以按这四类匹配。更有意思的是 `positional_only_param_passed_as_keyword_rejected_when_no_kwargs_bool=true` 和 `positional_only_name_as_extra_keyword_captured_in_kwargs_when_kwargs_present_bool=true` 的对比：对 `def f(a, /): ...` 传 `a = 99` 会报意外关键字；但对 `def f(a, /, **kw): ...` 传 `(1, a=99)` 却完全合法，`a` 拿到位置实参 `1`，同名的 `'a': 99` 被收进 `kw` 字典，绑定结果精确为 `{'a': 1, 'kw': {'a': 99}}`。

最后几条断言说明可变容器与签名对象的可变性边界：`keyword_only_param_kind_and_positional_rejection_bool=true` 验证仅限关键字参数不能用位置实参传入；`parameter_empty_sentinel_distinct_from_none_default_and_replace_nonmutating_bool=true` 说明默认值 `None` 和无默认值完全是两回事，`p.replace(...)` 和 `sig.replace(...)` 都不改原对象；`bound_arguments_args_and_kwargs_expand_to_equivalent_function_call_bool=true` 与 `var_positional_and_varkw_defaults_not_shared_mutable_across_binds_bool=true` 保证补全后的展开调用与直接调用等价，且两次绑定补出的 `kwargs` 不是同一个可变字典。

## 常见报错与排查对照

下面整理了使用 `inspect.signature` 做参数绑定与改写时最常见的报错和误解，均按 Python 3.13 的实际行为归类：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `apply_defaults()` 赋值后拿到 `None`，后续报 `AttributeError: 'NoneType' object has no attribute 'arguments'` | 误以为 `apply_defaults()` 返回新的 `BoundArguments` 而写成 `ba = ba.apply_defaults()` | 直接调用 `ba.apply_defaults()` 原地补全，下一行继续使用原变量 `ba` |
| 对 `def f(a, /)` 调用 `f(1, a=2)` 报 `TypeError` 含 `unexpected keyword argument 'a'` | 把 `/` 前的仅限位置参数又当关键字传了一次 | 去掉同名关键字实参；若确需同名额外数据，仅在函数声明 `**kwargs` 时才允许被 `**kwargs` 吸收 |
| 装饰器用 `functools.wraps` 包装后，查看签名发现仍是原函数签名，但想检查包装器自身参数失败 | `inspect.signature` 默认跟随 `__wrapped__` 属性 | 只想看包装器真实签名时传 `inspect.signature(wrapper, follow_wrapped=False)` |
| 用 `if p.default:` 判断参数是否有默认值，把 `x=0`、`y=False`、`z=''` 误判成无默认值 | 默认值哨兵判断写成了真值判断 | 改用 `p.default is inspect.Parameter.empty` 判断是否无默认值 |
| 修改 `sig.parameters['x'] = ...` 报 `TypeError: 'mappingproxy' object does not support item assignment` | `Signature.parameters` 是只读映射视图 | 通过 `p.replace(...)` 生成新参数列表，再调用 `sig.replace(parameters=new_list)` 构造新签名 |
| 构造新 `Signature` 时报 `ValueError: wrong parameter order` | 参数列表把 `**kwargs` 放在了普通位置或关键字参数之前 | 按 `POSITIONAL_ONLY`、`POSITIONAL_OR_KEYWORD`、`*args`、`KEYWORD_ONLY`、`VAR_KEYWORD` 的合法顺序排列后再构造 |

## 进阶验证：装饰器签名透传、注解求值与非变异签名重构

进阶脚本进一步验证了 `inspect` 在真实框架代码里的交互细节：`functools.wraps` 如何借助 `__wrapped__` 让签名透传、绑定方法为什么比未绑定函数少一个 `self`、C 内置函数 `len` 的签名形态、字符串注解在什么条件下才会被求值，以及如何用 `Signature.replace` 把参数批量改成仅限关键字参数。全部 10 项断言在同一进程内跑完，结果如下：

```python
import functools
import inspect
from inspect import Parameter, Signature


def typed_fn(x: 'int', y: 'list[str]' = None, z: 'int | None' = None) -> 'int | None':
    return x


def traced(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        return fn(*args, **kwargs)
    return wrapper


class Service:
    def handle(self, payload, retries=3):
        return (payload, retries)


class Multiplier:
    def __call__(self, factor, offset=0):
        return factor + offset


def make_guarded_call(fn):
    sig = inspect.signature(fn)
    executed = []

    def guarded(*args, **kwargs):
        ba = sig.bind(*args, **kwargs)
        ba.apply_defaults()
        value = fn(*ba.args, **ba.kwargs)
        executed.append(dict(ba.arguments))
        return value

    return guarded, executed


def error_message_of(thunk, exc_type):
    try:
        thunk()
        return None
    except exc_type as e:
        return str(e)


def main():
    checks = {}

    w_traced = traced(typed_fn)
    s_traced = inspect.signature(w_traced)
    s_traced_nofollow = inspect.signature(w_traced, follow_wrapped=False)
    checks['wrapped_callable_signature_follows_dunder_wrapped_unless_disabled_bool'] = (
        list(s_traced.parameters) == ['x', 'y', 'z']
        and s_traced.return_annotation == 'int | None'
        and w_traced.__wrapped__ is typed_fn
        and list(s_traced_nofollow.parameters) == ['args', 'kwargs']
        and s_traced_nofollow.return_annotation == 'int | None'
    )

    s_unbound = inspect.signature(Service.handle)
    s_bound = inspect.signature(Service().handle)
    checks['bound_method_signature_drops_self_while_unbound_function_keeps_it_bool'] = (
        list(s_unbound.parameters) == ['self', 'payload', 'retries']
        and list(s_bound.parameters) == ['payload', 'retries']
        and s_bound.parameters['retries'].default == 3
    )

    s_len = inspect.signature(len)
    checks['builtin_len_signature_is_positional_only_single_parameter_bool'] = (
        str(s_len) == '(obj, /)' and s_len.parameters['obj'].kind == Parameter.POSITIONAL_ONLY
    )

    ann_plain = inspect.get_annotations(typed_fn)
    ann_eval = inspect.get_annotations(typed_fn, eval_str=True)
    checks['get_annotations_keeps_strings_by_default_and_eval_str_resolves_types_bool'] = (
        ann_plain == {'x': 'int', 'y': 'list[str]', 'z': 'int | None', 'return': 'int | None'}
        and ann_eval == {'x': int, 'y': list[str], 'z': int | None, 'return': int | None}
    )

    def abc(a, b, c=9):
        return a, b, c

    s_abc = inspect.signature(abc)
    ba_kw1 = s_abc.bind(1, b=2, c=3)
    ba_kw2 = s_abc.bind(1, c=3, b=2)
    checks['bound_arguments_dict_keys_follow_declaration_order_and_keep_signature_ref_bool'] = (
        list(ba_kw1.arguments) == ['a', 'b', 'c'] and list(ba_kw2.arguments) == ['a', 'b', 'c']
        and ba_kw1.signature is s_abc and isinstance(ba_kw1.args, tuple) and isinstance(ba_kw1.kwargs, dict)
    )

    setitem_typeerror = False
    try:
        s_abc.parameters['a'] = Parameter('renamed')
    except TypeError:
        setitem_typeerror = True
    checks['signature_parameters_mapping_is_immutable_mappingproxy_bool'] = (
        type(s_abc.parameters).__name__ == 'mappingproxy' and setitem_typeerror
    )

    msg_order = error_message_of(
        lambda: Signature([
            Parameter('kw', Parameter.VAR_KEYWORD),
            Parameter('later', Parameter.POSITIONAL_OR_KEYWORD),
        ]),
        ValueError,
    )
    checks['signature_constructor_rejects_keyword_variadic_before_positional_param_bool'] = (
        msg_order is not None and 'wrong parameter order' in msg_order
    )

    def add_item(item, qty=1):
        return item, qty

    guarded, executed = make_guarded_call(add_item)
    msg_bad = error_message_of(lambda: guarded(), TypeError)
    count_after_reject = len(executed)
    ok_ret = guarded('pen')
    checks['pre_call_bind_guard_blocks_invalid_args_before_body_and_applies_defaults_bool'] = (
        msg_bad is not None and count_after_reject == 0
        and ok_ret == ('pen', 1) and executed == [{'item': 'pen', 'qty': 1}]
    )

    s_callable_obj = inspect.signature(Multiplier())
    ba_obj = s_callable_obj.bind(5)
    ba_obj.apply_defaults()
    checks['callable_instance_signature_omits_dunder_call_self_and_binds_defaults_bool'] = (
        str(s_callable_obj) == '(factor, offset=0)'
        and ba_obj.arguments == {'factor': 5, 'offset': 0}
        and Multiplier()(*ba_obj.args, **ba_obj.kwargs) == 5
    )

    s1 = inspect.signature(Service.handle)
    s2 = s1.replace(parameters=[p.replace(kind=Parameter.KEYWORD_ONLY) for p in s1.parameters.values()])
    checks['signature_replace_can_rekind_parameters_into_new_signature_without_mutating_old_bool'] = (
        list(s1.parameters)[1] == 'payload' and s1.parameters['retries'].kind == Parameter.POSITIONAL_OR_KEYWORD
        and s2.parameters['payload'].kind == Parameter.KEYWORD_ONLY and s2.parameters['retries'].kind == Parameter.KEYWORD_ONLY
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
wrapped_callable_signature_follows_dunder_wrapped_unless_disabled_bool=true
bound_method_signature_drops_self_while_unbound_function_keeps_it_bool=true
builtin_len_signature_is_positional_only_single_parameter_bool=true
get_annotations_keeps_strings_by_default_and_eval_str_resolves_types_bool=true
bound_arguments_dict_keys_follow_declaration_order_and_keep_signature_ref_bool=true
signature_parameters_mapping_is_immutable_mappingproxy_bool=true
signature_constructor_rejects_keyword_variadic_before_positional_param_bool=true
pre_call_bind_guard_blocks_invalid_args_before_body_and_applies_defaults_bool=true
callable_instance_signature_omits_dunder_call_self_and_binds_defaults_bool=true
signature_replace_can_rekind_parameters_into_new_signature_without_mutating_old_bool=true
```

前四项对应签名的读取与注解解析。`wrapped_callable_signature_follows_dunder_wrapped_unless_disabled_bool=true` 说明 `@functools.wraps` 设置了 `__wrapped__` 后，`inspect.signature(w)` 默认看到原函数的 `(x, y='...', z=...)` 签名和返回注解，而 `follow_wrapped = False` 才会暴露包装器本身的 `(*args, **kwargs)`。`bound_method_signature_drops_self_while_unbound_function_keeps_it_bool=true` 确认对实例访问方法 `Service().handle` 时签名只剩 `['payload', 'retries']`，对类访问 `Service.handle` 才包含 `self`。`builtin_len_signature_is_positional_only_single_parameter_bool=true` 显示内置 `len` 的签名精确是 `(obj, /)`。`get_annotations_keeps_strings_by_default_and_eval_str_resolves_types_bool=true` 则纠正了一个常见误会：`inspect.get_annotations` 默认返回字符串原样（本例中未启用 `from __future__ import annotations` 但注解本身写成了引号字符串），只有 `eval_str = True` 才得到 `int`、`list[str]` 与 `int | None` 类型对象。

后六项对应绑定、不可变性与预校验。`bound_arguments_dict_keys_follow_declaration_order_and_keep_signature_ref_bool=true` 实测即使调用处写 `bind(1, c=3, b=2)`，`ba.arguments` 的键顺序仍是 `['a', 'b', 'c']`，且 `ba.signature is sig` 为真。`signature_parameters_mapping_is_immutable_mappingproxy_bool=true` 与 `signature_constructor_rejects_keyword_variadic_before_positional_param_bool=true` 分别确认只读 `mappingproxy` 拒绝赋值、非法参数顺序抛带 `wrong parameter order` 的 `ValueError`。最实用的是 `pre_call_bind_guard_blocks_invalid_args_before_body_and_applies_defaults_bool=true`：缺必填参数触发 `TypeError` 时 `executed` 列表长度保持 0，合法调用 `'pen'` 补全后以 `('pen', 1)` 执行并只记录一次参数快照。最后 `callable_instance_signature_omits_dunder_call_self_and_binds_defaults_bool=true` 和 `signature_replace_can_rekind_parameters_into_new_signature_without_mutating_old_bool=true` 表明可调用实例对象的签名会自动略去 `__call__` 的 `self`，而 `sig.replace` 修改参数 `kind` 不影响旧签名。

## 注意事项与适用边界

- `bind()` 只模拟参数绑定规则，不会执行函数体，也不会做类型注解校验；注解是否匹配需要另行检查。
- `apply_defaults()` 原地修改当前 `BoundArguments` 且返回 `None`，不要链式赋值覆盖原变量。
- `inspect.signature` 默认跟随 `__wrapped__`；某些 C 扩展或动态对象可能没有可用签名并抛 `ValueError` 或 `TypeError`。
- 若函数体内直接修改了通过 `ba.args` 传入的可变对象，修改的是同一个引用对象，这与 Python 普通调用语义一致。

