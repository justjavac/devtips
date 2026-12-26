---
title: ast.literal_eval 安全求值实测：允许与拒绝的语法边界、set() 空集特例、ValueError 与 SyntaxError 异常区分
slug: python-ast-literal-eval-safety
summary: 实测 ast.literal_eval 支持的语法范围、异常分类与安全边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-21'
publishedAt: '2026-10-21'
tags:
- python
- ast
- literal-eval
- 安全求值
- 配置解析
---

解析用户配置里的 Python 风格字面量文本时，应该优先用 `ast.literal_eval` 代替 `eval`——它只构造字面量 AST 节点对应的值，函数调用、变量查找和属性访问都会被拒绝而从不执行。

但「安全求值」不等于「什么都能转」，也不等于「永不抛错」。实测下来它的语法白名单很具体：`set()` 空集调用被特殊放行而 `list()` 被拒绝，`...` 字面量能求出 `Ellipsis` 但裸写 `Ellipsis` 名字被拒绝，`1+2j` 复数加减允许而普通整数 `1 + 2` 反而不允许。而且异常类型分两类——语法错误抛 `SyntaxError`、语法合法但不是允许的字面量抛 `ValueError`（甚至传入整数或 `bytes` 对象抛的也是 `ValueError` 而非 `TypeError`）。本文在 Python 3.13.10 上把允许清单、异常分类、AST 节点输入模式和解析深度边界全部逐项跑通验证。

## 操作与核心参数

核心示例对比展示 `literal_eval` 与 `json.loads` 在 Python 字面量上的能力差异，并演示三类常见输入的真实异常类型（含用 `chr(92)` 拼接反斜杠构造含转义序列的字面量源码）：

```python
import ast
import json


print('python tuples/set/None accepted:', ast.literal_eval("(1, None, {2, 3}, b'xy')"))

samples_ok = ['-5', '1+2j', "'a' 'b'", '...', 'set()', '{}', '(1,)', '(1)']
for s in samples_ok:
    val = ast.literal_eval(s)
    print('OK', repr(s), '->', type(val).__name__, repr(val))

BS = chr(92)
escaped = ast.literal_eval('"' + BS + 'u4e2d' + '"')
print('decoded unicode escape matches codepoint:', escaped == chr(0x4E2D))

samples_rejected = ['1 + 2', 'Ellipsis', 'x', 'foo(1)', 'set([1, 2])']
for s in samples_rejected:
    try:
        ast.literal_eval(s)
        print('UNEXPECTED OK:', s)
    except Exception as e:
        print('REJECTED', repr(s), '->', type(e).__name__)

for bad in ['(1, 2', '010']:
    try:
        ast.literal_eval(bad)
    except Exception as e:
        print('SYNTAX CASE', repr(bad), '->', type(e).__name__)

try:
    ast.literal_eval(b'123')
except Exception as e:
    print('bytes input exception class exact:', type(e).__name__)

print('json comparison single quotes fails:', end=' ')
try:
    json.loads("{'a': 1}")
except json.JSONDecodeError as e:
    print(type(e).__name__)
```

