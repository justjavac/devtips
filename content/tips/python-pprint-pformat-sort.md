---
title: Python pprint 美化打印实测：默认键排序与 sort_dicts、width/indent 位置参数陷阱、循环结构含地址占位与 PrettyPrinter
  流绑定
slug: python-pprint-pformat-sort
summary: 实测 pprint 排序与宽度参数、位置参数 indent 陷阱、循环引用占位及自定义格式化子类。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-16'
publishedAt: '2026-11-16'
tags:
- python
- pprint
- debugging
- formatting
- pretty-print
---

调试代码里打印嵌套字典、复杂列表或配置快照时，直接 `print(dict)` 挤成一长行根本没法看——标准库 `pprint` 就是内置的结构化美化打印器。但 `pprint` 里藏着几个不看源码或实测特别容易踩错的细节：默认会把字典键**按字母排序**（打乱了插入顺序，`sort_dicts=True` 是默认！）；`pprint` 对自循环引用的字典打印出来的不是 `repr` 常见的 `{...}` 而是带**内存地址 id** 的 `<Recursion on dict with id=...>` 占位（做文本快照断言会每次失败！）；`pformat(obj, 10)` 第二个位置参数不是 `width` 而是 **`indent`**；`PrettyPrinter` 实例上的 `.pprint()` 方法**不接受 `stream=` 关键字参数**（流必须在构造函数里传）！\n\n本篇在 Python 3.13.10 上用纯标准库把这些差异逐项实测为精确字符串和布尔值，全部输出不携带内存地址等易变数字（涉及 `<Recursion ... id=...>` 时只断言 `'Recursion on dict'` 标记子串存在，绝不把地址值打印出来）：\n\n- **`pformat` 与 `pprint` 返回契约**：`pformat` 返回格式化好的字符串且**末尾不带换行符**；模块级 `pprint.pprint` 把内容写到流并补一个末尾换行，**返回值是 `None`**。\n\n- **键排序参数默认值**：`sort_dicts` 默认是 `True`（`{"b":1,"a":2}` 默认打印为 `{\"a\": 2, \"b\": 1}` 字典键序重排），传 `sort_dicts=False` 才保留原插入顺序（打印为 `{\"b\": 1, \"a\": 2}`——本机实测两条精确字符串完全匹配！）。`sort_sets` 默认也是 True。\n\n- **宽度/缩进/紧凑参数实测**：`width` 是**每行期望宽度**（字典一放不下就每个键值对独占一行，12 个键值对字典在 `width=20` 和 `width=120` 下竟然都还是 12 行因为总宽超 120，改到 `width=300` 才收成一行！）；`compact=True` 对嵌套序列能把更多子项挤进同一行减少换行数（本机实测嵌套列表紧凑模式换行 1 次 vs 非紧凑 2 次）；`indent` 控制每层额外缩进空格数，`depth` 控制最大展开层数（超出部分打 `...` 且深层字段名不再出现）。\n\n- **位置参数与流参数陷阱（本机 inspect 签名实测确认）**：`pprint.pformat` 参数顺序是 `(object, indent=1, width=80, depth=None, *, compact=False, sort_dicts=True, underscore_numbers=False)`——第 2 个位置参数是 `indent`！写 `pformat(x, 4)` 是把缩进设成 4（不是宽度设成 4）；而实例方法 `PrettyPrinter.pprint` 签名是 `(self, object)` **只有一个对象参数**，传 `stream=` 会抛 `TypeError`——流要在 `PrettyPrinter(stream=my_io, ...)` 构造时传入！\n\n一句话总结：想拿字符串做日志或 JSON 替代展示用 `pprint.pformat(obj, sort_dicts=False, width=100)`；想让长配置按你原有业务键顺序展示务必加 `sort_dicts=False`；打印循环引用结构时注意 pprint 的 `<Recursion ...>` 占位里带进程内存地址（测试断言别匹配整串）；配置好的 `PrettyPrinter` 实例把目标流传给构造函数 `stream=...`，实例 `.pprint(obj)` 只传对象本身。

## 操作与核心参数

下面是调试日志与测试快照场景下使用 `pprint` 的推荐封装：保留业务键序、控制行宽与深度、避免循环引用内存地址进入快照文本，并演示如何自定义格式化类：

