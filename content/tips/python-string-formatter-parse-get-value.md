---
title: string.Formatter 解析与字段求值坑、嵌套深度实测
slug: python-string-formatter-parse-get-value
summary: Formatter 的方括号索引只认 isdigit 转整数，负号索引失效且字段嵌套最多两层。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-21'
publishedAt: '2026-09-21'
tags:
- python
- string-formatter
- format
- stdlib
---

这篇按 `string.Formatter` 的五步内部流程逐环实测 `parse`、`get_value`、`get_field` 与转换格式化钩子的真实边界。

`str.format` 底层调用的就是 `string.Formatter`：模板先经 `parse` 切成四元组流，再由 `_vformat` 依次解析嵌套格式说明、取字段对象、做感叹号转换、最后调 `format_field`。本机 Python 3.13.10 实测显示，`parse` 遇到 `{{` 和 `}}` 会把相邻字面量拆成多个独立元组，而不是合并成一段；`{}` 与 `{0}` 混用时报错文案固定写从手动切到自动，即使把 `{}` 写在前面也不换方向。

最容易造成线上数据错位的细节在 `get_field` 的下标处理：源码对 `[...]` 内的文本调 `isdigit()`，为真就转 `int`，否则保留 `str`。于是 `d[01]` 实际访问的是整数键 `1` 而非字符串键 `01`，而 `lst[-1]` 里的 `-1` 因负号不是数字字符被当成字符串传给列表，直接抛 `TypeError`。这与 f-string 走完整 Python 表达式求值的模型有本质区别。

此外默认 `Formatter` 对多余参数完全静默忽略、嵌套 `format_spec` 硬编码两层递归深度上限，且默认允许访问 `__class__` 这类双下划线属性。通过覆盖 `check_unused_args`、`get_value`、`get_field` 等公开钩子，可以在不改内置解析器的前提下做出严格校验、大小写兼容或属性访问白名单等实用子类。

## 操作与核心参数

下面这段代码先打印 `parse` 在转义大括号与转换说明符下的真实四元组分块，再验证两种编号混用顺序的错误消息是否一致、`d[01]` 与负数索引的实际查找键、`repr` 与右对齐填充的先后顺序，最后演示自定义 `StrictFormatter` 拒绝未使用参数的效果。