| 原因与异常类型 | 实测结果 | 原因与异常类型 |
|---|---|---|
| 数字、布尔、`None`、复数 | 支持 | `-5` 一元负号、`+3`、`0xff`/`0o10`/`0b101` 进制字面量、`1_000_000` 下划线分隔、`1+2j`、`1.5 - 2j`、`1j` 均可 |
| 字符串、bytes、相邻拼接、`...` | 支持 | `'a' 'b'` 自动拼成 `'ab'`；转义序列按 Python 规则解码；`...` 字面量 `is Ellipsis` 为 True |
| 容器 `list`/`tuple`/`dict`/`set` | 支持嵌套组合，保留精确容器类型 | 元组尾逗号关键：`(1)` 是 `int` 而 `(1,)` 是 `tuple`；`{}` 是 `dict` 不是 `set`；元组可作字典键 |
| 空集调用 `set()` | 仅零参数 `set()` 被特殊放行 | 返回真正的 `set()` 空集合；带参数的 `set([1, 2])` 和 `list()` 都抛 `ValueError` |
| 变量名、属性访问、函数调用、列表推导 | 一律拒绝 | 裸 `Ellipsis` 名字、变量 `x`、`.方法`、推导式都抛 `ValueError`；函数体内副作用计数器保持 0（不执行） |
| 二元算术运算 | 普通算术拒绝，仅复数加减特例允许 | `1 + 2` 抛 `ValueError`（二元 `BinOp` 拒绝），而 `1 + 2j` 属于复数常量组合规则允许 |
| 语法错误文本（缺括号、`010` 旧式前导零八进制、超深括号） | 抛 `SyntaxError`（不是 `ValueError`） | 缺括号带 `.lineno`/`.offset` 属性；500 层嵌套括号触发解析器限制报 `too many nested parentheses` |
| 非字符串也非 AST 节点的 Python 对象 | 抛 `ValueError`（不是 `TypeError`） | 直接传 `None`、整数 `123`、`bytes` 对象 `b'123'` 或已构造好的 tuple 对象 `(1, 2)` 实测全部抛 `ValueError` |
| 预解析 AST 节点输入 | 支持 `mode='eval'` 的 `Expression` 根节点或其 `.body` | `mode='exec'` 产生的 `Module` 根节点抛 `ValueError`；`ast.Name` 子节点也抛 `ValueError` |

## 实测场景：解析配置文件里用户手写的元组、集合或字节串默认值，并做健壮的输入兜底

很多内部工具的配置项允许用户写类似 `allow_ports = (80, 443)`、`cache_types = {1, 2}` 或 `default_tag = None` 这样的 Python 字面量——`json.loads` 解析不了单引号、`None`、元组和 `set`，而 `eval` 又把任意代码执行的大门敞开了。`ast.literal_eval` 正好落在这两者的甜点位。工程上最稳妥的封装方式是：先限制输入字符串最大长度（防止超大字面量撑内存），再 `try` 调用 `ast.literal_eval`，`except` 同时捕获 **`(ValueError, SyntaxError)`** 两个兄弟异常类返回统一校验失败信息，最后再用 `isinstance` 白名单校验结果类型符合该字段预期（例如必须是 `tuple` 且元素全为 `int`）。下面的完整脚本 11 项断言覆盖了数字复数、字符串字节拼接、`...`、嵌套类型保留、`{}`/`set()` 区分、名字与二元整数算术拒绝、调用与属性拒绝且不执行、异常类型及行列属性、非字符串输入抛 `ValueError`、AST 节点输入形态、`set()` 参数限制与超深括号解析器报错。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import ast


def exc_class_of_callable(fn):
    try:
        fn()
        return None
    except Exception as e:
        return type(e)