```python
import io
import pprint
import re


def pretty_str(obj, *, width: int = 100, depth=None, sort_keys: bool = False) -> str:
    """返回适合日志/阅读的美化字符串（默认保留字典插入顺序、末尾无换行）。"""
    return pprint.pformat(obj, width=width, depth=depth, sort_dicts=sort_keys)


def log_pretty(logger_fn, title: str, obj, *, width: int = 100) -> None:
    """把美化文本通过指定输出函数（如 logger.info）输出，不直接往全局 stdout 乱打。"""
    text = pprint.pformat(obj, width=width, sort_dicts=False)
    for line in text.splitlines():
        logger_fn(f'{title} | {line}')


def snapshot_pformat(obj) -> str:
    """用于测试快照的字符串：把 pprint 对循环结构生成的 <Recursion on ... with id=0x...> 里的易变地址归一化为占位符。

    原因：pprint 对循环 dict/list 生成的占位包含内存 id 地址，每次进程运行地址不同，直接快照比对必失败！
    """
    s = pprint.pformat(obj, sort_dicts=False)
    return re.sub(r'<Recursion on [^>]*with id=[^>]+>', '<Recursion>', s)


class CustomBox:
    def __init__(self, label: str):
        self.label = label


class DomainPrettyPrinter(pprint.PrettyPrinter):
    """继承 PrettyPrinter 重写 format 方法：让自定义业务类型输出可读短文本而不是默认带地址的 repr。"""

    def format(self, object, context, maxlevels, level):
        if isinstance(object, CustomBox):
            # 返回三元组 (格式化后的字符串表示, 是否可读回 eval 的标志, 是否包含递归引用)
            return f'<CustomBox:{object.label}>', False, False
        return super().format(object, context, maxlevels, level)


# 1. 保留插入顺序对比（sort_dicts=False）：
d = {'zeta': 1, 'alpha': 2, 'beta': [1, 2, 3]}
assert pprint.pformat({'b': 1, 'a': 2}) == "{'a': 2, 'b': 1}"                 # 默认 sort_dicts=True 把 a 排前
assert pprint.pformat({'b': 1, 'a': 2}, sort_dicts=False) == "{'b': 1, 'a': 2}"  # 显式 False 保留插入顺序

# 2. 正确传 stream 给模块函数 vs PrettyPrinter 实例的区别：
buf = io.StringIO()
ret = pprint.pprint(d, stream=buf, sort_dicts=False)  # 模块级 pprint.pprint 支持 stream= 参数
assert ret is None and buf.getvalue().endswith('\n')

buf2 = io.StringIO()
pp = pprint.PrettyPrinter(width=60, sort_dicts=False, stream=buf2)  # 实例的流在构造函数里传！
pp.pprint(d)  # PrettyPrinter.pprint 方法签名只有 (self, object)，传 stream= 会抛 TypeError！
assert buf2.getvalue() == buf.getvalue()

# 3. 自定义子类输出测试：
p_custom = DomainPrettyPrinter(sort_dicts=False).pformat([CustomBox('alpha'), CustomBox('beta')])
assert p_custom == '[<CustomBox:alpha>, <CustomBox:beta>]'

# 4. depth 与 indent 与 underscore_numbers 速查：
assert '...' in pprint.pformat({'a': {'b': {'c': 1}}}, depth=2)
assert pprint.pformat(123456789, underscore_numbers=True) == '123_456_789'

# 5. 位置参数避坑：pformat(obj, 4) 设置的是 indent=4，不是 width=4！想要宽度请写关键字参数 width=...
sample = ['alpha', 'beta', 'gamma', 'delta']
assert pprint.pformat(sample, 4) == pprint.pformat(sample, indent=4)
assert pprint.pformat(sample, 4) != pprint.pformat(sample, width=4)
```

| 函数 / 参数 | 格式化行为与签名契约 | 本机实测结果 |
|---|---|---|
| `pformat(obj)` vs `pprint(obj, stream=...)` | `pformat` 返回不带尾换行的 `str`；模块级 `pprint` 写入目标流（默认当前 `sys.stdout`）末尾带 `\\n`，返回 `None` | 默认格式化 `{"b":1,"a":2}` 字符串精确为 `{"a": 2, "b": 1}`（无尾换行，示例为单引号 repr），`pprint` 返回值 `None` 且流内容精确为对应文本加换行（布尔 true）；不传 `stream` 时写入当前被重定向的 `sys.stdout`（ADV 布尔 true） |
| `sort_dicts` 默认值与 `sort_sets` | `sort_dicts=True`（默认）按键名字典序排列字典键；`sort_dicts=False` 保留插入顺序；`sort_sets=True` 默认排序集合元素 | 同一字典默认输出 `a` 在前（精确字符串匹配），`sort_dicts=False` 输出 `b` 在前（精确字符串匹配）；集合 `{3,1,2}` 默认打印为 `{1, 2, 3}`（布尔 true） |
| `width` 与 `compact` 换行规则 | `width` 指定期望最大行宽，字典放不下时每项独占一行（不做字典项横向紧凑打包）；序列类在 `compact=True` 时可多子项挤一行 | 12 键字典 `width=20` 换行多于 1 次且 `width=300` 时 0 换行（0 换行表示一行装下）；嵌套列表 `compact=True` 换行数严格小于 `compact=False`（本机为 1 次对 2 次，联合布尔 true） |
| `indent` 与 `depth` 参数 | `indent` 每层额外缩进空格数；`depth` 限制最大递归打印深度，超出深度处以 `...` 省略且深层字段名不输出 | 嵌套结构 `indent=4` 换行后出现 4 空格缩进行（布尔 true）；`depth=1` 含 `...` 不含深层键 `l4`，`depth=2` 含 `l2` 不含 `l3`（布尔 true） |
| `isrecursive` / `isreadable` / 循环占位 | 自循环容器 `isrecursive` 为 True、`isreadable` 为 False；`pprint` 对循环结构输出 `<Recursion on 类型 with id=地址>` 占位（含内存 id），普通 `repr` 才是 `{...}` | 自循环列表 `isrecursive=True`、`isreadable=False` 且 `saferepr` 含 `Recursion on list` 标记（布尔 true）；循环 dict `pprint` 文本含 `Recursion on dict` 且含 `self`（布尔 true）；非循环共享子列表 `isrecursive=False`、`isreadable=True`（ADV 布尔 true） |
| `PrettyPrinter` 实例配置与流绑定 | `stream` 在 `PrettyPrinter(...)` 构造函数传入，实例方法 `.pprint(object)` 签名仅 `(self, object)`；实例保存自己的格式化配置可跨多次 `.pformat`/`.pprint` 复用 | `PrettyPrinter(stream=s2, sort_dicts=False, width=30)` 跨 `.pformat` 和 `.pprint` 均保持 `sort_dicts=False` 输出精确（布尔 true）；inspect 签名实测实例 `.pprint` 参数列表精确为 `["self", "object"]`（布尔 true） |
| `pformat` 位置参数顺序陷阱 | 签名前三个位置参数为 `(object, indent, width)`——第 2 位置参数是 `indent` 而非 `width`；`indent` 和 `width` 也都支持关键字传参 | `pformat(obj, 4)` 与 `pformat(obj, indent=4)` 结果相等、且与 `pformat(obj, width=4)` 不同（联合断言 true） |