```python
import string


class StrictFormatter(string.Formatter):
    def check_unused_args(self, used_args, args, kwargs):
        used_pos = {u for u in used_args if isinstance(u, int)}
        used_kw = {u for u in used_args if isinstance(u, str)}
        extra_pos = sorted(set(range(len(args))) - used_pos)
        extra_kw = sorted(set(kwargs) - used_kw)
        if extra_pos or extra_kw:
            raise ValueError(f'unused pos={extra_pos} kw={extra_kw}')


fmt = string.Formatter()
print('parse:', list(fmt.parse('abc {{x}} {name!r:>10}')))
msgs = []
for tpl in ('{} {0}', '{0} {}'):
    try:
        fmt.format(tpl, 'A')
    except ValueError as e:
        msgs.append(str(e))
print('mixed error msgs equal:', msgs[0] == msgs[1])
print('msg text:', msgs[0])

d = {1: 'int-key-one', '01': 'str-key-01'}
print('d[01] resolves to:', fmt.get_field('d[01]', [], {'d': d}))
lst = ['a', 'b', 'c']
try:
    fmt.get_field('0[-1]', [lst], {})
except TypeError as e:
    print('0[-1] TypeError:', e)
print('f-string negative index works:', f'{lst[-1]}')
print('repr then pad:', repr(fmt.format('{0!r:>20}', 'ab')))

strict = StrictFormatter()
print('strict exact:', strict.format('{0} {name}', 'A', name='B'))
try:
    strict.format('{0}', 'A', 'EXTRA', extra=1)
except ValueError as e:
    print('strict caught:', e)
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| parse(format_string) 方法 | 惰性生成器逐项产出 literal、field、spec、conv 四元组 | 纯字面量项后三位全是 None；无冒号字段的 spec 是空串；转义括号会拆段 |
| get_value(key, args, kwargs) | 按 key 是 int 还是 str 分别从位置参数或关键字参数取值 | int 走 args 下标越界抛 IndexError；str 走 kwargs 缺键抛 KeyError |
| get_field(field_name, args, kwargs) | 拆分首段键并依次解析属性访问点与方括号下标链 | 返回二元组 value 和 used_key；首段数字转 int；方括号内仅按 isdigit 判定转 int |
| convert_field(value, conversion) | 处理感叹号后的转换字符，默认支持 s、r、a 与 None | None 原样返回对象；空串转换符也抛 ValueError 且消息末尾带一个空格 |
| format_field(value, format_spec) | 默认直接调用内置 format 函数处理最终格式说明字符串 | 先收到 convert_field 的产物与展开后的 spec；非法 spec 抛 ValueError |
| check_unused_args(used_args, args, kwargs) | 渲染结束后回调检查参数使用情况，默认方法体只有 pass | 默认静默忽略多余位置与关键字参数；used_args 混合存 int 位置下标与 str 键名 |
| vformat 与 _vformat 深度参数 | vformat 以初始深度 2 调用私有 _vformat 执行递归展开 | format_spec 递归前深度减一且小于 0 时抛 ValueError，三层字段嵌套默认报错 |

## 多语言消息模板与用户自定义报表渲染管控

在后台消息模板或报表定制场景里，运营人员常编辑包含用户名、金额的模板，代码侧用字典把上下文传给格式化器。直接裸用默认 `Formatter` 最头疼的不是花括号写错这种立刻报错的问题，而是「静默错值」：模板写 `d[01]` 想取字符串键 `01` 的文案，结果却拿到整数键 `1` 对应的内容；调用方多传了一堆调试参数也毫无提示，直到线上数据错位才被发现。

要把格式化行为收拢到团队规范，不必用正则自己改写模板字符串，直接继承 `string.Formatter` 覆写公开钩子即可：用 `format_field` 给空规格补默认精度或对齐；用 `get_field` 在调父类前拦截含双下划线片段的字段名；用 `check_unused_args` 对 `used_args` 里的 int 下标与 str 键名分别比对参数全集；对带前导零的编码键，则在进入 `format` 之前先在 Python 代码里映射好值或改用不含歧义的字段命名。把字段与参数契约在入口处一次校验清楚，比等渲染阶段抛 `KeyError` 要容易排查得多。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import string


def guard(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def catch_err(fn):
    try:
        fn()
    except Exception as e:
        return (type(e).__name__, str(e), e.args)
    return ('NO_ERR', '', ())


def main():
    f = string.Formatter()
    box = type('Box', (), {'attr': 'A'})()

    def c_parse_shapes():
        return (
            list(f.parse('plain text only')) == [('plain text only', None, None, None)]
            and list(f.parse('{0}')) == [('', '0', '', None)]
            and list(f.parse('{name!r:>10}')) == [('', 'name', '>10', 'r')]
            and list(f.parse('{0:{1}.{2}f}')) == [('', '0', '{1}.{2}f', None)]
            and list(f.parse('{a[01]}')) == [('', 'a[01]', '', None)]
        )

    def c_parse_escapes():
        expect = [
            ('abc {', None, None, None),
            ('x}', None, None, None),
            (' ', '', '', None),
            (' ', 'name', '>10', 'r'),
            (' end', None, None, None),
        ]
        return (
            list(f.parse('abc {{x}} {} {name!r:>10} end')) == expect
            and list(f.parse('{{}}')) == [('{', None, None, None), ('}', None, None, None)]
            and list(f.parse('{{{0}}}')) == [('{', None, None, None), ('', '0', '', None), ('}', None, None, None)]
            and f.format('abc {{x}} {0}', 7) == 'abc {x} 7'
        )

    def c_parse_lazy_errors():
        g1 = f.parse('single } brace')
        g2 = f.parse('unclosed {brace')
        created_ok = hasattr(g1, '__next__') and hasattr(g2, '__next__')
        e1 = None
        e2 = None
        try:
            list(g1)
        except ValueError as err1:
            e1 = str(err1)
        try:
            list(g2)
        except ValueError as err2:
            e2 = str(err2)
        return created_ok and e1 == "Single '}' encountered in format string" and e2 == "expected '}' before end of string"

    def c_mix_numbering():
        err1 = catch_err(lambda: f.format('{} {0}', 1))
        err2 = catch_err(lambda: f.format('{0} {}', 1))
        expected_msg = 'cannot switch from manual field specification to automatic field numbering'
        return (
            err1[0] == 'ValueError'
            and err2[0] == 'ValueError'
            and err1[1] == expected_msg
            and err2[1] == expected_msg
            and f.format('{} {}', 'ARG0', 'ARG1') == 'ARG0 ARG1'
            and f.format('{0}', 'ARG0') == 'ARG0'
        )

    def c_get_value():
        args = ['pos0']
        kwargs = {'k': 'kwv'}
        e_idx = catch_err(lambda: f.get_value(1, args, kwargs))[0]
        e_key = catch_err(lambda: f.get_value('missing', args, kwargs))[0]
        return f.get_value(0, args, kwargs) == 'pos0' and f.get_value('k', args, kwargs) == 'kwv' and e_idx == 'IndexError' and e_key == 'KeyError'

    def c_get_field_chain():
        r1 = f.get_field('0[1]', [['x0', 'x1'], box], {})
        r2 = f.get_field('k[0][1]', [], {'k': [[10, 20]]})
        r3 = f.get_field('obj.attr', [], {'obj': box})
        r4 = f.get_field('0.attr', [box], {})
        missing = catch_err(lambda: f.get_field('foo.bar', [], {}))
        return (
            r1 == ('x1', 0)
            and type(r1[1]) is int
            and r2 == (20, 'k')
            and type(r2[1]) is str
            and r3 == ('A', 'obj')
            and r4 == ('A', 0)
            and missing[0] == 'KeyError'
            and missing[2] == ('foo',)
        )

    def c_leading_zero():
        d = {1: 'int1_key', '01': 'str01_key'}
        g = f.get_field('d[01]', [], {'d': d})
        g01 = f.get_field('01', ['zero', 'one'], {})
        return g == ('int1_key', 'd') and f.format('{d[01]}', d=d) == 'int1_key' and f.format('{d[1]}', d=d) == 'int1_key' and g01 == ('one', 1)

    def c_negative_index():
        lst = ['a', 'b', 'c']
        e_list = catch_err(lambda: f.get_field('lst[-1]', [], {'lst': lst}))
        r_dict = f.get_field('d[-1]', [], {'d': {'-1': 'str_neg1'}})
        e_intkey = catch_err(lambda: f.get_field('d[-2]', [], {'d': {-2: 'int_neg2'}}))
        return (
            e_list[0] == 'TypeError'
            and e_list[1] == 'list indices must be integers or slices, not str'
            and r_dict == ('str_neg1', 'd')
            and e_intkey[0] == 'KeyError'
            and e_intkey[2] == ('-2',)
            and f'{lst[-1]}' == 'c'
        )

    def c_convert_field():
        v = 'héllo'
        e_empty = catch_err(lambda: f.convert_field('ab', ''))
        e_x = catch_err(lambda: f.convert_field('ab', 'x'))
        conv_r = f.format('{0!r:>20}', 'ab')
        return (
            f.convert_field(v, 's') == v
            and f.convert_field(v, 'r') == "'héllo'"
            and f.convert_field(v, 'a') == r"'h\xe9llo'"
            and f.convert_field(v, None) is v
            and e_empty[1] == 'Unknown conversion specifier '
            and e_x[1] == 'Unknown conversion specifier x'
            and conv_r == ' ' * 16 + "'ab'"
            and len(conv_r) == 20
        )

    def c_format_field_unused():
        e_spec = catch_err(lambda: f.format_field(5, 's_bad_spec'))
        hook_ret = f.check_unused_args(set(), (1,), {})
        return (
            f.format_field(3.14159, '.2f') == '3.14'
            and f.format_field('hi', '>5') == '   hi'
            and e_spec[0] == 'ValueError'
            and e_spec[1] == "Invalid format specifier 's_bad_spec' for object of type 'int'"
            and f.format('{0}', 1, 2, extra_kw=3) == '1'
            and hook_ret is None
        )

    results = [
        ('parse_literal_and_field_tuples', guard(c_parse_shapes)),
        ('parse_escapes_split_chunks', guard(c_parse_escapes)),
        ('parse_lazy_iterator_error_messages', guard(c_parse_lazy_errors)),
        ('auto_manual_mix_same_error_both_orders', guard(c_mix_numbering)),
        ('get_value_int_args_str_kwargs', guard(c_get_value)),
        ('get_field_tuple_chain_used_key', guard(c_get_field_chain)),
        ('get_field_isdigit_leading_zero', guard(c_leading_zero)),
        ('get_field_negative_index_string', guard(c_negative_index)),
        ('convert_field_variants_order', guard(c_convert_field)),
        ('format_field_and_unused_ignored', guard(c_format_field_unused)),
    ]
    assert len(results) == 10
    for k, v in results:
        print(f"{k}={'true' if v else 'false'}")
    if not all(v is True for _, v in results):
        raise SystemExit(1)


if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
parse_literal_and_field_tuples=true
parse_escapes_split_chunks=true
parse_lazy_iterator_error_messages=true
auto_manual_mix_same_error_both_orders=true
get_value_int_args_str_kwargs=true
get_field_tuple_chain_used_key=true
get_field_isdigit_leading_zero=true
get_field_negative_index_string=true
convert_field_variants_order=true
format_field_and_unused_ignored=true
```