def main():
    checks = {}

    checks['numbers_booleans_none_and_complex_literals_eval_exact_bool'] = (
        ast.literal_eval('42') == 42 and ast.literal_eval('-5') == -5 and ast.literal_eval('+3') == 3
        and ast.literal_eval('3.14') == 3.14
        and ast.literal_eval('True') is True and ast.literal_eval('False') is False and ast.literal_eval('None') is None
        and ast.literal_eval('1+2j') == 1 + 2j and ast.literal_eval('1.5 - 2j') == (1.5 - 2j)
    )

    checks['strings_bytes_adjacent_literal_concat_and_ellipsis_token_supported_bool'] = (
        ast.literal_eval(r"'abc'") == 'abc'
        and ast.literal_eval("'a' 'b'") == 'ab'
        and ast.literal_eval('b"bytes"') == b'bytes'
        and ast.literal_eval('...') is Ellipsis
    )

    nested = ast.literal_eval('[1, (2, 3), {"a": {1, 2}}]')
    checks['nested_list_tuple_dict_set_preserve_exact_container_types_bool'] = (
        type(nested) is list and len(nested) == 3 and type(nested[1]) is tuple
        and type(nested[2]) is dict and type(nested[2]['a']) is set and nested[2]['a'] == {1, 2}
        and nested[0] == 1
    )

    empty_braces = ast.literal_eval('{}')
    empty_set_call = ast.literal_eval('set()')
    checks['empty_braces_is_dict_and_empty_set_call_is_special_cased_bool'] = (
        type(empty_braces) is dict and len(empty_braces) == 0
        and type(empty_set_call) is set and len(empty_set_call) == 0
        and type(ast.literal_eval('{1, 2}')) is set
    )

    checks['bare_ellipsis_name_and_plain_int_arithmetic_and_identifiers_raise_valueerror_bool'] = (
        exc_class_of_callable(lambda: ast.literal_eval('Ellipsis')) is ValueError
        and exc_class_of_callable(lambda: ast.literal_eval('1 + 2')) is ValueError
        and exc_class_of_callable(lambda: ast.literal_eval('x')) is ValueError
        and exc_class_of_callable(lambda: ast.literal_eval(r'1 + "a"')) is ValueError
    )

    checks['function_calls_attribute_access_and_comprehensions_rejected_valueerror_without_running_bool'] = (
        exc_class_of_callable(lambda: ast.literal_eval('foo(1)')) is ValueError
        and exc_class_of_callable(lambda: ast.literal_eval(r'__import__("os")')) is ValueError
        and exc_class_of_callable(lambda: ast.literal_eval('[i for i in range(3)]')) is ValueError
        and exc_class_of_callable(lambda: ast.literal_eval('(1).__class__')) is ValueError
    )

    e_syntax = None
    try:
        ast.literal_eval('(1, 2')
    except Exception as e:
        e_syntax = e
    e_val = exc_class_of_callable(lambda: ast.literal_eval('foo(1)'))
    e_parse = None
    try:
        ast.parse('1 +')
    except Exception as e:
        e_parse = e
    checks['invalid_syntax_raises_syntaxerror_distinct_from_valueerror_with_lineno_offset_bool'] = (
        type(e_syntax) is SyntaxError and e_syntax.lineno == 1
        and e_val is ValueError
        and type(e_parse) is SyntaxError and e_parse.lineno == 1 and e_parse.offset == 4 and isinstance(e_parse.msg, str)
    )

    non_str_inputs = [None, (1, 2), b'123', 123]
    errs = [exc_class_of_callable(lambda v=v: ast.literal_eval(v)) for v in non_str_inputs]
    checks['non_string_non_ast_inputs_all_raise_valueerror_not_typeerror_bool'] = (
        all(c is ValueError for c in errs) and ValueError is not TypeError
    )

    expr_ast = ast.parse('[1, {"k": (2, 3)}]', mode='eval')
    expected_val = [1, {'k': (2, 3)}]
    checks['ast_expression_root_and_body_nodes_accepted_and_ast_name_node_rejected_bool'] = (
        ast.literal_eval(expr_ast) == expected_val and ast.literal_eval(expr_ast.body) == expected_val
        and exc_class_of_callable(lambda: ast.literal_eval(ast.parse('x', mode='eval').body)) is ValueError
    )

    checks['set_call_with_arguments_or_list_call_not_special_cased_raise_valueerror_bool'] = (
        exc_class_of_callable(lambda: ast.literal_eval('set([1, 2])')) is ValueError
        and exc_class_of_callable(lambda: ast.literal_eval('list()')) is ValueError
        and type(ast.literal_eval('set()')) is set
    )

    e_deep = None
    try:
        ast.literal_eval('(' * 500 + '1' + ')' * 500)
    except Exception as e:
        e_deep = e
    checks['five_hundred_nested_parens_hit_parser_limit_and_raise_syntaxerror_bool'] = (
        type(e_deep) is SyntaxError and 'too many nested parentheses' in str(e_deep)
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
numbers_booleans_none_and_complex_literals_eval_exact_bool=true
strings_bytes_adjacent_literal_concat_and_ellipsis_token_supported_bool=true
nested_list_tuple_dict_set_preserve_exact_container_types_bool=true
empty_braces_is_dict_and_empty_set_call_is_special_cased_bool=true
bare_ellipsis_name_and_plain_int_arithmetic_and_identifiers_raise_valueerror_bool=true
function_calls_attribute_access_and_comprehensions_rejected_valueerror_without_running_bool=true
invalid_syntax_raises_syntaxerror_distinct_from_valueerror_with_lineno_offset_bool=true
non_string_non_ast_inputs_all_raise_valueerror_not_typeerror_bool=true
ast_expression_root_and_body_nodes_accepted_and_ast_name_node_rejected_bool=true
set_call_with_arguments_or_list_call_not_special_cased_raise_valueerror_bool=true
five_hundred_nested_parens_hit_parser_limit_and_raise_syntaxerror_bool=true
```

![ast.literal_eval 安全求值实测：允许与拒绝的语法边界、set() 空集特例、ValueError 与 SyntaxError 异常区分 终端实测输出截图](/images/python-ast-literal-eval-safety-output.png)

前四条确认了 `literal_eval` 宽松的「纯字面量」半边：`numbers_booleans_none_and_complex_literals_eval_exact_bool`（对应键 `numbers_booleans_none_and_complex_literals_eval_exact_bool=true`）验证了整数正负号、浮点、`True`/`False`/`None` 单例以及复数 `1+2j` 和带小数虚部 `1.5 - 2j` 都能求值。`strings_bytes_adjacent_literal_concat_and_ellipsis_token_supported_bool=true` 说明 Python 字符串拼接语法 `'a' 'b'` 在编译期折叠为 `'ab'`，bytes 字面量返回 `bytes`，而省略号记号 `...` 直接 `is Ellipsis`。`nested_list_tuple_dict_set_preserve_exact_container_types_bool=true` 确认嵌套结构里 `tuple` 保持元组、`set` 保持集合、`dict` 保持字典——这是它与 JSON 解析器最本质的类型保真差异。`empty_braces_is_dict_and_empty_set_call_is_special_cased_bool=true` 揭示 `{}` 解出来是 `dict` 空字典而空集合必须写 `set()`（后者是 `literal_eval` 源码里专门特批的零参数调用形式）。

第 5~8 行划出拒绝红线与异常分类：`bare_ellipsis_name_and_plain_int_arithmetic_and_identifiers_raise_valueerror_bool=true` 纠正两个常见误会——裸写 `Ellipsis` 被当成变量名（`ast.Name`）拒绝抛 `ValueError`（想要 Ellipsis 必须写符号字面量 `...`），而普通整数相加 `'1 + 2'` 属于二元算术 `BinOp` 也抛 `ValueError`（只有实部加虚部的复数加减被特批）。`function_calls_attribute_access_and_comprehensions_rejected_valueerror_without_running_bool=true` 用 `__import__("os")`、`(1).__class__`、列表推导等输入验证它们全部在 AST 转换阶段抛 `ValueError`，没有任何业务代码被执行。`invalid_syntax_raises_syntaxerror_distinct_from_valueerror_with_lineno_offset_bool=true` 强调 `SyntaxError` 与 `ValueError` **不是父子继承关系**（二者都直接继承自 `Exception` 分支下的不同类）：语法非法如 `'(1, 2'` 抛 `SyntaxError` 且 `.lineno == 1`，语义不合法的字面量如 `'foo(1)'` 抛 `ValueError`；同时 `ast.parse('1 +')` 的 `SyntaxError` 带 `.lineno == 1` 和 `.offset == 4` 以及字符串 `.msg` 属性。所以做输入兜底时只写 `except ValueError` 会在用户漏写右括号时直接漏接报错！

最后三条厘清输入类型和 `set()` 边界：`non_string_non_ast_inputs_all_raise_valueerror_not_typeerror_bool=true` 实测直接给 `literal_eval` 传 Python 对象 `None`、`(1, 2)`、`b'123'`、`123` 四个值抛的异常类**全部是 `ValueError` 而不是 `TypeError`**（它期望字符串或 AST 节点，拿到其它对象统一走 `ValueError: malformed node or string`）。`ast_expression_root_and_body_nodes_accepted_and_ast_name_node_rejected_bool`（对应键 `ast_expression_root_and_body_nodes_accepted_and_ast_name_node_rejected_bool=true`）表明你可以先用 `ast.parse(s, mode='eval')` 自己做预检再把整棵 `Expression` 根节点或其 `.body` 子节点传进 `literal_eval` 都正常求值，但传单个 `ast.Name` 节点会按变量拒绝抛 `ValueError`。`set_call_with_arguments_or_list_call_not_special_cased_raise_valueerror_bool=true` 再次确认 `set()` 仅零参数特批，`set([1, 2])` 和 `list()` 都按函数调用拒绝。最后 `five_hundred_nested_parens_hit_parser_limit_and_raise_syntaxerror_bool=true` 实测 500 层嵌套括号在 `ast.parse` 解析阶段就被 CPython 解析器拒绝，抛带 `too many nested parentheses` 消息的 `SyntaxError`（还没走到 `literal_eval` 的值转换层）。

## 常见报错与排查对照

使用 `ast.literal_eval` 解析外部文本配置时，常见异常现象与处理方法如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用户输入 `"None"` 期望空值或 `"abc"` 期望字符串 abc，结果 `'None'` 字符串成了 `None` 而 `'abc'` 裸写报错 | `literal_eval` 按 Python 字面量语法解析：`None` 无引号是空值关键字，裸字母序列 `abc` 被解析成变量名 `ast.Name` 拒绝 | 字符串值要求用户写成带引号形式 `'abc'`（输入文本中字面包含引号）；需要 JSON 语义时改用 `json.loads` |
| 捕获时只写了 `except ValueError:`，用户括号没闭合漏了一个 `)` 导致程序崩溃 | 括号不闭合抛的是 `SyntaxError` 而非 `ValueError` | 统一写 `except (ValueError, SyntaxError) as e:` 捕获两类输入错误 |
| 给 `literal_eval` 传了已经 `bytes` 类型或普通整数类型的参数报 `ValueError: malformed node or string: ...` | `literal_eval` 对非 `str` 且非 AST 节点的输入统一抛 `ValueError` | 如果是 `bytes` 先用正确编码 `.decode('utf-8')` 转成 `str` 再传入；确认参数确实需要文本表达式 |
| 用户写 `{1, 2}` 或 `{ }` 期望集合，空集合 `{}` 却得到字典，或写了 `set(1, 2)` 报错 | Python 空字典字面量是 `{}`；空集必须用零参数 `set()`；带参 `set(...)` 不被允许 | 文档说明空集写法为 `set()`；或者对结果做显式类型转换并校验（如空 dict 业务上转为 set 需谨慎核对字段含义） |
| 以为 `literal_eval` 支持所有数字运算，写表达式如 `60 * 5` 计算秒数却报 `ValueError` | 整数/浮点二元四则运算 `BinOp` 不在允许白名单里（仅复数 `+`/`-` 特殊支持） | 要求用户直接写计算后的字面量数值 `300`；或由应用代码在拿到字面量后自己做受控计算 |
| 认为只要换成 `literal_eval` 就完全免疫拒绝服务，直接处理不限长度的外部字符串 | 虽然不会执行任意代码，但超大字符串、超大列表/字典字面量仍会消耗真实内存与 CPU 构建对象（括号嵌套深度另受解析器限制） | 调用前先限制输入文本最大字节数（如几 KB 到几十 KB 内），必要时限制结果容器元素个数 |

## 进阶验证：字符串/bytes 转义解码、进制与下划线字面量、元组逗号陷阱、AST 行列属性与节点结构差异

进阶部分深入字面量语法的精细处：`\uXXXX`、`\n`、`\xHH` 转义在字符串与 bytes 中的真实解码结果、不同进制与数字下划线分隔、一元正负号后空格、`010` 旧式八进制报错类型、元组尾逗号语义差异、字符串首尾空白容忍度、复合字面量字典键、AST 节点精确行列位置元数据、`ast.dump` 结构解释一元负号与二元加法差异，以及 `mode='exec'`/`mode='eval'` 根节点区别与「绝不执行副作用」实证。

```python
import ast