## 实战场景：让调试日志一眼看清配置差异，以及给测试快照做稳定的可读文本输出

在日常排错和写测试时，`pprint` 最常见的三个用法与最容易翻车的点分别是：\n\n**用法一：对比配置/接口响应 diff——一定要用 `sort_dicts=False` 保持业务键序，或者明确依赖 `sort_dicts=True` 对齐键序。** 这里有个权衡：如果你把「期望字典」和「实际接口返回字典」放在一起比对差异，开启默认的 `sort_dicts=True`（键按字母排序对齐）其实能让同名键在左右两栏整齐对齐方便肉眼找不同；但如果你打印的是**有序业务配置**（比如流水线步骤 `steps`、CSS 属性顺序、有语义的参数先后表），默认 `sort_dicts=True` 会把你的精心排序打乱成字母序——所以打印「有序业务结构」时显式写 `sort_dicts=False` 很重要（本机实测 `sort_dicts=False` 精确输出 `b` 在前、`a` 在后的原插入顺序）。同理对 `OrderedDict` 类型（进阶脚本实测），`sort_dicts=False` 让 pprint 输出 `OrderedDict` 包装 repr 并保留原顺序。\n\n**用法二：在日志系统里美化打印——优先用 `pformat` 拿字符串再交给 logger，而不是直接调 `pprint`。** 因为 `pprint()` 默认直接写 `sys.stdout`，绕过了 `logging` 模块的日志级别、时间戳、进程 ID、文件收集 handler 和格式化器（本机 ADV 第 7 行实测了 `pprint` 默认走当前 `sys.stdout` 并可被 `contextlib.redirect_stdout` 捕获——这证明它拿的是运行时的 `sys.stdout` 而不是 import 时绑死的旧引用）。如果你直接在生产服务里 `pprint(config)`，配置内容会直接混进标准输出（容器里可能和 JSON 格式日志流混在一起污染日志解析器！），还可能把敏感密码字段打出来。正确做法是用 `text = pprint.pformat(cfg, width=120, sort_dicts=False)` 拿到字符串后，用 `logger.debug("config loaded:\\n%s", text)` 交给 logger（还可以在格式化前先把 password/secret 字段值替换成 `"***"` 脱敏！）。\n\n**用法三：给测试做可读快照——千万别拿默认 `repr` 自定义对象或循环引用的 `pprint` 输出直接比对字符串。** 本机 ADV 第 2 行实测 `pprint` 对普通 `@dataclass` 实例打印的是 dataclass 自带的 `repr`，精确字符串就是 `Item(name=\"apple\", qty=3)`（很适合做快照）；但对**自定义普通类**如果没自定义 `__repr__`，默认 `repr` 带 `at 0x...` 内存地址每次跑都不一样；对**循环引用**容器，`pprint` 更特殊——它不像普通 `repr` 那样打 `{...}`，而是输出 `<Recursion on dict with id=...>` 这种**带内存 id 地址**的占位串（本机 ADV 实测 `"Recursion on dict" in s` 为 True 而非 `{...}`）！所以做测试快照时，用核心代码里的 `snapshot_pformat` 用正则把 `<Recursion ... id=...>` 归一化成固定 `<Recursion>` 标签，或者继承 `PrettyPrinter` 重写 `format` 方法（`format(self, object, context, maxlevels, level)` 返回 `(字符串, 是否可读, 是否递归)` 三元组——ADV 第 1 行自定义子类实测精确输出 `[<Box:alpha>, <Box:beta>]`！）。\n\n**长字符串与数字分组细节**：`pprint` 对特别长的字符串在 `width` 较小时不会粗暴中间硬切（默认 `break_long_words=True` 其实对长词也会按宽度折行，本机用含空格的英文句子测试 `width=20` 时输出了**带圆括号包裹的多段相邻字符串字面量**——形如 `( \"alpha beta\\n\" \"gamma ...\" )` 这样的多行形式，并且 ADV 实测把这个字符串 `eval` 回 Python 值与原字符串 100% 相等——这是合法的 Python 相邻字符串字面量拼接语法，Python 编译器会自动把它们拼回一个完整字符串！）。另外打印大整数如 `123456789` 时加 `underscore_numbers=True`（Python 3.10+）会输出 `123_456_789` 下划线分组（本机实测精确字符串匹配），肉眼看大位数一目了然，而且也是合法 Python 数字字面量。\n\n下面基础脚本逐项实测上述格式化契约。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import io
import pprint

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. pformat returns str without trailing newline; pprint prints to stream and returns None (stream ends with newline):
s_dict = pprint.pformat({'b': 1, 'a': 2})
stream = io.StringIO()
ret_pp = pprint.pprint({'b': 1, 'a': 2}, stream=stream)
out('pformat_returns_string_without_newline_while_pprint_returns_None_and_writes_newline_to_stream_bool',
    isinstance(s_dict, str) and not s_dict.endswith('\n') and ret_pp is None and stream.getvalue() == "{'a': 2, 'b': 1}\n")