![string.Formatter 解析与字段求值坑、嵌套深度实测 终端实测输出截图](/images/python-string-formatter-parse-get-value-output.png)

前三行解读 `parse` 的输出契约与字面量分块规则。`parse_literal_and_field_tuples=true` 确认了四个精确结构：纯文本 `plain text only` 只产出一个元组且后三位全是 `None`（包括 `format_spec` 也是 `None` 而不是空串）；无冒号的 `{0}` 产出的元组里 `literal_text` 是空串、`field_name` 是字符串 `0`、`format_spec` 是空字符串、`conversion` 是 `None`；带感叹号与冒号的 `{name!r:>10}` 给出 `field_name` 为 `name`、`format_spec` 为 `>10`、`conversion` 为 `r`；嵌套格式串 `{0:{1}.{2}f}` 的外层 `field_name` 仍是 `0`，而 `format_spec` 原样保留内层花括号文本 `{1}.{2}f`（`parse` 自己不展开嵌套字段，嵌套展开留给 `_vformat` 递归做）。还有 `{a[01]}` 这类字段在 `parse` 阶段只是一个完整字符串 `field_name`，`parse` 完全不解析里面的点号和方括号。`parse_escapes_split_chunks=true` 验证了我们实测到的转义拆段行为：`abc {{x}} {} {name!r:>10} end` 被拆成了五个元组，其中字面量被拆成相邻的 `abc {` 与 `x}` 两段而不是一整段 `abc {x}`；纯转义 `{{}}` 拆成 `{` 与 `}` 两个相邻字面量元组；`{{{0}}}` 则拆成左花括号字面量、字段元组、右花括号字面量三段。原因是 C 实现的 `_string.formatter_parser` 在遇到 `{{` 时立即吐出当前已累积的字面量缓冲并吐出单个 `{`，遇到下一个字段或 `}}` 时再吐出下一段缓冲——它只保证所有 `literal_text` 与格式化结果按顺序拼接正确（`f.format` 对该样本确实输出 `abc {x} 7`），**不保证相邻纯字面量已合并**。所以自己写模板 AST 分析器时不能把「相邻两个无字段元组」当成非法输入，若想要合并语义需自行把连续 `field_name is None` 的 `literal_text` 累加起来。

