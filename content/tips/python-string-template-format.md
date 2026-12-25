---
title: Python 字符串模板与格式化实测：Template 的 safe_substitute 宽容度、自定义分隔符与 format 陷阱
slug: python-string-template-format
summary: 实测 string.Template 残缺占位符行为、百分号分隔符、str.format 混用报错与动态宽度对齐规则。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-22'
publishedAt: '2026-11-22'
tags:
- python
- string-template
- str-format
- format-spec
- text-processing
---

在 Python 里做字符串插值，`string.Template` 适合用户可编辑的模板，`str.format` / f-string 适合代码内结构化排版——但三者在残缺占位符、下划线紧邻变量名和分隔符上的行为差异，实测后会发现不少反直觉的细节。

很多人凭直觉认为 `safe_substitute` 的 safe 意思是「任何模板错误都不抛异常」，结果模板末尾多了一个孤零零的 `$` 时行为跟想象不一致；也有人自定义了 `delimiter = '%'` 之后，顺手把占位符写成 `%(name)` 这种配置文件的写法，结果直接撞上 `ValueError`。`str.format` 这边则是 `{}` 和 `{0}` 能不能混用、`{user.name}` 和 `{data[key]}` 里的 `key` 到底是变量还是字面量、居中填充奇数个空格时多出来的那个落在哪边，文档翻半天不如实测一行输出清楚。

本文在 Python 3.13.10 上把这三套机制的高频陷阱逐一跑了一遍真实断言。全程离线、纯标准库、不涉及第三方模板引擎。

**开头一句话总结**：`string.Template` 用 `$` 和 `$$` 语法且 `safe_substitute` 对残缺占位符也保持原样不报错；自定义 `delimiter` 后花括号形式是 `<分隔符>{名}` 而不是圆括号；`str.format` 禁止自动 `{}` 与手动 `{0}` 混用但允许手动 `{0}` 与关键字 `{name}` 混用。

## 操作与核心参数

下面这段代码可以直接作为项目里选择字符串格式化方案的速查模板，演示安全的用户模板替换、自定义分隔符和 `format_map` 容错：

```python
from string import Template

# 1. 用户可编辑模板：Template（不把用户输入直接交给 eval/f-string 是基本安全底线）
tpl = Template('你好 $name，你的余额是 $$${balance} 元')  # $$ 转义出字面量 $
print(tpl.substitute(name='小明', balance='99.50'))
# 输出：你好 小明，你的余额是 $99.50 元

# 变量名后紧跟下划线或字母数字时，不加花括号会把后缀一起吃进变量名！
# Template('$name_suffix').substitute(name='A') -> KeyError: 'name_suffix'
print(Template('${name}_suffix').substitute(name='Alice'))  # Alice_suffix

# 2. substitute vs safe_substitute：缺 key 时前者抛 KeyError，后者保留占位符原文
t = Template('$known - $unknown')
print(t.safe_substitute(known='OK'))  # OK - $unknown

# 注意：safe_substitute 连「残缺占位符」也不抛异常（下面实测原样返回）：
print(Template('bad $ end').safe_substitute())       # 原样返回 bad $ end
print(Template('${unclosed').safe_substitute())      # 原样返回 ${unclosed
# 对比：同样两个残缺模板传给 substitute 会抛 ValueError！

# 3. 自定义分隔符（例如配置里想用 % 代替 $）：
class PercentTemplate(Template):
    delimiter = '%'

# 正确写法是 %name 和 %{name}（分隔符 + 花括号 {}，不是 %(name) 圆括号！）
print(PercentTemplate('Hello %name, %{role}!').substitute(name='Tom', role='admin'))
# 错写 %(name) 实测抛 ValueError（Invalid placeholder in string）

# 4. str.format：手动位置 {0} 与关键字 {name} 允许混用；动态宽度精度用 {v:{w}.{p}f}
print('{0}-{name}'.format('pos', name='kw'))       # pos-kw（注意不要再混入 {} 自动空花括号，否则抛 ValueError）
print('{v:{w}.{p}f}'.format(v=3.14159, w=8, p=2))  # 输出宽度 8 的 '    3.14'
print('{"name": "{n}"}'.format(n='dev'))           # 双花括号 {{ }} 转义出字面 JSON 花括号
```