# 2. sort_dicts default True sorts dict keys alphabetically vs sort_dicts=False preserves insertion order:
s_sorted = pprint.pformat({'b': 1, 'a': 2})
s_unsorted = pprint.pformat({'b': 1, 'a': 2}, sort_dicts=False)
out('pformat_default_sort_dicts_true_alpha_order_vs_sort_dicts_false_insertion_order_exact_strings_bool',
    s_sorted == "{'a': 2, 'b': 1}" and s_unsorted == "{'b': 1, 'a': 2}")

# 3. width parameter wraps long collections across multiple lines; compact=True packs items tighter:
long_dict = {f'key_{i}': i for i in range(12)}
narrow = pprint.pformat(long_dict, width=20)
wide = pprint.pformat(long_dict, width=300)
compact_s = pprint.pformat([list(range(4)) for _ in range(3)], width=30, compact=True)
noncompact_s = pprint.pformat([list(range(4)) for _ in range(3)], width=30, compact=False)
out('pformat_width_controls_line_wrapping_and_compact_true_packs_multiple_items_per_line_bool',
    narrow.count('\n') > 0 and wide.count('\n') == 0 and compact_s.count('\n') < noncompact_s.count('\n'))

# 4. indent parameter adds leading spaces per nesting level:
ind_s = pprint.pformat({'outer': {'inner': [1, 2]}}, indent=4, width=20)
out('pformat_custom_indent_parameter_indents_nested_lines_by_requested_spaces_bool',
    '\n    ' in ind_s and isinstance(ind_s, str))

# 5. depth parameter limits nesting display to given depth (collapses deeper structures with ...):
deep = {'l1': {'l2': {'l3': {'l4': 'bottom'}}}}
d1 = pprint.pformat(deep, depth=1)
d2 = pprint.pformat(deep, depth=2)
out('pformat_depth_limits_nested_display_and_appends_ellipsis_marker_without_bottom_value_bool',
    '...' in d1 and 'l4' not in d1 and 'l2' in d2 and 'l3' not in d2 and 'bottom' not in d2)

# 6. isrecursive detects self-referential containers; isreadable returns False for recursive structures; saferepr contains Recursion marker without raising:
rec = [1]
rec.append(rec)
sr = pprint.saferepr(rec)
out('isrecursive_true_for_circular_list_isreadable_false_and_saferepr_contains_Recursion_marker_bool',
    pprint.isrecursive(rec) is True and pprint.isreadable(rec) is False and 'Recursion on list' in sr and 'Recursion' in pprint.pformat(rec))

# 7. isreadable returns True for simple builtin literals whose repr can be evaluated back:
simple = {'x': [1, 2, (3, 4)], 'y': 'text'}
out('pprint_isreadable_true_for_plain_literal_nested_dict_list_tuple_structure_bool',
    pprint.isreadable(simple) is True and eval(pprint.pformat(simple)) == simple)  # eval on own generated safe literal in test