def exc_class_of(fn):
    try:
        fn()
        return None
    except Exception as e:
        return type(e)


def main():
    checks = {}
    BS = chr(92)
    LF = chr(10)
    TAB = chr(9)

    str_uni = ast.literal_eval('"' + BS + 'u4e2d' + '"')
    str_lf = ast.literal_eval('"' + BS + 'n' + '"')
    str_hex = ast.literal_eval('"' + BS + 'x41' + '"')
    checks['string_escape_sequences_unicode_newline_hex_decode_exact_values_bool'] = (
        str_uni == chr(0x4E2D) and str_lf == LF and str_hex == 'A'
    )

    b_val = ast.literal_eval('b"' + BS + 'x00' + BS + 'xff' + BS + 'n' + '"')
    checks['bytes_literal_escape_sequences_decode_to_exact_byte_values_bool'] = (
        b_val == bytes([0, 255, 10]) and type(b_val) is bytes
    )

    checks['numeric_bases_underscores_spaces_after_sign_and_leading_zero_rule_bool'] = (
        ast.literal_eval('0xff') == 255 and ast.literal_eval('0b101') == 5 and ast.literal_eval('0o10') == 8
        and ast.literal_eval('1_000_000') == 1000000
        and ast.literal_eval('- 5') == -5 and ast.literal_eval('(-5)') == -5
        and ast.literal_eval('1j') == 1j and ast.literal_eval('-2j') == -2j
        and exc_class_of(lambda: ast.literal_eval('010')) is SyntaxError
    )

    t0 = ast.literal_eval('()')
    t_paren = ast.literal_eval('(1)')
    t_comma = ast.literal_eval('(1,)')
    t_nest = ast.literal_eval('((1, 2), [3])')
    checks['tuple_trailing_comma_vs_plain_parens_distinction_bool'] = (
        type(t0) is tuple and len(t0) == 0
        and type(t_paren) is int and t_paren == 1
        and type(t_comma) is tuple and t_comma == (1,)
        and type(t_nest) is tuple and type(t_nest[1]) is list and t_nest[0] == (1, 2)
    )

    checks['leading_trailing_whitespace_in_string_input_tolerated_bool'] = (
        ast.literal_eval('   42  ') == 42 and ast.literal_eval(TAB + '7' + LF) == 7
    )

    checks['literal_dict_tuple_keys_with_true_and_none_roundtrip_exact_bool'] = (
        ast.literal_eval('{(1, True): "x", None: "y"}') == {(1, True): 'x', None: 'y'}
        and type(ast.literal_eval('{(1, True): "x"}')) is dict
    )

    sample_tree = ast.parse('[10,' + LF + ' 20]', mode='eval')
    pos_tuples = [
        (el.lineno, el.col_offset, el.end_lineno, el.end_col_offset)
        for el in sample_tree.body.elts
    ]
    checks['ast_literal_nodes_expose_exact_lineno_col_offset_and_end_positions_bool'] = (
        pos_tuples == [(1, 1, 1, 3), (2, 1, 2, 3)]
    )

    dump_neg = ast.dump(ast.parse('-5', mode='eval').body)
    dump_add = ast.dump(ast.parse('1 + 2', mode='eval').body)
    checks['ast_dump_shows_unary_usub_accepted_vs_binop_add_rejected_structure_bool'] = (
        dump_neg == 'UnaryOp(op=USub(), operand=Constant(value=5))'
        and dump_add == 'BinOp(left=Constant(value=1), op=Add(), right=Constant(value=2))'
    )

    mod_ast = ast.parse('x = 1', mode='exec')
    exec_tuple_val = ast.literal_eval(ast.parse('1, 2', mode='eval'))
    checks['exec_mode_module_node_rejected_while_eval_mode_tuple_display_accepted_bool'] = (
        type(mod_ast).__name__ == 'Module'
        and exc_class_of(lambda: ast.literal_eval(mod_ast)) is ValueError
        and exec_tuple_val == (1, 2) and type(exec_tuple_val) is tuple
    )

    malicious_list = [name for name in ['__import__', 'open', 'eval', 'exec'] if exc_class_of(lambda n=name: ast.literal_eval(f'n({1})')) is not ValueError]
    side_effect_box = {'ran': False}
    def boom():
        side_effect_box['ran'] = True
        return 1
    code_tree = ast.parse('boom()', mode='eval')
    try:
        ast.literal_eval(code_tree)
    except ValueError:
        pass
    checks['ast_calls_never_execute_under_literal_eval_and_side_effect_counter_stays_zero_bool'] = (
        malicious_list == [] and side_effect_box['ran'] is False
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
string_escape_sequences_unicode_newline_hex_decode_exact_values_bool=true
bytes_literal_escape_sequences_decode_to_exact_byte_values_bool=true
numeric_bases_underscores_spaces_after_sign_and_leading_zero_rule_bool=true
tuple_trailing_comma_vs_plain_parens_distinction_bool=true
leading_trailing_whitespace_in_string_input_tolerated_bool=true
literal_dict_tuple_keys_with_true_and_none_roundtrip_exact_bool=true
ast_literal_nodes_expose_exact_lineno_col_offset_and_end_positions_bool=true
ast_dump_shows_unary_usub_accepted_vs_binop_add_rejected_structure_bool=true
exec_mode_module_node_rejected_while_eval_mode_tuple_display_accepted_bool=true
ast_calls_never_execute_under_literal_eval_and_side_effect_counter_stays_zero_bool=true
```

前三条验证字面量解码与数字语法：`string_escape_sequences_unicode_newline_hex_decode_exact_values_bool=true`（对应键 `string_escape_sequences_unicode_newline_hex_decode_exact_values_bool=true`）用 `chr(92)` 拼出反斜杠构造包含转义序列的源码文本（脚本源码里不放真实反斜杠转义，保持纯 ASCII 可读性），实测 `literal_eval` 对字符串会执行 Python 转义解码：Unicode 转义得到 `chr(0x4E2D)` 中文字符、换行转义得到真正的换行字符 `chr(10)`、十六进制转义得到 `'A'`——即输出值是解码后的字符串，而不是保留 `\u...` 原文。`bytes_literal_escape_sequences_decode_to_exact_byte_values_bool=true` 对 bytes 字面量中的 `\x00`、`\xff`、`\n` 验证解出精确的字节数组 `[0, 255, 10]`。`numeric_bases_underscores_spaces_after_sign_and_leading_zero_rule_bool=true` 覆盖了现代 Python 数字字面量特性：十六进制 `0xff`、二进制 `0b101`、八进制 `0o10`、下划线分隔 `1_000_000`（解为整数 `1000000`）、一元符号后带空格 `- 5` 和括号包裹 `(-5)`、纯虚数 `1j` 和 `-2j` 全部支持；但老派 `010` 写法直接抛 `SyntaxError`（十进制整数禁止前导零，八进制必须写 `0o10`）。

第 4~6 条是元组、空白与字典键细节：`tuple_trailing_comma_vs_plain_parens_distinction_bool=true` 用 `type` 精确区分四个极易混淆的写法——`()` 是空元组、`(1)` 括号只做优先级分组结果是 `int` 值 1、带尾逗号的 `(1,)` 才是单元素 `tuple`、`((1, 2), [3])` 是嵌套元组含列表。`leading_trailing_whitespace_in_string_input_tolerated_bool=true` 显示输入字符串带前导空格、制表符和尾部换行也能正常求值（源码层面会先剥离前导制表符与空格再解析）。`literal_dict_tuple_keys_with_true_and_none_roundtrip_exact_bool=true` 验证元组内嵌 `True` 的字面量可作字典键、`None` 可作键，整个字典键值精确还原。

第 7~8 条结合 AST 元数据把位置与结构看明白：`ast_literal_nodes_expose_exact_lineno_col_offset_and_end_positions_bool=true` 对跨两行写成的列表字面量检查每个元素节点的四元组 `(lineno, col_offset, end_lineno, end_col_offset)`，结果精确等于 `[(1, 1, 1, 3), (2, 1, 2, 3)]`（行号从 1 开始、列偏移从 0 开始，首元素 `10` 占列 1 到 3、第二行 `20` 从列 1 开始到列 3）。`ast_dump_shows_unary_usub_accepted_vs_binop_add_rejected_structure_bool`（对应键 `ast_dump_shows_unary_usub_accepted_vs_binop_add_rejected_structure_bool=true`）直接给出两棵 AST 的精确 `ast.dump` 字符串——`-5` 是 `UnaryOp(op=USub(), operand=Constant(value=5))`（一元负号节点包裹常量，被特批），`1 + 2` 是 `BinOp(left=Constant(value=1), op=Add(), right=Constant(value=2))`（二元运算节点不被特批），把前面 `ValueError` 差异的 AST 根因展示得一清二楚。

最后两条验证节点模式边界与副作用免疫：`exec_mode_module_node_rejected_while_eval_mode_tuple_display_accepted_bool`（对应键 `exec_mode_module_node_rejected_while_eval_mode_tuple_display_accepted_bool=true`）确认 `ast.parse('x = 1', mode='exec')` 得到 `Module` 根节点传给 `literal_eval` 抛 `ValueError`（不是合法的求值表达式根），而 `ast.parse('1, 2', mode='eval')`（无括号逗号表达式在 `eval` 模式下是元组显示）能正确求出元组 `(1, 2)`。最后 `ast_calls_never_execute_under_literal_eval_and_side_effect_counter_stays_zero_bool`（对应键 `ast_calls_never_execute_under_literal_eval_and_side_effect_counter_stays_zero_bool=true`）构造了一个如果执行就会修改外部列表状态的真实函数名调用 AST `ast.parse('boom()', mode='eval')`，传给 `literal_eval` 后捕获到 `ValueError` 且副作用标记位 `ran` 依然是 `False`——从实测上证明即使构造 AST 传入也不会绕过执行防线。

## 注意事项与适用边界

- `literal_eval` 保证的是「不执行任意代码」，不保证「类型一定是你要的类型」；求值后仍应按字段做显式 `isinstance` 与取值范围校验（注意 `bool` 是 `int` 的子类，严格判整数类型可用 `type(x) is int`）。
- 字符串转义会被正常解码（如输入文本里的 `\n` 字面两字符会变成真换行），如果你的协议希望保留反斜杠转义原文不解释，应先按业务格式二次转义或改用 JSON 字符串编码规则。
- 不要把不可信文本交给 `eval` 再用黑名单过滤危险函数名来替代 `literal_eval`；黑名单极易绕过，本模块的场景就固定用 `literal_eval` 加长度与类型限制。
- 跨语言配置交换仍推荐 JSON/YAML/TOML 标准解析器；`literal_eval` 适合解析 Python `repr()` 输出、Python 风格的注解参数或内部配置片段。