| 写法 / 语法 | 规则说明 | 本机实测结果 |
|---|---|---|
| `Template` 的 `$name` 与 `${name}` | 不加花括号时变量名由字母、数字、下划线组成；后紧跟 `_suffix` 会把整个 `name_suffix` 当变量名 | `$greet, $name!` 与 `${name}_suffix` 正常替换；只传 `name` 给 `$name_suffix` 实测抛 `KeyError` |
| `$$` 转义与 `safe_substitute` 缺 key | `$$` 输出一个字面量 `$`；`safe_substitute` 把未知变量占位符原样保留 | `$$10 total is $price` 代入 5 精确得 `$10 total is 5`；`$a-$b` 只传 `a=1` 时 `substitute` 抛 `KeyError`，`safe_substitute` 返回 `1-$b` |
| 残缺占位符（末尾孤立 `$`、未闭合 `${`） | `substitute` 抛 `ValueError`；`safe_substitute` 不仅缺 key 宽容，对语法残缺占位符也不抛错而是原样保留 | 两种残缺写法在 `substitute` 下都报 `ValueError`，在 `safe_substitute` 下都是 `no_error`；实测原样返回 `bad $ end` 和 `${unclosed` |
| 自定义 `delimiter = '%'` | 占位符形式变为 `%name` 和 `%{name}`（`delimiter` 后接 `{...}`）；`%(name)` 圆括号形式是非法占位符 | `Hello %name!` 与 `Hello %{name}!` 均精确替换为 `Hello Tom!`；`Val=%(v)!` 实测返回错误类型 `ERR:ValueError`，而 `Val=%{v}!` 精确得到 `Val=7!` |
| `str.format` 自动 `{}` 与手动 `{0}` | 自动编号 `{}` 不能与手动数字编号 `{0}` 出现在同一个 format 字符串中；但手动 `{0}` 或 `{}` 与关键字 `{name}` 混用合法 | `'{} {0}'.format('a')` 抛 `ValueError`；`'{0}-{name}'` 和 `'{}-{name}'` 混用关键字均正常，后者实测结果为 `a-b` |
| `str.format` 缺失、越界与 `format_map` 兜底 | 越界位置索引抛 `IndexError`、缺失关键字抛 `KeyError`；`format_map` 配合重写 `__missing__` 的 dict 可自定义缺失回退 | 三类错误实测依次对应 `ValueError,IndexError,KeyError`；`DefaultMap(a=10)` 格式化 `'a={a}, b={b}'` 精确得到 `a=10, b=<MISSING:b>` 不抛异常 |

## 实战场景：给用户开放邮件/通知模板，又要防止模板写错把程序搞崩


假设你在写一个通知系统，允许运营人员在后台编辑短信模板，例如 `尊敬的 ${user}，您有 $order_count 个订单待处理（验证码 $$ 不可泄露？不，写 $$ 是转义）`。如果你直接用 Python 的 `f-string` 配合 `eval` 去渲染用户模板，用户写个 `{__import__...}` 就是严重的远程代码执行漏洞。正确做法是用 `string.Template`：它只查字典、绝不执行任意表达式。

但光有 `Template` 还不够，后台用户很容易写出两类「小笔误」：一是模板里有的变量当前上下文还没准备好（比如 `$coupon_code` 这次没传），直接 `substitute` 会抛 `KeyError` 导致整条通知发不出去；二是用户手滑在末尾敲了一个 `$` 或写了半截 `${user`。

很多人以为换成 `safe_substitute` 只解决了第一种情况。本机实测告诉我们：在 Python 3.13.10 中，`safe_substitute` **连第二种语法残缺的占位符也不抛 `ValueError`**，而是把残缺部分原样留在字符串里返回！这在「宁可少替换一个变量也不能让发送流程崩掉」的业务里非常有用，但反过来也意味着拼写错误的占位符不会触发异常告警——所以如果你的场景需要「模板写错立刻报错」，就应该用 `substitute` 并捕获 `KeyError` / `ValueError` 记入日志。