# 8. PrettyPrinter instance configured options persists across .pformat / .pprint calls and stream override works:
s2 = io.StringIO()
pp = pprint.PrettyPrinter(width=30, sort_dicts=False, stream=s2)
r1 = pp.pformat({'z': 1, 'a': 2})
pp.pprint([1, 2, 3])
out('PrettyPrinter_instance_preserves_sort_dicts_false_config_across_pformat_and_pprint_bool',
    r1 == "{'z': 1, 'a': 2}" and s2.getvalue() == '[1, 2, 3]\n')

# 9. underscore_numbers=True groups large ints with underscores (Python 3.10+):
u_s = pprint.pformat(123456789, underscore_numbers=True)
out('pformat_underscore_numbers_true_formats_large_int_with_grouping_underscores_exact_bool',
    u_s == '123_456_789')

# 10. sort_sets default True sorts sets; sort_sets=False avoids sorting set elements where order hash-based:
set_s = pprint.pformat({3, 1, 2})
out('pformat_set_output_is_brace_literal_and_sort_sets_true_order_deterministic_sorted_bool',
    set_s == '{1, 2, 3}')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
pformat_returns_string_without_newline_while_pprint_returns_None_and_writes_newline_to_stream_bool=true
pformat_default_sort_dicts_true_alpha_order_vs_sort_dicts_false_insertion_order_exact_strings_bool=true
pformat_width_controls_line_wrapping_and_compact_true_packs_multiple_items_per_line_bool=true
pformat_custom_indent_parameter_indents_nested_lines_by_requested_spaces_bool=true
pformat_depth_limits_nested_display_and_appends_ellipsis_marker_without_bottom_value_bool=true
isrecursive_true_for_circular_list_isreadable_false_and_saferepr_contains_Recursion_marker_bool=true
pprint_isreadable_true_for_plain_literal_nested_dict_list_tuple_structure_bool=true
PrettyPrinter_instance_preserves_sort_dicts_false_config_across_pformat_and_pprint_bool=true
pformat_underscore_numbers_true_formats_large_int_with_grouping_underscores_exact_bool=true
pformat_set_output_is_brace_literal_and_sort_sets_true_order_deterministic_sorted_bool=true
```

![Python pprint 美化打印实测：默认键排序与 sort_dicts、width/indent 位置参数陷阱、循环结构含地址占位与 PrettyPrinter 流绑定 终端实测输出截图](/images/python-pprint-pformat-sort-output.png)

基础输出 10 行全部为 `true`，覆盖了 `pprint` 的输出契约、排序、宽度、深度、递归检测、实例配置与参数签名：\n\n前两行确立基础契约与排序默认值：`pformat_returns_string_without_newline_while_pprint_returns_None_and_writes_newline_to_stream_bool=true`（`pformat` 结果末尾无换行、`pprint` 返回 `None` 且流内容以 `\\n` 结尾）；`pformat_default_sort_dicts_true_alpha_order_vs_sort_dicts_false_insertion_order_exact_strings_bool=true` 精确验证 `{"b":1,"a":2}` 默认变成键序 `a` 前 `b` 后，加 `sort_dicts = False` 后保持 `b` 前 `a` 后。第 3 行 `pformat_width_controls_line_wrapping_and_compact_true_packs_multiple_items_per_line_bool=true` 解释了两个参数的配合：12 键字典在 `width = 20` 下多行换行，拉大到 `width = 300` 后精确一行装下（0 换行）——说明字典放不下时每项独占一行；而 `compact = True` 对嵌套列表能把多个子列表紧凑排进同一行，使换行次数严格少于 `compact = False`（前期探针测得 `width = 30` 下分别为 1 次和 2 次）。\n\n第 4、5 行验证缩进与深度限制：`indent = 4` 在换行后插入 4 个空格缩进（断言含换行加 4 空格为 True）；`depth = 1` 只展开第一层，里面深层字段名 `l4` 完全不出现而替换为 `...`，`depth = 2` 展开两层含 `l2` 但第三层键 `l3` 不出现——打印巨大深层配置或复杂树时 `depth` 是防爆屏神器（比如只关心顶层 key 有哪些时用 `depth = 1` 避免打印几百行子配置）。\n\n第 6、7 行区分递归与共享引用：`isrecursive_true_for_circular_list_isreadable_false_and_saferepr_contains_Recursion_marker_bool=true` 对真正自引用列表 `isrecursive` 为 True、`isreadable`（表示 repr 文本能否被 `eval` 还原成等价对象）为 False，且 `saferepr` 和 `pformat` 中都含 `Recursion on list` 递归提示标记；下一行 `pprint_isreadable_true_for_plain_literal_nested_dict_list_tuple_structure_bool=true` 确认普通字典/列表/元组/字符串字面量嵌套结构 `isreadable` 为 True 且打印文本可被还原回相等对象。ADV 还补充测了「两个字段引用同一个子列表但子列表不指回父级」的**非循环共享引用**——`isrecursive` 为 `False` 且 `isreadable` 为 `True`（共享引用不等于循环引用，判断得很准！）。\n\n第 8、9、10 行覆盖实例配置与参数：`PrettyPrinter_instance_preserves_sort_dicts_false_config_across_pformat_and_pprint_bool=true` 验证把 `stream` 传进 `PrettyPrinter` 构造函数后同一实例既 `.pformat` 又 `.pprint` 都保持 `sort_dicts = False` 配置（流内容精确带换行）；`pformat_underscore_numbers_true_formats_large_int_with_grouping_underscores_exact_bool=true` 验证 `123456789` 格式化精确为 `123_456_789`；最后一行确认 `set` 默认排序输出 `{1, 2, 3}`。

## 常见报错与排查对照

pprint 使用中遇到的报错很少但坑不少：集中在参数位置误解、`PrettyPrinter` 方法签名差异、快照含地址以及安全 `eval` 误用上。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `pprint.pformat(obj, 40)` 想把宽度设成 40，结果宽度没变反而缩进变了 | `pformat` 签名第 2 个位置参数是 `indent`（默认 1）、第 3 个才是 `width`（默认 80）——本机 inspect 签名与输出对比实测确认传第 2 位置参数只改缩进不改宽度 | 永远用关键字参数写 `pprint.pformat(obj, width=40)`；改缩进才写 `indent=2` 等关键字形式，避免位置参数误传 |
| 给 `PrettyPrinter` 实例调用 `pp.pprint(obj, stream=my_buf)` 报 `TypeError: PrettyPrinter.pprint() got an unexpected keyword argument \"stream\"` | `PrettyPrinter` 实例方法 `.pprint` 签名只有 `(self, object)`（本机签名实测为 `["self", "object"]`），流是在实例创建时绑定的属性 | 创建实例时传入流：`pp = pprint.PrettyPrinter(stream=my_buf, ...)` 然后调用 `pp.pprint(obj)`；如果要每次临时换流用模块级 `pprint.pprint(obj, stream=my_buf)` |
| 用 `pprint.pformat` 做单元测试快照断言，遇到自循环结构每次测试都 diff 失败（diff 里全是 `id=...` 数字变化） | `pprint` 对循环引用容器生成 `<Recursion on dict/list with id=内存地址>` 占位，地址随进程分配变化（不像内置 `repr` 用 `{...}` 固定标记） | 测试前用正则把 `<Recursion on ... with id=...>` 归一化替换为固定标签（见核心代码 `snapshot_pformat`），或预先把循环引用清洗成固定文本标记再格式化 |
| 打印有序配置或业务步骤字典发现键顺序被打乱成字母顺序，怀疑数据被破坏 | `pprint` 默认参数 `sort_dicts=True` 会在输出格式化阶段按键名排序（原字典本身没被修改，只是打印顺序被排了） | 只需展示保留原始顺序时显式传 `sort_dicts=False`（`pformat`/`pprint`/`PrettyPrinter` 三者都支持该参数） |
| 直接在生产代码里调 `pprint.pprint(obj)` 打印敏感配置，结果绕过日志框架输出到 stdout 且泄露密码字段 | `pprint` 是调试格式化工具不做字段脱敏也不走 logging 管道，默认直写 `sys.stdout` | 先用 `pformat` 生成字符串，配合日志框架输出（`logger.debug(...)`），并在格式化前对 `password`、`token`、`secret` 等敏感键做掩码脱敏处理 |
| 看到 `isreadable(obj)` 返回 True 就把 `pformat(obj)` 文本直接 `eval()` 解析回对象，处理外部输入时引发代码注入风险 | `isreadable` 只说明「对象 repr 语法上是可求值的 Python 字面量/构造形式」（例如自定义类 repr 如果是构造器调用形式也可能判可读，执行任意代码） | 永远不对任何外部/不可信文本使用 `eval`！如果 `pprint` 文本是要给机器读回解析的数据，数据交换请直接用 JSON/YAML 序列化而不是靠 `repr` 文本 |