第三、四行聚焦报错时机与编号规则。`parse_lazy_iterator_error_messages=true` 证明 `f.parse(...)` 返回的是一个生成器对象（我们检查它具备 `__next__` 迭代协议），调用 `parse` 这一刻函数体根本没执行：对孤立右花括号样本和未闭合左花括号样本，先创建生成器变量都安然无恙，直到调用 `list(g)` 消费迭代时才分别抛出 `ValueError`，精确消息分别是 `Single '}' encountered in format string` 与 `expected '}' before end of string`。这在写 lint 工具时很关键：只调 `parse` 不 `list()` 或 `for` 遍历，校验是假通过。`auto_manual_mix_same_error_both_orders=true` 复核了 `{}` 与 `{0}` 混用的报错方向陷阱：无论先写自动后写手动还是先写手动后写自动，抛出的 `ValueError` 消息字符串**完全相等**，都是 `cannot switch from manual field specification to automatic field numbering`。对照 `string.py` 的 `_vformat` 源码就能明白为什么消息不换方向：函数用局部变量 `auto_arg_index`（初始整数 0）追踪自动编号位置，当遇到 字段名为空串的判断（自动字段）且 `auto_arg_index` 已被设成 `False` 时，或者遇到纯数字 `field_name` 且 `auto_arg_index` 非零（说明已经用过自动编号）时，两个分支抛的是同一句硬编码英文字符串字面量，并不根据出错先后动态拼接方向词。合法侧 `{} {}` 依次取两个位置参数、单独的 `{0}` 取位置下标 0 也都正常返回预期字符串。

第五到第八行深入取值链路与 `isdigit()` 带来的边界后果。`get_value_int_args_str_kwargs=true` 验证 `get_value` 的分派标准只有 `isinstance(key, int)`：传整数 `0` 去 `args` 取到 `pos0`，传字符串 `k` 去 `kwargs` 取到 `kwv`；越界的整数下标抛 `IndexError`，缺失的字符串键抛 `KeyError`。`get_field_tuple_chain_used_key=true` 验证 `get_field` 的返回值是 `(obj, first)` 二元元组而不是裸值：调用 `'0[1]'` 返回元素值和整数首段键 `0`（第二项类型是 `int`），调用 `'k[0][1]'` 沿两级列表嵌套索引取到 `20` 且首段键是字符串 `k`，属性链 `obj.attr` 通过 `getattr` 返回属性值和字符串 `obj`，`0.attr` 则从 `args[0]` 的对象取属性并返回整数 `0` 作为 `used_key`——后续链路上的属性名与下标都不会进入第二项。缺首段键的 `foo.bar` 抛出的 `KeyError` 其 `args` 元组精确为只含 `foo` 一项（报错指向首段键而不是整个字段串），而 `vformat` 内部正是把 `get_field` 返回的第二项 `arg_used` 加入 `used_args` 集合。`get_field_isdigit_leading_zero=true` 展示了方括号索引转换规则：源码对 `[` 与 `]` 之间的字符串 `i` 执行 `isdigit()` 判断，是数字就执行 `int(i)`，否则保留原字符串。因此当字典同时有整数键 `1` 和字符串键 `01` 时，`d[01]` 与 `d[1]` 都命中整数键 `1` 返回 `int1_key`，字符串键 `01` 在格式模板索引语法里根本取不到；同理字段名首段 `01` 也会被转成整数下标 `1` 访问到第二个位置参数 `one`。`get_field_negative_index_string=true` 验证了负号反例：字符串 `-1` 调 `isdigit()` 返回 `False`，所以负数索引永远保留为字符串键——对列表取 `lst[-1]` 等价于执行列表的字符串索引而抛 `TypeError`，精确消息是 `list indices must be integers or slices, not str`；对恰好含字符串键 `-1` 的字典则能正常取到 `str_neg1`；而对只含整数键 `-2` 的字典访问 `d[-2]` 会抛 `KeyError` 且缺失键是字符串 `-2` 而非整数 `-2`。对照之下 f-string 里的 `lst[-1]` 走的是 Python 编译器 AST 下标求值，`unaryop` 负号直接生成整数 `-1` 常量，所以正常返回列表末元素 `c`——这是 format 迷你字段语言与 f-string 表达式求值模型的根本差异。

最后两行看转换、格式化与默认参数宽容度。`convert_field_variants_order=true` 覆盖 `convert_field` 的全部分支：对非 ASCII 样本 `héllo`，`s` 返回 `str` 原字符串，`r` 返回带引号的 `repr` 文本，`a` 调用 `ascii()` 返回把 é 转义成可见反斜杠序列 `xe9` 形式的纯 ASCII 文本，传 `None` 时直接按对象身份原样返回（`is` 判断为真）；空字符串 `conversion` 不在白名单内，抛出的 `ValueError` 消息精确为 `Unknown conversion specifier `（注意末尾带一个空格，因为源码用固定前缀加 `conversion` 拼字符串，空值时前缀后的空格就留在句尾），传非法字符 `x` 则消息是 `Unknown conversion specifier x`。同一行还验证了先转换后格式化的顺序：`{0!r:>20}` 作用在 `ab` 上得到长度恰为 20 的结果，内容是 16 个空格加 4 字符带引号的 repr 文本——如果是先按宽度 20 填充再做 `repr`，引号会包在最外层空格外面导致形态完全不同；源码 `_vformat` 的顺序是先 `convert_field`、再递归展开 `format_spec`、最后调 `format_field`。`format_field_and_unused_ignored=true` 确认默认 `format_field` 就是 `format(value, format_spec)` 的薄封装（浮点数 `.2f` 得 `3.14`、字符串 `>5` 得三个空格加 `hi`），非法规格对整数 `5` 报出的 `ValueError` 消息精确为 `Invalid format specifier` 加带单引号的规格名与 `object of type` 的 `int` 类型名。同时默认 `check_unused_args` 方法体只有 `pass` 且返回 `None`，所以 `{0}` 模板同时传三个位置参数再加一个关键字参数时直接返回 `'1'`，多余参数被彻底静默丢弃——这正是我们做严格校验子类时必须覆盖 `check_unused_args` 的原因。