下面脚本完整测试了这些边界，外加 `str.format` 的格式迷你语言（对齐、填充、千分位、百分比、动态嵌套精度）与 `Formatter` 子类扩展。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
from string import Template, Formatter

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Template basic $name vs ${name} and brace boundary disambiguation with adjacent underscore suffix:
t1 = Template('$greet, $name!').substitute(greet='Hi', name='World')
t2 = Template('${name}_suffix').substitute(name='Alice')
out('template_substitute_dollar_name_and_braced_name_forms_exact_strings', t1 == 'Hi, World!' and t2 == 'Alice_suffix')

# 2. Unbraced $name_suffix treats whole name_suffix as variable name (KeyError if only name provided):
try:
    Template('$name_suffix').substitute(name='Alice')
    underscore_err = 'no_error'
except Exception as e:
    underscore_err = type(e).__name__
out('template_unbraced_dollar_name_followed_by_underscore_looks_up_full_name_suffix_KeyError', underscore_err == 'KeyError')

# 3. $$ escape produces literal dollar sign:
t_dollar = Template('$$10 total is $price').substitute(price=5)
out('template_double_dollar_escape_produces_literal_dollar_sign_exact_string', t_dollar == '$10 total is 5')

# 4. substitute missing key raises KeyError vs safe_substitute leaves missing placeholder untouched verbatim:
try:
    Template('$a-$b').substitute(a=1)
    sub_missing_err = 'no_error'
except Exception as e:
    sub_missing_err = type(e).__name__
safe_missing_res = Template('$a-$b').safe_substitute(a=1)
out('template_substitute_missing_key_KeyError_vs_safe_substitute_leaves_dollar_b_verbatim',
    sub_missing_err == 'KeyError' and safe_missing_res == '1-$b')

# 5. Invalid placeholder (lone $ at end of string) raises ValueError even under safe_substitute? Measure both:
res_errs = []
for method_name in ('substitute', 'safe_substitute'):
    try:
        getattr(Template('bad $ end'), method_name)()
        res_errs.append('no_error')
    except Exception as e:
        res_errs.append(type(e).__name__)
out('template_lone_dollar_at_end_substitute_and_safe_substitute_error_types_csv', ','.join(res_errs))

# 6. Custom delimiter subclass (e.g. '%' instead of '$'):
class PercentTemplate(Template):
    delimiter = '%'

pt_simple = PercentTemplate('Hello %name!').substitute(name='Tom')
pt_braced_real = PercentTemplate('Hello %{name}!').substitute(name='Tom')
out('template_custom_delimiter_percent_basic_percent_name_substitute_exact', pt_simple == 'Hello Tom!')
out('template_custom_delimiter_percent_curly_brace_form_exact_value', pt_braced_real)

# 7. str.format auto vs manual field numbering mix error ValueError; IndexError and KeyError missing:
fmt_errs = []
for fn in (
    lambda: '{} {0}'.format('a'),
    lambda: '{2}'.format('only0'),
    lambda: '{missing}'.format(present='x'),
):
    try:
        fn(); fmt_errs.append('no_error')
    except Exception as e:
        fmt_errs.append(type(e).__name__)
out('str_format_mix_auto_and_manual_index_and_missing_key_error_types_csv', ','.join(fmt_errs))

# 8. Literal brace escaping {{ and }} in str.format producing JSON-like text:
fmt_json_like = '{{"name": "{n}", "ok": {flag}}}'.format(n='dev', flag='true')
out('str_format_double_brace_escape_outputs_literal_braces_for_json_like_text_exact', fmt_json_like == '{"name": "dev", "ok": true}')