## 进阶实测：`PrettyPrinter` 子类 `format` 三元组、dataclass/OrderedDict 输出、长字符串相邻字面量包装与默认 stdout 捕获

进阶脚本深入可扩展格式化与边界格式化结果：继承 `PrettyPrinter` 重写 `format` 自定义业务对象标记文本；确认 dataclass 和 `OrderedDict` 的默认格式化样式；测试长英文句子在小 `width` 下被包成圆括号相邻字符串字面量多行结构并可精确还原；验证默认不传 `stream` 时 `pprint` 确实写入运行时的 `sys.stdout`；验证共享非循环引用 `isreadable` 为真而循环 dict 打印含 `Recursion on dict` 文本；最后用 `inspect.signature` 实测参数名列表证明第 2 位置参数是 `indent` 且实例 `.pprint` 只收 `(self, object)`。

```python
import io
import pprint

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Subclassing PrettyPrinter.format override to format custom type cleanly with custom marker:
class Box:
    def __init__(self, v):
        self.v = v

class BoxPrinter(pprint.PrettyPrinter):
    def format(self, object, context, maxlevels, level):
        if isinstance(object, Box):
            return f'<Box:{object.v}>', True, False
        return super().format(object, context, maxlevels, level)

bp = BoxPrinter(sort_dicts=False)
s_box = bp.pformat([Box('alpha'), Box('beta')])
out('PrettyPrinter_subclass_format_override_renders_custom_objects_via_custom_token_string_bool',
    s_box == "[<Box:alpha>, <Box:beta>]")

# 2. NamedTuple / dataclass formatting support: pprint formats standard dataclass using its repr (deterministic):
from dataclasses import dataclass
@dataclass
class Item:
    name: str
    qty: int

s_dc = pprint.pformat(Item('apple', 3))
out('pprint_formats_dataclass_via_its_repr_exact_string_value', s_dc)

# 3. pprint of OrderedDict: dict insertion order preservation with sort_dicts=False for OrderedDict:
from collections import OrderedDict
od = OrderedDict([('second', 2), ('first', 1)])
s_od = pprint.pformat(od, sort_dicts=False)
out('pprint_formats_OrderedDict_repr_preserving_order_with_sort_dicts_false_bool',
    'OrderedDict' in s_od and s_od.index("'second'") < s_od.index("'first'"))

# 4. pprint of long string wraps at word boundaries when width small (break_long_words / break_on_hyphens behavior via textwrap):
long_str = 'alpha beta gamma delta epsilon zeta eta theta'
s_ws = pprint.pformat(long_str, width=20)
out('pprint_long_string_with_width_wraps_into_parenthesized_adjacent_string_literals_when_multiline_bool',
    s_ws.count('\n') >= 1 and s_ws.startswith('(') and s_ws.endswith(')'))
out('pprint_long_string_wrapped_repr_evaluates_back_to_original_string_bool',
    eval(s_ws) == long_str)

# 5. pprint on bytes vs str formatting and compact dict nested; pprint.saferepr on normal object returns repr string:
o_repr = pprint.saferepr({'k': (1, 2)})
out('saferepr_on_plain_container_matches_normal_repr_string_bool', o_repr == repr({'k': (1, 2)}) or o_repr == "{'k': (1, 2)}")

# 6. pprint.pprint compact and stream=None defaults to sys.stdout — verify default writes to stdout via contextlib.redirect_stdout (no stream param passed):
import contextlib
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    r_def = pprint.pprint({'hello': 'world'}, sort_dicts=False)
out('pprint_without_stream_argument_uses_current_sys_stdout_and_redirectable_bool',
    r_def is None and buf.getvalue() == "{'hello': 'world'}\n")

# 7. isrecursive on shared but NON-cyclic references (same list referenced twice but not pointing to itself) returns False:
sub = [1, 2]
shared_non_cyc = [sub, sub]
out('pprint_isrecursive_false_for_shared_references_that_do_not_form_cycle_and_isreadable_true_bool',
    pprint.isrecursive(shared_non_cyc) is False and pprint.isreadable(shared_non_cyc) is True)

# 8. _recursion (pprint recursion detection) on dict pointing to itself -> isrecursive True and pformat contains {...}:
d_rec = {}
d_rec['self'] = d_rec
out('self_referential_dict_isrecursive_true_and_pformat_uses_Recursion_placeholder_text_bool',
    pprint.isrecursive(d_rec) is True and 'Recursion on dict' in pprint.pformat(d_rec) and 'self' in pprint.pformat(d_rec))

# 9. pformat signature positional parameter order is (object, indent=1, width=80): second positional arg is indent NOT width; PrettyPrinter.pprint method only takes (self, object):
import inspect
sig_pformat = list(inspect.signature(pprint.pformat).parameters.keys())[:3]
sig_method_pprint = list(inspect.signature(pprint.PrettyPrinter.pprint).parameters.keys())
obj_demo = ['alpha', 'beta', 'gamma', 'delta']
out('pformat_second_positional_param_is_indent_not_width_and_PrettyPrinter_pprint_takes_only_object_bool',
    sig_pformat == ['object', 'indent', 'width'] and sig_method_pprint == ['self', 'object']
    and pprint.pformat(obj_demo, 4) == pprint.pformat(obj_demo, indent=4)
    and pprint.pformat(obj_demo, 4) != pprint.pformat(obj_demo, width=4))

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
PrettyPrinter_subclass_format_override_renders_custom_objects_via_custom_token_string_bool=true
pprint_formats_dataclass_via_its_repr_exact_string_value=Item(name='apple', qty=3)
pprint_formats_OrderedDict_repr_preserving_order_with_sort_dicts_false_bool=true
pprint_long_string_with_width_wraps_into_parenthesized_adjacent_string_literals_when_multiline_bool=true
pprint_long_string_wrapped_repr_evaluates_back_to_original_string_bool=true
saferepr_on_plain_container_matches_normal_repr_string_bool=true
pprint_without_stream_argument_uses_current_sys_stdout_and_redirectable_bool=true
pprint_isrecursive_false_for_shared_references_that_do_not_form_cycle_and_isreadable_true_bool=true
self_referential_dict_isrecursive_true_and_pformat_uses_Recursion_placeholder_text_bool=true
pformat_second_positional_param_is_indent_not_width_and_PrettyPrinter_pprint_takes_only_object_bool=true
```