## 常见报错与排查对照

下面七条对照覆盖模板解析、索引寻址、转换规格与自定义子类开发中最常遇到的报错与静默错值现象，方便在模板引擎封装或配置渲染代码里快速定位到具体钩子环节。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| ValueError: Single '}' encountered 报错 | 模板里出现未转义的单右花括号或多余右括号，消费 parse 生成器时才抛出 | 把字面量右花括号写成双大括号转义形式，lint 校验时用 list 完整消费 parse |
| ValueError: cannot switch from manual... | 同一模板里混用纯数字手动编号字段与空字段自动编号，报错方向文案固定 | 整份模板统一用显式数字下标或统一用空括号自动编号，子段按规则合并 |
| KeyError 或下标取到完全不相干的值 | 方括号内前导零文本被 isdigit 转成 int 查找，负号索引被当成字符串键查找 | 前导零编码键先在外层 Python 字典取值传入；负索引先在 Python 侧切片算好值 |
| TypeError: list indices must be integers | 对列表使用了方括号负号索引，负号非数字导致保留字符串键去索引列表 | 改用 f-string 的 Python 表达式下标或在调用 format 前把末元素算好传参 |
| ValueError: Unknown conversion specifier 消息末尾多空格 | 直接给 convert_field 传了空字符串转换符，或写了非 s/r/a 的感叹号后缀 | 普通字段省略感叹号让 parse 给出 None；自定义转换符请在 convert_field 子类白名单里处理 |
| ValueError: Max string recursion exceeded | format_spec 内字段嵌套超过默认初始深度 2 允许的范围 | 把计算好的 spec 字符串在 Python 侧预先拼好传入；或谨慎评估覆写 vformat 深度 |
| 模板多余参数无人报错且 __class__ 可读 | 默认 check_unused_args 是空实现，get_field 的 getattr 链不限制私有属性 | 覆盖 check_unused_args 做未用参数检查，覆盖 get_field 拦截双下划线属性段 |

## used_args 类型规则、转换顺序与安全子类定制

进阶脚本通过记录型子类探针抓取 `used_args` 真实元素与 `convert_field`、`format_field` 的调用事件，并实测手动编号判定绕过规则、严格参数检查、深度放开以及基于 `parse` 的模板重写为什么必须重新转义字面量大括号。