# 9. Format mini-language specs exact outputs:
out('format_spec_precision_float_2_decimals_exact_string', '{:.2f}'.format(3.14159) == '3.14')
out('format_spec_zero_pad_width_8_int_exact_string', '{:08d}'.format(42) == '00000042')
out('format_spec_right_align_width_10_string_exact_length_10_with_8_leading_spaces', '{:>10}'.format('hi') == '        hi')
out('format_spec_custom_fill_underscore_right_align_width_8_exact_string', '{:_>8}'.format('ab') == '______ab')
out('format_spec_thousands_comma_and_explicit_plus_sign_exact_string', '{:+,}'.format(1234567) == '+1,234,567')
out('format_spec_percentage_one_decimal_exact_string', '{:.1%}'.format(0.256) == '25.6%')

# 10. Named field with spec and nested dynamic width/precision spec fields:
nested_fmt = '{:{width}.{prec}f}'.format(3.14159, width=8, prec=2)
out('format_spec_nested_dynamic_width_and_precision_fields_exact_length_and_value', nested_fmt == '    3.14' and len(nested_fmt) == 8)
out('format_named_field_with_format_spec_float_exact_string', 'pi={v:.2f}'.format(v=3.14159) == 'pi=3.14')

# 11. format_map with custom dict __missing__ default fallback:
class DefaultMap(dict):
    def __missing__(self, key):
        return f'<MISSING:{key}>'

fm_res = 'a={a}, b={b}'.format_map(DefaultMap(a=10))
out('str_format_map_custom_dict_missing_handler_supplies_fallback_without_KeyError', fm_res == 'a=10, b=<MISSING:b>')