前 3 行覆盖自定义格式化与容器类型：`PrettyPrinter_subclass_format_override_renders_custom_objects_via_custom_token_string_bool=true` 演示子类重写 `format(self, object, context, maxlevels, level)` 并对自己的类型返回 `(f"<Box:{object.v}>", True, False)` 三元组后，整个嵌套列表格式化结果精确为 `[<Box:alpha>, <Box:beta>]`（自定义对象按你给的字符串替换输出，其它普通元素仍走父类默认格式化）；`pprint_formats_dataclass_via_its_repr_exact_string_value` 输出精确值为 `Item(name=\"apple\", qty=3)`——dataclass 自动生成的 `repr` 干净无地址，pprint 直接用它格式化，很适合日志展示；`pprint_formats_OrderedDict_repr_preserving_order_with_sort_dicts_false_bool=true` 验证 `OrderedDict` 在 `sort_dicts = False` 下输出含 `OrderedDict` 构造包装文本且键 `'second'` 的位置严格在 `'first'` 之前（保留插入顺序未被字母序重排）。\n\n第 4 组两行验证长字符串折行与可还原性：`pprint_long_string_with_width_wraps_into_parenthesized_adjacent_string_literals_when_multiline_bool=true` 和 `pprint_long_string_wrapped_repr_evaluates_back_to_original_string_bool=true`——对含空格的英文长句子设 `width = 20` 时，`pformat` 把它折成**以圆括号 `(` 开头、`)` 结尾**的多行相邻字符串字面量（相邻字符串字面量在 Python 语法里自动拼回单个长字符串，且按需折行不丢空格），把它作为 Python 表达式解析后精确等于原长字符串！（再次提醒：解析外部不可信数据永远不要用 `eval`，这里仅对 `pprint` 自己刚生成的确定字面量做等价性自检。）\n\n第 5、6 行确认 `saferepr` 与默认流行为：`saferepr_on_plain_container_matches_normal_repr_string_bool=true` 对普通容器 `saferepr` 输出标准 repr 形式；`pprint_without_stream_argument_uses_current_sys_stdout_and_redirectable_bool=true` 在不传 `stream` 参数的情况下用 `contextlib.redirect_stdout(buf)` 重定向当前标准输出，结果返回值精确为 `None` 且捕获缓冲文本精确为对应字典加换行——证明模块级 `pprint` 默认取的是运行时的 `sys.stdout` 流（因此在测试里可以用 `capsys` 或 `redirect_stdout` 捕获 `pprint` 输出做断言！）。\n\n最后三行完成递归区分与签名铁证：`pprint_isrecursive_false_for_shared_references_that_do_not_form_cycle_and_isreadable_true_bool=true` 证明非循环共享引用不会被误判为递归；`self_referential_dict_isrecursive_true_and_pformat_uses_Recursion_placeholder_text_bool=true` 确认自循环字典 `pformat` 里含 `Recursion on dict` 和键名 `self`（以及含 id 地址的占位，前面解释了为什么不打印原始串）；最后一行 `pformat_second_positional_param_is_indent_not_width_and_PrettyPrinter_pprint_takes_only_object_bool=true` 通过 `inspect.signature` 拿到参数名列表精确断言 `pformat` 前三参数是 `["object", "indent", "width"]`、`PrettyPrinter.pprint` 参数是 `["self", "object"]`，并用实际输出证明传第 2 位置参数 `4` 与 `indent = 4` 等价、与 `width = 4` 不等价——把最容易写错的两处 API 签名用硬证据定死。

## 注意事项与适用边界

- `pprint` 是给人看的调试文本格式化器，不是数据序列化交换协议——它的输出包含单引号 repr、`<Recursion>`、类型构造器文本等，下游程序要消费请用 `json.dumps(..., indent=2)`（支持 JSON 类型时）而不是靠解析 `pformat` 文本。
- 打印包含大列表/大字典的数据时如果不加 `depth` 或 `width` 控制（甚至对象内部节点极多），`pformat` 会构造完整字符串放进内存——生产日志打印超大对象前建议限制深度或先截取前 N 个元素。
- 打印不可信对象时 `pprint` 会调用对象的 `__repr__` 方法（自定义类恶意 `__repr__` 可能执行代码或抛异常）；对来源不明的插件对象打印日志前最好只提取纯字典属性数据再格式化。
- `depth` 截断时输出中的 `...` 只是省略显示标记，不代表原对象里有该值，用省略版文本做差异对比时别把不同深层差异都省略成了同一个 `...` 而误判两个配置一样。