```python
import string


class SpyFormatter(string.Formatter):
    def __init__(self):
        super().__init__()
        self.seen = set()

    def check_unused_args(self, used_args, args, kwargs):
        self.seen = set(used_args)


class StrictFormatter(string.Formatter):
    def check_unused_args(self, used_args, args, kwargs):
        used_pos = {u for u in used_args if isinstance(u, int)}
        used_kw = {u for u in used_args if isinstance(u, str)}
        extra_pos = sorted(set(range(len(args))) - used_pos)
        extra_kw = sorted(set(kwargs) - used_kw)
        if extra_pos or extra_kw:
            raise ValueError(f'unused pos={extra_pos} kw={extra_kw}')


class LiteralConvFormatter(string.Formatter):
    def convert_field(self, value, conversion):
        if conversion == 'x':
            return '{1}'
        return super().convert_field(value, conversion)


class OrderSpyFormatter(string.Formatter):
    def __init__(self):
        super().__init__()
        self.events = []

    def convert_field(self, value, conversion):
        self.events.append(('convert', value, conversion))
        return super().convert_field(value, conversion)

    def format_field(self, value, format_spec):
        self.events.append(('format_field', value, format_spec))
        return super().format_field(value, format_spec)


class DeepFormatter(string.Formatter):
    def vformat(self, format_string, args, kwargs):
        used_args = set()
        result, _ = self._vformat(format_string, args, kwargs, used_args, 4)
        self.check_unused_args(used_args, args, kwargs)
        return result


class RoundFormatter(string.Formatter):
    def format_field(self, value, format_spec):
        if format_spec == '' and isinstance(value, float):
            format_spec = '.2f'
        return super().format_field(value, format_spec)


class CaseFoldFormatter(string.Formatter):
    def get_value(self, key, args, kwargs):
        if isinstance(key, str):
            for k, v in kwargs.items():
                if k.lower() == key.lower():
                    return v
            raise KeyError(key)
        return super().get_value(key, args, kwargs)


class SafeFieldFormatter(string.Formatter):
    def get_field(self, field_name, args, kwargs):
        if '__' in field_name:
            raise ValueError('dunder attribute access blocked')
        return super().get_field(field_name, args, kwargs)


def rewrite_fields(fmt, parser, mapping, escape_literals):
    out = []
    for lit, name, spec, conv in parser.parse(fmt):
        out.append(lit.replace('{', '{{').replace('}', '}}') if escape_literals else lit)
        if name is not None:
            s = '{' + mapping.get(name, name)
            if conv:
                s += '!' + conv
            if spec:
                s += ':' + spec
            out.append(s + '}')
    return ''.join(out)


def guard(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def catch_err(fn):
    try:
        fn()
    except Exception as e:
        return (type(e).__name__, str(e), e.args)
    return ('NO_ERR', '', ())


def main():
    f = string.Formatter()
    box = type('Box', (), {'attr': 'A'})()

    def c_used_args_types():
        sp = SpyFormatter()
        sp.format('{0} {name} {0.attr} {k[0]}', box, name='N', k=['K0'])
        s1 = sp.seen == {0, 'name', 'k'} and {type(u).__name__ for u in sp.seen} == {'int', 'str'}
        sp2 = SpyFormatter()
        sp2.format('{} {} {name}', 'a', 'b', name='c')
        s2 = sp2.seen == {0, 1, 'name'} and all(type(u) is int for u in sp2.seen if isinstance(u, int))
        return s1 and s2

    def c_isdigit_switch_rule():
        e1 = catch_err(lambda: f.format('{0} {}', box)) [0]
        e2 = catch_err(lambda: f.format('{01} {}', box, 'x'))[0]
        mixed_ok = f.format('{} {} {0.attr}', box, 'second') == f'{box} second A'
        auto_first = f.format('{0.attr} {}', box, 'B') == f'A {box}'
        return e1 == 'ValueError' and e2 == 'ValueError' and mixed_ok and auto_first

    def c_strict_formatter():
        st = StrictFormatter()
        ok_exact = st.format('{0} {name}', 'A', name='B') == 'A B'
        ok_repeat = st.format('{0} {0}', 'A') == 'A A'
        err = catch_err(lambda: st.format('{0}', 'A', 'B', extra='C'))
        nested_kw_ok = st.format('{0:{width}d}', 42, width=5) == '   42'
        return ok_exact and ok_repeat and err[0] == 'ValueError' and err[1] == "unused pos=[1] kw=['extra']" and nested_kw_ok

    def c_conv_before_spec():
        lit_ok = LiteralConvFormatter().format('{0!x:>{1}}', 'orig', 6) == '   {1}'
        default_x_err = catch_err(lambda: f.format('{0!x}', 'ab'))
        osp = OrderSpyFormatter()
        out = osp.format('{0!r:>20}', 'ab')
        conv_ev = [e for e in osp.events if e[0] == 'convert']
        fmt_ev = [e for e in osp.events if e[0] == 'format_field']
        return (
            lit_ok
            and default_x_err[1] == 'Unknown conversion specifier x'
            and out == ' ' * 16 + "'ab'"
            and conv_ev == [('convert', 'ab', 'r')]
            and fmt_ev == [('format_field', "'ab'", '>20')]
        )

    def c_nested_depth_limit():
        two_ok = f.format('{0:{1}}', 3.14159, '.2f') == '3.14'
        e3 = catch_err(lambda: f.format('{0:{1:{2}}}', 3.14159, '.2f', ''))
        e4 = catch_err(lambda: f.format('{0:{1:{2:{3}}}}', 3.14159, '.2f', '', ''))
        sp = SpyFormatter()
        sp.format('{0:{width}d}', 42, width=5)
        return two_ok and e3 == ('ValueError', 'Max string recursion exceeded', ('Max string recursion exceeded',)) and e4[1] == 'Max string recursion exceeded' and sp.seen == {0, 'width'}

    def c_deep_vformat_override():
        df = DeepFormatter()
        d3 = df.format('{0:{1:{2}}}', 3.14159, '.2f', '') == '3.14'
        d4 = df.format('{0:{1:{2:{3}}}}', 3.14159, '.2f', '', '') == '3.14'
        return d3 and d4

    def c_custom_format_field():
        rf = RoundFormatter()
        return rf.format('{0} {1:.1f} {2}', 3.14159, 2.5, 'ab') == '3.14 2.5 ab' and f.format('{0} {1:.1f} {2}', 3.14159, 2.5, 'ab') == '3.14159 2.5 ab'

    def c_casefold_get_value():
        cf_fmt = CaseFoldFormatter()
        s = cf_fmt.format('{name} {NAME} {0}', 'pos', name='first')
        e_missing = catch_err(lambda: cf_fmt.format('{missing}', name='x'))
        return s == 'first first pos' and e_missing[0] == 'KeyError'

    def c_dunder_guard():
        default_val = f.format('{0.__class__.__name__}', 123)
        safe = SafeFieldFormatter()
        e_blk = catch_err(lambda: safe.format('{0.__class__}', 123))
        ok_normal = safe.format('{0.real}', 123) == '123'
        return default_val == 'int' and e_blk[0] == 'ValueError' and e_blk[1] == 'dunder attribute access blocked' and ok_normal

    def c_parse_rebuild_escape():
        tpl = 'Hi {user} ({0!r}) {{escaped}}'
        rw_bad = rewrite_fields(tpl, f, {'user': 'name'}, escape_literals=False)
        bad_err = catch_err(lambda: f.format(rw_bad, 'pos0', name='Alice'))
        rw_good = rewrite_fields(tpl, f, {'user': 'name'}, escape_literals=True)
        good_out = f.format(rw_good, 'pos0', name='Alice')
        return (
            rw_bad == 'Hi {name} ({0!r}) {escaped}'
            and bad_err[0] == 'KeyError'
            and bad_err[2] == ('escaped',)
            and rw_good == tpl.replace('{user}', '{name}')
            and good_out == "Hi Alice ('pos0') {escaped}"
        )

    results = [
        ('used_args_mixes_int_and_str', guard(c_used_args_types)),
        ('manual_auto_switch_isdigit_rule', guard(c_isdigit_switch_rule)),
        ('strict_formatter_unused_hook', guard(c_strict_formatter)),
        ('conversion_before_spec_no_reparse', guard(c_conv_before_spec)),
        ('nested_spec_depth_limit_two', guard(c_nested_depth_limit)),
        ('deep_vformat_override_unlocks_depth', guard(c_deep_vformat_override)),
        ('custom_format_field_defaults', guard(c_custom_format_field)),
        ('casefold_get_value_hook', guard(c_casefold_get_value)),
        ('get_field_dunder_security_guard', guard(c_dunder_guard)),
        ('parse_rebuild_requires_escaped_literals', guard(c_parse_rebuild_escape)),
    ]
    assert len(results) == 10
    for k, v in results:
        print(f"{k}={'true' if v else 'false'}")
    if not all(v is True for _, v in results):
        raise SystemExit(1)


if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
used_args_mixes_int_and_str=true
manual_auto_switch_isdigit_rule=true
strict_formatter_unused_hook=true
conversion_before_spec_no_reparse=true
nested_spec_depth_limit_two=true
deep_vformat_override_unlocks_depth=true
custom_format_field_defaults=true
casefold_get_value_hook=true
get_field_dunder_security_guard=true
parse_rebuild_requires_escaped_literals=true
```