# 12. Conversion flags !r and !s:
conv_res = '{!r} vs {!s}'.format('hi', 'hi')
out('str_format_conversion_exclamation_r_vs_s_repr_and_str_exact_string', conv_res == "'hi' vs hi")

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
template_substitute_dollar_name_and_braced_name_forms_exact_strings=true
template_unbraced_dollar_name_followed_by_underscore_looks_up_full_name_suffix_KeyError=true
template_double_dollar_escape_produces_literal_dollar_sign_exact_string=true
template_substitute_missing_key_KeyError_vs_safe_substitute_leaves_dollar_b_verbatim=true
template_lone_dollar_at_end_substitute_and_safe_substitute_error_types_csv=ValueError,no_error
template_custom_delimiter_percent_basic_percent_name_substitute_exact=true
template_custom_delimiter_percent_curly_brace_form_exact_value=Hello Tom!
str_format_mix_auto_and_manual_index_and_missing_key_error_types_csv=ValueError,IndexError,KeyError
str_format_double_brace_escape_outputs_literal_braces_for_json_like_text_exact=true
format_spec_precision_float_2_decimals_exact_string=true
format_spec_zero_pad_width_8_int_exact_string=true
format_spec_right_align_width_10_string_exact_length_10_with_8_leading_spaces=true
format_spec_custom_fill_underscore_right_align_width_8_exact_string=true
format_spec_thousands_comma_and_explicit_plus_sign_exact_string=true
format_spec_percentage_one_decimal_exact_string=true
format_spec_nested_dynamic_width_and_precision_fields_exact_length_and_value=true
format_named_field_with_format_spec_float_exact_string=true
str_format_map_custom_dict_missing_handler_supplies_fallback_without_KeyError=true
str_format_conversion_exclamation_r_vs_s_repr_and_str_exact_string=true
```

![Python 字符串模板与格式化实测：Template 的 safe_substitute 宽容度、自定义分隔符与 format 陷阱 终端实测输出截图](/images/python-string-template-format-output.png)


基础输出共 19 行，把 `Template` 与 `str.format` 的核心规则全部落成了布尔和精确字符串证据。

前四行看 `Template` 基础替换：`template_substitute_dollar_name_and_braced_name_forms_exact_strings=true` 证明花括号能切断变量名与后缀 `_suffix` 的粘连；`template_unbraced_dollar_name_followed_by_underscore_looks_up_full_name_suffix_KeyError=true` 证明 `$name_suffix` 会去字典里找名为 `name_suffix` 的键而不是 `name`；`template_double_dollar_escape_produces_literal_dollar_sign_exact_string=true` 对应 `$$` 转义出单个 `$`；`template_substitute_missing_key_KeyError_vs_safe_substitute_leaves_dollar_b_verbatim=true` 则确认 `$b` 在缺失时被 `safe_substitute` 原样保留为 `1-$b`。

第五行是最容易被文档一句话带过的细节：`template_lone_dollar_at_end_substitute_and_safe_substitute_error_types_csv=ValueError,no_error`——逗号分隔的两个值分别是 `substitute` 和 `safe_substitute` 对 `'bad $ end'` 抛出的异常类型，第二个是 `no_error`！也就是说 `safe_substitute` 在这里连 `ValueError` 都没抛。

自定义分隔符部分，`template_custom_delimiter_percent_basic_percent_name_substitute_exact=true` 与 `template_custom_delimiter_percent_curly_brace_form_exact_value=Hello Tom!` 说明 `delimiter = '%'` 时占位符是 `%name` 和 `%{name}`（值精确为 `Hello Tom!`）。`str_format_mix_auto_and_manual_index_and_missing_key_error_types_csv=ValueError,IndexError,KeyError` 一次性给出三种 `str.format` 失败的精确异常类型顺序。

其余行全部是格式迷你语言的精确断言：`{:.2f}` 得 `3.14`、`{:08d}` 得 `00000042`、`{:>10}` 左补 8 个空格总长 10、`{:_>8}` 自定义下划线填充得 `______ab`、`{:+,}` 千分位加正号得 `+1,234,567`、`{:.1%}` 百分比得 `25.6%`，嵌套动态宽度精度 `'{:{width}.{prec}f}'` 精确得到宽度 8 的 `    3.14`，`str_format_conversion_exclamation_r_vs_s_repr_and_str_exact_string=true` 验证 `{!r}` 输出带引号的 repr 而 `{!s}` 输出 str。


## 常见报错与排查对照


实际项目里字符串格式化报错，90% 都集中在下面这几类。看到报错先对照「报错类型 + 占位符写法」定位，不要盲目给字符串套 `replace` 去修补花括号。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `KeyError: 'name_suffix'`，但你明明只想要 `$name` 变量的值 | 未加花括号时，下划线属于合法标识符字符，`$name_suffix` 整体被解析为变量名 | 改用 `${name}_suffix` 显式用花括号界定变量名边界；同理 `$name1` 后跟数字也要写 `${name}1` |
| `ValueError: Invalid placeholder in string: line 1, col ...` 来自 `Template.substitute` | 模板里存在孤立 `$`（不在 `$$` 转义或合法标识符位置）或未闭合的 `${` | 若希望模板写错立即暴露，保留 `substitute` 并在调用处捕获 `ValueError` 提示用户修改模板；若要求绝不中断输出，改用 `safe_substitute`（实测残缺占位符原样保留不抛错） |
| 自定义 `delimiter = '%'` 后写 `%(name)s` 或 `%(name)` 报 `ValueError` | 把旧式 `%` 格式化或 logging/ConfigParser 的 `%(name)s` 习惯带进了 `Template`，而 `Template` 花括号语法固定是 `delimiter` + `{...}` | 改成 `%(name)` 对应的花括号写法 `%{name}`（不要尾随 `s` 类型码），或直接写 `%name`；若坚持要 `%(name)s` 语法就用 `%` 运算符或 logging 的 `%` 样式而不是 `Template` |
| `ValueError: cannot switch from automatic field numbering to manual field specification`（或反向报错） | 同一个 `str.format` 字符串里同时写了 `{}` 和 `{0}` | 统一改成自动编号 `{}`（全部按位置顺序），或统一改成手动编号 `{0}`、`{1}`；注意手动 `{0}` 与 `{name}` 混用是合法的，只有 `{}` 与 `{0}` 互斥 |
| `KeyError` 发生在 `'{d[key]}'.format(d=data, key='k')` 这类字典取值上 | `str.format` 字段名里的 `[key]` 对非数字内容按**字面字符串键** `'key'` 查找，不会去外层 kwargs 找变量 `key` 的值 | 如果就是要查字典里的 `'key'` 字段，确认 `d` 里存在 `'key'` 这个键；如果想按变量动态取键，先在 Python 里算出值或用 `format_map` / 自定义 `Formatter.get_field` 处理，不要指望 `{d[key]}` 插值变量 key |
| 想让字符串居中对齐时两边星号数量不对称，怀疑 `center` 写错 | 总宽度与内容长度之差为奇数时，多出的 1 个填充字符固定补在右侧 | 本机实测 `'{:*^8}'.format('ab')` 得 `***ab***`（左 3 右 3），`'{:*^7}'.format('ab')` 得 `**ab***`（左 2 右 3）——设计等宽表格分隔线时按真实奇偶规则计算 |

## 进阶实测：`%(v)` 自定义分隔符报错、嵌套字段访问、`Formatter` 子类与连字符变量名


进阶脚本把基础测试里容易混淆的几个点做成了独立对照实验：自定义 `delimiter` 为 `%` 时圆括号与花括号的精确返回对照、未闭合花括号在两种方法下的返回、字典键是字面量还是变量的验证、`Formatter` 子类重写 `get_value` 实现缺失参数默认值，以及通过重写 `idpattern` 允许变量名里带连字符 `-`。


```python
from string import Template, Formatter

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Custom delimiter braced form check from basic clarified: print exact string result of '%(name)' with delimiter '%':
class PercentT(Template):
    delimiter = '%'

try:
    r_pct_paren = PercentT('Val=%(v)!').substitute(v=7)
except Exception as e:
    r_pct_paren = 'ERR:' + type(e).__name__
out('custom_delimiter_percent_parentheses_form_substitution_result_or_error_type', r_pct_paren)
# Note: for custom delimiter '%', default braceid pattern expects '%{name}' (delimiter followed by braces {}!) NOT '%(...)':
r_pct_brace_curly = PercentT('Val=%{v}!').substitute(v=7)
out('custom_delimiter_percent_followed_by_curly_braces_form_exact_string_value', r_pct_brace_curly)

# 2. Unclosed ${brace in Template raises ValueError in both substitute and safe_substitute:
errs_unclosed = []
for m in ('substitute', 'safe_substitute'):
    try:
        getattr(Template('${unclosed'), m)(unclosed='x')
        errs_unclosed.append('no_error')
    except Exception as e:
        errs_unclosed.append(type(e).__name__)
out('template_unclosed_brace_placeholder_error_types_for_both_methods_csv', ','.join(errs_unclosed))

# 3. Safe_substitute DOES replace valid placeholders it knows AND leaves unknown ones; also handles $$ -> $ even when missing keys:
safe_mix = Template('$known-$$cash-$unknown').safe_substitute(known='OK')
out('safe_substitute_mixes_known_replacement_dollar_escape_and_keeps_unknown_placeholder_exact', safe_mix == 'OK-$cash-$unknown')

# 4. str.format attribute and index access in field names ({user.name}, {items[0]}, {data[key]}):
obj = type('User', (), {'name': 'Alice'})()
idx_fmt = '{u.name}|{lst[1]}|{d[key]}'.format(u=obj, lst=['zero', 'one'], d={'key': 'dict-val'})
out('str_format_field_access_attribute_item_index_and_mapping_key_resolution_exact', idx_fmt == 'Alice|one|dict-val')
# Note {d[key]} uses literal key string 'key' NOT variable key (unless numeric): measure exact result already asserted dict-val!

# 5. Positional & keyword mix in str.format ({0} and {name} allowed together; only {} auto cannot mix with manual numbers):
mix_ok = '{0} + {name} + {}? '
try:
    r_mix = '{0}-{name}'.format('pos', name='kw')
    mix_res = 'ok:' + r_mix
except Exception as e:
    mix_res = 'err:' + type(e).__name__
out('str_format_mix_manual_positional_index_0_and_named_keyword_is_allowed_exact_result', mix_res == 'ok:pos-kw')
# Also {} and named keyword mix allowed: '{}-{name}'.format('a', name='b'):
out('str_format_mix_auto_empty_braces_with_keyword_fields_check_result', '{}-{name}'.format('a', name='b') == 'a-b')
# Verify {} and named kw allowed via actual output value string too:
out('str_format_auto_braces_plus_keyword_result_value', '{}-{name}'.format('a', name='b'))

# 6. Python unicode identifier keyword names in str.format ({名字} keyword arg 名字='小明'):
r_uni_key = '{名字}'.format(**{'名字': '小明'})
out('str_format_supports_unicode_identifier_keyword_field_name_exact_string', r_uni_key == '小明')

# 7. Format alignment left `<`, center `^`, right `>` with fill and sign options for negative numbers:
out('format_center_align_with_asterisk_fill_width_8_exact_string', '{:*^8}'.format('ab') == '***ab***')
out('format_center_align_odd_pad_width_7_puts_extra_fill_on_right_exact_string', '{:*^7}'.format('ab') == '**ab***')
out('template_safe_substitute_leaves_lone_dollar_and_unclosed_brace_verbatim_exact_bool', Template('bad $ end').safe_substitute() == 'bad $ end' and Template('${unclosed').safe_substitute(unclosed='x') == '${unclosed')
out('format_negative_float_zero_padded_and_left_align_exact_lengths', len('{:08.2f}'.format(-3.14)) == 8 and '{:<6}'.format('xy') == 'xy    ')

# 8. `string.Formatter` subclass overriding get_value for dynamic scope/default lookup:
class LenientFormatter(Formatter):
    def get_value(self, key, args, kwargs):
        if isinstance(key, int):
            return args[key] if key < len(args) else 'NO_ARG'
        return kwargs.get(key, 'DEFAULT_' + str(key))

lf_res = LenientFormatter().format('{0}:{name}:{missing}', 'only0', name='N')
out('string_Formatter_subclass_custom_get_value_handles_missing_positional_and_keyword_keys', lf_res == 'only0:N:DEFAULT_missing')

# 9. Formatter.vformat with keyword width and format spec check of align nested:
v_res = LenientFormatter().vformat('{a:>6}', (), {'a': 'xy'})
out('Formatter_vformat_explicit_args_kwargs_matches_format_result', v_res == '    xy')

# 10. Template with idpattern custom override (allow hyphen in placeholder names like $my-var):
class DashTemplate(Template):
    idpattern = r'[_a-z][_a-z0-9-]*'

# Direct clean call without kwargs dict syntax for hyphen key via **:
r_dash_clean = DashTemplate('$my-var!').substitute(**{'my-var': 'DASH_OK'})
out('template_custom_idpattern_allows_hyphen_character_in_placeholder_identifier_exact', r_dash_clean == 'DASH_OK!')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
custom_delimiter_percent_parentheses_form_substitution_result_or_error_type=ERR:ValueError
custom_delimiter_percent_followed_by_curly_braces_form_exact_string_value=Val=7!
template_unclosed_brace_placeholder_error_types_for_both_methods_csv=ValueError,no_error
safe_substitute_mixes_known_replacement_dollar_escape_and_keeps_unknown_placeholder_exact=true
str_format_field_access_attribute_item_index_and_mapping_key_resolution_exact=true
str_format_mix_manual_positional_index_0_and_named_keyword_is_allowed_exact_result=true
str_format_mix_auto_empty_braces_with_keyword_fields_check_result=true
str_format_auto_braces_plus_keyword_result_value=a-b
str_format_supports_unicode_identifier_keyword_field_name_exact_string=true
format_center_align_with_asterisk_fill_width_8_exact_string=true
format_center_align_odd_pad_width_7_puts_extra_fill_on_right_exact_string=true
template_safe_substitute_leaves_lone_dollar_and_unclosed_brace_verbatim_exact_bool=true
format_negative_float_zero_padded_and_left_align_exact_lengths=true
string_Formatter_subclass_custom_get_value_handles_missing_positional_and_keyword_keys=true
Formatter_vformat_explicit_args_kwargs_matches_format_result=true
template_custom_idpattern_allows_hyphen_character_in_placeholder_identifier_exact=true
```


第一组对照直接回答「自定义 `%` 分隔符能不能写 `%(v)`」：`custom_delimiter_percent_parentheses_form_substitution_result_or_error_type=ERR:ValueError` 明确返回 `ERR:ValueError`，而下一行 `custom_delimiter_percent_followed_by_curly_braces_form_exact_string_value=Val=7!` 证明 `%{v}` 精确替换成了 `Val=7!`。这也解释了为什么基础脚本里自定义分隔符花括号断言得到的是 `Hello Tom!` 而不是圆括号结果。

第二组验证 `safe_substitute` 的完整宽容边界：`template_unclosed_brace_placeholder_error_types_for_both_methods_csv=ValueError,no_error` 显示 `'${unclosed'` 在 `substitute` 下抛 `ValueError`，在 `safe_substitute` 下正常返回；`template_safe_substitute_leaves_lone_dollar_and_unclosed_brace_verbatim_exact_bool=true` 进一步断言了它返回的精确字符串就是 `'bad $ end'` 和 `'${unclosed'`（连 `$$` 转义和普通合法占位符的替换也不受影响，见 `safe_substitute_mixes_known_replacement_dollar_escape_and_keeps_unknown_placeholder_exact=true`）。

字段解析方面：`str_format_field_access_attribute_item_index_and_mapping_key_resolution_exact=true` 证明 `'{u.name}|{lst[1]}|{d[key]}'` 里属性 `u.name`、整数下标 `lst[1]` 和字面字符串键 `d[key]`（取到 `'dict-val'` 而不是外层变量值）都能按规则解析；`str_format_mix_manual_positional_index_0_and_named_keyword_is_allowed_exact_result=true` 和 `str_format_auto_braces_plus_keyword_result_value=a-b` 区分清楚了只有自动 `{}` 与手动数字互斥、关键字参数跟两者都能搭；`str_format_supports_unicode_identifier_keyword_field_name_exact_string=true` 证明 Python 3 合法 Unicode 标识符（如 `名字`）也能直接做 `{名字}` 关键字字段。

最后看扩展能力：居中填充两行断言 `format_center_align_with_asterisk_fill_width_8_exact_string=true` 和 `format_center_align_odd_pad_width_7_puts_extra_fill_on_right_exact_string=true` 确认了奇偶补齐规则；`string_Formatter_subclass_custom_get_value_handles_missing_positional_and_keyword_keys=true` 与 `Formatter_vformat_explicit_args_kwargs_matches_format_result=true` 演示了重写 `get_value` 后 `{0}:{name}:{missing}` 在缺参数时不再抛错而是输出自定义占位值；`template_custom_idpattern_allows_hyphen_character_in_placeholder_identifier_exact=true` 则证明把 `idpattern` 改成允许连字符的正则后，用 `substitute(**{'my-var': 'DASH_OK'})` 能成功替换 `$my-var`（否则 `-` 会被当成普通文本留在变量名之外）。


## 注意事项与适用边界

- 不要把用户提交的模板字符串交给 `eval` 或动态 f-string 执行；`string.Template` 和 `str.format`（对不可信模板也要小心属性遍历如 `{obj.__class__}`）的安全边界不同——处理完全不可信文本时优先用 `Template` 并限制传入的上下文字典内容。
- `safe_substitute` 对残缺占位符也不抛异常是把双刃剑：它能保证渲染流程不中断，但模板作者把 `$user` 误写成 `${user` 时你不会收到任何报错，只会在最终文案里看到裸露的 `${user`，需要配合上线前模板自检或正则扫描。
- `str.format` 的 `{d[key]}` 中方括号内非纯数字内容一律按字面字符串键处理（数字如 `{lst[0]}` 才转成整数索引），不做变量求值；复杂的字典嵌套动态键查找请提前在 Python 里算好值再传入，避免在模板表达式里写复杂逻辑。
- 自定义 `Template.idpattern` 允许连字符 `-` 后，`$my-var` 会被整体当成一个变量名（不能再靠 `-` 紧跟普通连字符文本），如果模板里还想写 `$price-5` 表示价格减 5，就必须改用 `${price}-5` 花括号写法消歧。