前两行揭示 `used_args` 集合与编号切换的内部判定标准。`used_args_mixes_int_and_str=true` 用 `SpyFormatter` 在 `check_unused_args` 里复制集合内容：模板同时写了数字下标、关键字字段、属性链和下标链时，`used_args` 精确等于只含整数 `0` 与字符串 `name`、`k` 三个元素的集合，元素类型集合只有 `int` 与 `str` 两类；`0.attr` 里的 `attr` 和 `k[0]` 里的下标都没有进入集合，因为 `get_field` 只返回首段 `first`。纯自动编号 `{} {}` 加上关键字字段同样往集合里放 `int` 类型的 `0`、`1`（我们额外断言了这些整数元素的 `type(u)` 严格是 `int` 而非其他），所以自定义检查器可以用 `isinstance(u, int)` 与 `isinstance(u, str)` 干净地拆成位置参数使用集合和关键字参数使用集合。`manual_auto_switch_isdigit_rule=true` 验证了一个直接从 `_vformat` 源码读出的反直觉规则：手动编号判定条件不是「字段以数字开头」，而是完整的 `field_name.isdigit()` 为真。因此 `{0}` 和 `{01}` 都会走手动分支并把 `auto_arg_index` 置为 `False`，后面再跟 `{}` 会抛 `ValueError`；但字段名是 `0.attr` 或 `0[0]` 时，因为带点号或方括号导致 `.isdigit()` 返回 `False`，`_vformat` 的两个编号检查分支**一个都不进**，既不抛混用错误也不修改自动编号游标——随后再写 `{}` 时自动游标仍是初始值 0，于是又取了 `args[0]`。我们实测 `{0.attr} {}` 的输出正是属性值后面再拼一遍 `args[0]` 本身，而不是第二个参数；反过来先写两个 `{}` 再写 `{0.attr}` 也不抛切换错误，因为 `{0.attr}` 同样绕过手动检查并直接按首段键取 `args[0]`。规则总结成一句话：只有纯数字字符串（含前导零数字串）才参与自动与手动的互斥计数，带属性或下标的字段名在状态机里被当作「命名键」处理，最后再由 `get_field` 内部拆分首段决定走 `args` 还是 `kwargs`。

第三、四行看严格参数校验与精确的转换执行顺序。`strict_formatter_unused_hook=true` 演示了可直接搬进业务代码的 `StrictFormatter`：它把 `used_args` 里的 `int` 与 `str` 分别收集成 `used_pos` 与 `used_kw`，再用 `range(len(args))` 和 `kwargs.keys()` 求差集，只要未使用的下标或键名非空就抛带明细的 `ValueError`。实测 `{0} {name}` 恰好用完两个参数时正常输出，重复引用同一个参数 `{0} {0}` 时因为 `used_args` 是 `set` 天然去重也不会误报多余或重复错误；而多传一个位置参数和 `extra` 关键字时抛出的错误消息精确列出了未用位置下标 `[1]` 和未用键列表 `['extra']`。把 `width` 放进嵌套格式说明 `{0:{width}d}` 也通过了严格检查并输出宽度 5 的右对齐数字，因为嵌套 `format_spec` 的递归 `_vformat` 共享同一个 `used_args` 集合，内部用到的 `width` 同样被 `used_args.add` 记录为已使用——`nested_spec_depth_limit_two=true` 里的 `SpyFormatter` 断言也独立确认了 `used_args` 恰好是 `{0, width}` 两个元素。`conversion_before_spec_no_reparse=true` 用事件记录子类把执行顺序抓了下来：渲染 `{0!r:>20}` 时，`convert_field` 收到的输入是原始字符串 `ab` 与转换符 `r`，而 `format_field` 收到的 `value` 已经是带引号的四字符 repr 文本、`format_spec` 是字符串 `>20`，事件序列严格是先 convert 后 format_field；用 `LiteralConvFormatter` 让 `convert_field` 返回文本 `{1}` 再配 `>{1}` 格式说明，最终输出是宽度 6 的右对齐字面量 `{1}` 字符串（前面三个空格），说明两点：一是 `convert_field` 跑在 `format_spec` 递归展开之前但转换产物本身不会再送进 `parse`/`_vformat` 当字段模板二次解析，二是展开后的 `format_spec` 最终只作为普通规格字符串交给内置 `format()` 处理。对照之下默认 `Formatter` 给不支持的 `!x` 转换符报出的正是 `Unknown conversion specifier x`。

第五到第八行覆盖递归深度、三个定制钩子与模板安全边界。`nested_spec_depth_limit_two=true` 确认默认两层嵌套 `{0:{1}}` 能把小数按第二个参数 `.2f` 格式化成 `3.14`，而三层 `{0:{1:{2}}}` 与四层嵌套都抛出完全相同的 `ValueError` 消息 `Max string recursion exceeded`。源码机制很清晰：`vformat` 调 `_vformat` 时硬编码传入 `recursion_depth` 为 `2`，每次递归进入 `format_spec` 之前把深度减一，函数入口第一行检查 `if recursion_depth < 0: raise ValueError(...)`——注意即使内层 `format_spec` 是空串也会调一次递归去展开它，所以三层字段嵌套在最内层空 spec 递归时深度变成 `-1` 触发上限。`deep_vformat_override_unlocks_depth=true` 验证了自定义子类把 `vformat` 里的初始深度参数改成 `4`（同时照旧创建 `used_args` 集合并调用 `check_unused_args`）后，三层嵌套和四层嵌套样本都能成功算出 `3.14`。这个 hack 确实有效，但它依赖带下划线的私有方法 `_vformat` 的参数位置与个数签名，跨 Python 大版本升级时必须在升级测试里重点回归。`custom_format_field_defaults=true` 演示最轻量的业务定制：子类只在 `format_spec` 为空串且值是 `float` 时把规格改成 `.2f` 再交给父类，模板 `{0} {1:.1f} {2}` 就同时实现了默认两位小数（`3.14`）、显式一位小数（`2.5`）和非浮点原样输出（`ab`），而默认 `Formatter` 第一个位置只会原样输出完整浮点精度 `3.14159`。`casefold_get_value_hook=true` 验证 `Formatter.get_field` 源码第一行就是 `self.get_value(first, args, kwargs)` 多态调用，因此子类覆写 `get_value` 对 `str` 键做大小写不敏感匹配、对 `int` 键调 `super()` 后，模板 `{name} {NAME} {0}` 在只传小写关键字时输出两个相同值再加位置参数值，缺失的无关键仍然正常抛 `KeyError`。`get_field_dunder_security_guard=true` 则给出安全警示与对策：默认 `get_field` 的 `.attr` 循环直接执行 `getattr(obj, i)`，没有任何下划线过滤，所以默认 `Formatter` 格式化 `{0.__class__.__name__}` 对整数 123 真的返回了 `int` 类名——面对不可信用户模板时，这种任意属性遍历可能被用来沿对象图探索敏感属性；我们在子类 `get_field` 里检测 `field_name` 含 `__` 就抛 `ValueError` 并阻断，正常字段如整数的 `real` 属性仍正常渲染出数值。

最后 `parse_rebuild_requires_escaped_literals=true` 记录了一个我们写探针时亲自踩出来的真实坑，对任何想做「模板预处理改写」的人价值极高。假设需求是扫描模板把字段名 `{user}` 重命名映射成 `{name}`，同时保留 `!r` 转换和嵌套或普通格式说明，很自然的思路是用 `f.parse` 遍历元组再拼回一个字符串交给 `format`。但第一次天真拼接时，把 `literal_text` 原样写回而忘记重新转义花括号，结果 `parse` 已经从字面量里把 `{{escaped}}` 解码成了单花括号字面量，拼出的中间模板里 `escaped` 两侧又变回了未转义的单个花括号；第二次送进 `format` 时它就被当成字段名去 `kwargs` 查 `escaped` 键，直接抛出 `KeyError` 且 `args` 精确为只含 `escaped` 一项。只有对每段 `literal_text` 先做把 `{` 替换成 `{{`、把 `}` 替换成 `}}` 的双写还原，再拼接 `field_name`（有 `conversion` 时补感叹号与转换符、有非空 `format_spec` 时补冒号与规格）拼成的大括号对，重建后的模板才与手工写出的目标模板字符串完全一致，最终渲染出既替换了用户字段、又原样保留字面量 `{escaped}` 文本的正确结果。这个实验也再次印证了 `parse` 的设计定位：它产出的是供渲染器消费的已解码片段流，而不是可直接无损拼接回模板源码的语法树 token，任何基于它的二次生成器都必须处理字面量反转义这一步骤。

## 注意事项与适用边界

- get_field 的下标字符串判定只调用 isdigit，不支持负数、切片冒号或表达式，也不处理引号包裹键；需要这些复杂索引时请用 f-string 或预先在 Python 代码里算好值再传给 format。
- 覆写 vformat 改大初始深度依赖私有方法 _vformat 的参数签名（含 used_args、recursion_depth 与 auto_arg_index），跨 Python 版本升级前必须跑回归测试确认私有签名未变。
- StrictFormatter 之类检查器对自动编号与手动纯数字编号记录的是 int 下标，但若字段写成带前导零的形式（如 01）仍映射到整数 1；检查自定义属性对象时要注意其字段首段是否也是数字。
- 不要把不可信用户模板直接交给默认 Formatter 渲染敏感对象：默认属性访问允许 __class__ 等名称，且模板里索引键名解析不受引号保护，务必在外层做白名单或拦截双下划线字段。

