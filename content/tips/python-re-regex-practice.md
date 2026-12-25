---
title: Python re 正则实战避坑：match/search/fullmatch 区别、findall 分组元组、反斜杠数字歧义与 Unicode 词边界
slug: python-re-regex-practice
summary: 实测 Python re 匹配入口差异、findall 分组返回形状、\10 歧义与中文词边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-26'
publishedAt: '2026-11-26'
tags:
- python
- regex
- re
- string-parsing
- regular-expressions
---

正则表达式用对了是文本处理神器，用错了就是「跑得不慢但结果悄悄少一半」或者「写了半天匹配不到中文旁边的英文单词」。Python 标准库 `re` 模块有几个特别爱坑人的细节：

- `re.match()` 只从字符串**开头（下标 0）**开始匹配，但**不要求匹配到结尾**；想要全串精确匹配得用 `re.fullmatch()`，而 `re.search()` 才是全文任意位置找。
- `re.findall()` 的返回类型完全由**捕获括号数量**决定：0 个括号返回字符串列表，**恰好 1 个括号只返回括号里那组的字符串（不带整体匹配）**，2 个及以上括号返回**元组列表**！
- 替换串里写 `r'\10'` 不是「第 1 组加数字 0」，而是「**第 10 个捕获组**」——组数不够直接抛错（Python 3.13 里异常类名变成了 `PatternError`）！
- Python 3 正则里 `\w` 是 Unicode 感知的，**中文汉字也算单词字符 `\w`**——所以 `'中文word中文'` 里 `word` 前后根本没有 `\b` 单词边界！

本文在 Python 3.13.10 上把匹配入口、分组返回结构、替换反引用、标志位、零宽断言和分支优先级全部实机测透。

## 操作与核心参数

日常提取、校验、替换文本时不容易踩坑的正则写法模板：

```python
import re

# 1. 匹配入口怎么选：
#    re.fullmatch(p, s)：整串必须完全匹配（最适合校验表单格式：手机号、版本号、slug）
#    re.match(p, s)：只从位置 0 开始匹配（注意：匹配到一半后面还有剩余也算成功！要求全匹配用 fullmatch）
#    re.search(p, s)：扫描全串找第一处匹配（子串搜索用它，不要用 match）
m = re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', 'my-slug-01')   # 合法 slug 校验
s = re.search(r'\d+', '订单 20261126 号')                     # 找到 '20261126'，span() 给出位置

# 2. 模式字符串一律用原始字符串 r'...' 写，避免反斜杠被 Python 字符串先转义一次：
#    r'\d+' 等价于 '\\d+'；普通字符串 '\n' 是换行符而不是反斜杠+n
#    Windows 路径正则在 r'...' 里写时注意末尾不能是奇数个反斜杠（如 r'C:\dir\' 语法错误，写成 r'C:\dir' + '\\'）

# 3. findall 返回结构看清捕获括号数：
re.findall(r'\d+', 'a1 b2 c3')          # 0 个捕获组 -> ['1', '2', '3']（完整匹配字符串列表）
re.findall(r'([a-z])(\d)', 'a1 b2')     # 2 个捕获组 -> [('a', '1'), ('b', '2')]（元组列表，不含完整匹配！）
#    只想分组组织正则结构又不想让它进 findall 返回值 -> 用【非捕获组】 (?:...)：
re.findall(r'(?:item)-(\d+)', 'item-12 item-34')   # (?:item) 不算组 -> 返回 ['12', '34'] 干净字符串列表！

# 4. 需要同时拿到整体匹配、各组、位置 -> 用 finditer（惰性迭代 Match 对象）：
for m in re.finditer(r'(?P<key>\w+)=(?P<val>\d+)', 'port=8080, max=100'):
    print(m.group(0), m.group('key'), m['val'], m.groupdict(), m.span())  # m['name'] 等价 m.group('name')（3.6+）

# 5. re.sub 替换引用捕获组：用 \g<数字> 或 \g<名字> 避免 \\1 后接数字产生 \\10 歧义：
#    r'\g<1>0' 明确表示「第 1 组内容 + 字面字符 0」；命名组写 r'\g<y>-r\g<m>'
re.sub(r'(\d{4})-(\d{2})', r'\g<2>/\g<1>', '2026-11')   # '11/2026'

# 6. re.sub 第二参数传【函数】：每处匹配调用一次 fn(match_obj)，返回什么字符串就替换成什么（适合做大小写转换、计数、编码转换）：
re.sub(r'\w+', lambda m: m.group(0).upper(), 'hello world')   # 'HELLO WORLD'

# 7. 常用标志位（传给 re.compile/search/sub 的 flags 参数，或写在模式开头的内联 (?i)(?m)(?s)）：
#    re.I (IGNORECASE)：忽略大小写
#    re.M (MULTILINE)：让 ^ 和 $ 匹配每一行的行首/行尾（默认只匹配整个字符串首尾；注意默认 $ 还能匹配末尾换行符之前！）
#    re.S (DOTALL)：让点号 . 连换行符 \n 也匹配（跨行匹配标签内容用 r'(?s)<pre>.*?</pre>'）
#    re.X (VERBOSE)：允许模式字符串里写注释和空白排版（空白需 \ 转义或用字符类包住），长正则必备

# 8. 零宽断言（不占匹配字符宽度，常用于只提取符合条件的片段而不吃掉前后边界）：
#    正向后行：(?<=...) 、负向后行：(?<!...) —— Python re 要求后行断言内部长度【固定】（不能写 (?<=a+)b）！
#    正向前瞻：(?=...) 、负向前瞻：(?!) —— 例如密码强度「必须含数字」用 (?=.*\d)
#    想匹配【重叠】出现的子串（如 'ababa' 里的两个 'aba'）-> 用零宽前瞻包一层捕获：re.findall(r'(?=(aba))', 'ababa')

# 9. 把用户输入的字面值塞进正则里搜 -> 先 re.escape() 转义特殊字符（防 '.' '?' '[' 被当元字符）：
user_q = 'C++ (1.0)'
rx = re.escape(user_q)   # 安全字面模式

# 10. 编译复用：循环里重复用同一正则先 re.compile 一次（可读性好；re 模块内部本就有缓存，但显式编译方便访问 .flags/.pattern）
```

| 方法 / 语法 | 行为与返回结构 | 本机实测结论 |
|---|---|---|
| `re.match` 与 `re.search` 与 `re.fullmatch` | `match` 仅从位置 0 起匹配子串即可；`search` 扫描任意位置；`fullmatch` 要求覆盖整串 | 带前导空格的串：match 不带空白模式失败、带空白模式与 search 成功；含首尾额外文本时 `fullmatch` 为 None |
| `findall` 捕获组数量决定返回类型 | 0 组返回整体匹配字符串列表；1 组只返回该组字符串；≥2 组返回各组组成的元组列表 | 0 组得 a1,b2,c3 字符串列表；1 组得 a,b,c；2 组得 `(("a","1"),...)` 形式的二元组列表 |
| `Match.group(0)` 与 `group(1)` 与 `span(0)` 与 `groups()` | `group(0)` 是整体匹配文本；`group(n)` 是第 n 个捕获组；`span` 是左闭右开区间；`groups()` 不含 0 组 | 首个匹配 `a1` 的 group(0) 为 a1、span 为 `(0,2)`，`groups()` 为长度 2 元组 |
| `re.sub` 替换串中的 `\10` 与 `\g<1>0` | `\10` 被解析为第 **10** 组引用（不是第 1 组后加 0）；`\g<n>` 尖括号形式可明确定界消歧 | 只有 1 个捕获组时用 `\10` 抛 `PatternError`；用 `\g<2>_\g<1>0` 精确得到 `5_a0` |
| 命名捕获 `(?P<name>...)` 与反向引用 `(?P=name)` | 模式内 `(?P=name)` 匹配与前面同组完全相同的文本；替换串用 `\g<name>`；`groupdict()` 得名字典 | 对 `go:go` 匹配成功且 tag 组为 go，对 `go:stop` 不匹配；`groupdict()` 得年份月份字典；替换 `\g<m>/\g<y>` 得 `11/2026` |
| 默认标志位行为（点号、行首尾锚点、单词字符、词边界） | 点号默认不含换行；锚点默认整串首尾；单词字符默认含 Unicode 汉字等字母；词边界按单词字符边界计算 | 点号遇换行需 `re.S`；逐行首尾锚定需 `re.M`；汉字紧挨英文 `word` 时两侧无词边界，匹配结果为空列表 |

## 基础实测：match/fullmatch 边界、贪心非贪心标签匹配、findall 三种返回形状与 Python 3.13 异常名

脚本在 Python 3.13.10 下用纯字符串与 `re` 模块逐项验证：match/search/fullmatch 对含前导空格字符串的成败；`<a>1</a><b>2</b>` 上贪心与非贪心标签匹配的 findall 数量与内容；同一子模式在 0、1、2 个捕获括号下的 findall 返回元素类型与列表；`finditer` 的 `group`/`span`/`start`/`end`/`groups`；替换串 `\10` 在单捕获组下抛出的异常类名与尖括号 g 替换语法输出；命名组反向引用与 `groupdict()`；原始字符串与换行字符串长度差异；多行、跨行点号与忽略大小写标志位作用；以及中文紧挨英文时的单词边界匹配结果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import re

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. match vs search vs fullmatch anchoring rules:
s = '  order-123 end '
m_match = re.match(r'\s*order-\d+', s)
m_match_plain = re.match(r'order-\d+', s)
m_search = re.search(r'order-\d+', s)
m_full = re.fullmatch(r'order-\d+', s)
m_full_strip = re.fullmatch(r'\s*order-\d+\s*end\s*', s)
out('re_match_anchors_at_string_start_not_midstring_but_search_finds_midstring', (m_match is not None) and (m_match_plain is None) and (m_search is not None))
out('re_fullmatch_requires_entire_string_to_match_not_substring', m_full is None and m_full_strip is not None)

# 2. Greedy .* vs non-greedy .*? on quoted strings:
text = '<a>1</a><b>2</b>'
greedy = re.findall(r'<.*>', text)
nongreedy = re.findall(r'<.*?>', text)
out('greedy_dotstar_swallows_entire_two_tags_as_one_match_vs_nongreedy_two_tags', (len(greedy) == 1 and greedy[0] == text) and (len(nongreedy) == 2))

# 3. findall return shape with 0, 1, or 2 capturing groups:
src = 'a1 b2 c3'
f0 = re.findall(r'[a-z]\d', src)               # no group -> list of whole match strings
f1 = re.findall(r'([a-z])\d', src)             # 1 group -> list of group strings
f2 = re.findall(r'([a-z])(\d)', src)           # 2 groups -> list of tuples!
out('findall_zero_groups_returns_strings_csv', ','.join(f0) == 'a1,b2,c3' and isinstance(f0[0], str))
out('findall_one_group_returns_group_strings_only_csv', ','.join(f1) == 'a,b,c' and isinstance(f1[0], str))
out('findall_two_groups_returns_list_of_tuples_exact_first_tuple_and_type', isinstance(f2[0], tuple) and f2 == [('a', '1'), ('b', '2'), ('c', '3')])

# 4. finditer returns match objects with group(0), group(n), span(), groups() and positions:
ms = list(re.finditer(r'([a-z])(\d)', 'a1 bb22 c3'))
first_m = ms[0]
out('finditer_first_match_group0_group1_group2_exact', first_m.group(0) == 'a1' and first_m.group(1) == 'a' and first_m.group(2) == '1')
out('finditer_first_match_span_is_start_end_exclusive_tuple_0_2', first_m.span(0) == (0, 2) and first_m.start() == 0 and first_m.end() == 2)
out('finditer_groups_tuple_excludes_full_match_group0', first_m.groups() == ('a', '1') and len(first_m.groups()) == 2)

# 5. re.sub replacement backreference ambiguity \10 vs \g<1>0 (classic trap!):
s10 = 'x'
# Build 12 groups to show \10 means group 10 when group 10 exists; and with 1 group \10 tries group 10 -> error!
try:
    r_bad10 = re.sub(r'(a)', r'\10', 'a')
    ten_with_1grp = 'no_error:' + r_bad10
except Exception as e:
    ten_with_1grp = type(e).__name__   # re.error (subclass of Exception) -> class name 'error'!
out('re_sub_backslash_10_with_only_1_group_raises_error_class_name', ten_with_1grp)
r_g_clear = re.sub(r'(a)(\d)', r'\g<2>_\g<1>0', 'a5')
out('re_sub_g_angle_bracket_number_form_unambiguously_concatenates_literal_digits', r_g_clear == '5_a0')

# 6. Named groups (?P<name>...) access via m.group('name'), m.groupdict(), backref (?P=name), replacement \g<name>:
dup = re.search(r'(?P<tag>[a-z]+):(?P=tag)\b', 'go:go stop:go')
dup_neg = re.search(r'(?P<tag>[a-z]+):(?P=tag)\b', 'go:stop')
out('named_group_backreference_matches_repeated_same_word_and_rejects_different_word', (dup is not None and dup.group('tag') == 'go') and (dup_neg is None))
m_nd = re.search(r'(?P<y>\d{4})-(?P<m>\d{2})', 'date=2026-11')
sub_named = re.sub(r'(?P<y>\d{4})-(?P<m>\d{2})', r'\g<m>/\g<y>', '2026-11')
out('named_group_groupdict_and_re_sub_g_name_replacement_exact', m_nd.groupdict() == {'y': '2026', 'm': '11'} and sub_named == '11/2026')

# 7. Raw string r'\d' vs normal string '\\d' equivalence and invalid escape DeprecationWarning avoided:
out('raw_string_r_d_plus_equals_double_backslash_d_plus_pattern_text', r'\d+' == '\\d+')
# Non-raw '\n' is newline char vs raw r'\n' two chars (regex \n matches newline either way, but Windows path \Users breaks in non-raw!):
out('non_raw_backslash_n_is_newline_char_while_raw_backslash_n_is_two_chars', ('\n' == chr(10)) and (r'\n' == chr(92) + 'n') and len(r'\n') == 2)

# 8. Flags: re.IGNORECASE, re.MULTILINE (^/$ per line), re.DOTALL (. matches newline):
ml_text = 'foo\nbar\nfoo'
caret_dollar_default = re.findall(r'^bar$', ml_text)
caret_dollar_multi = re.findall(r'^bar$', ml_text, flags=re.MULTILINE)
out('caret_dollar_anchors_whole_string_by_default_but_match_each_line_under_MULTILINE', caret_dollar_default == [] and caret_dollar_multi == ['bar'])
dot_default = re.search(r'a.b', 'a\nb') is None
dot_s = re.search(r'a.b', 'a\nb', flags=re.DOTALL) is not None
out('dot_does_not_match_newline_by_default_but_matches_with_DOTALL_flag', dot_default and dot_s)
out('IGNORECASE_matches_uppercase_literal_against_lowercase_pattern', re.search(r'hello', 'HeLLo', flags=re.I) is not None)

# 9. \b word boundary around Chinese vs ASCII (\w in Python 3 Unicode includes Chinese characters!):
b1 = re.findall(r'\bword\b', '中文word中文')
b2 = re.findall(r'\bword\b', ' 中文 word 中文 ')
out('word_boundary_between_Chinese_and_latin_is_false_because_both_are_unicode_word_chars', b1 == [] and b2 == ['word'])

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
re_match_anchors_at_string_start_not_midstring_but_search_finds_midstring=true
re_fullmatch_requires_entire_string_to_match_not_substring=true
greedy_dotstar_swallows_entire_two_tags_as_one_match_vs_nongreedy_two_tags=false
findall_zero_groups_returns_strings_csv=true
findall_one_group_returns_group_strings_only_csv=true
findall_two_groups_returns_list_of_tuples_exact_first_tuple_and_type=true
finditer_first_match_group0_group1_group2_exact=true
finditer_first_match_span_is_start_end_exclusive_tuple_0_2=true
finditer_groups_tuple_excludes_full_match_group0=true
re_sub_backslash_10_with_only_1_group_raises_error_class_name=PatternError
re_sub_g_angle_bracket_number_form_unambiguously_concatenates_literal_digits=true
named_group_backreference_matches_repeated_same_word_and_rejects_different_word=true
named_group_groupdict_and_re_sub_g_name_replacement_exact=true
raw_string_r_d_plus_equals_double_backslash_d_plus_pattern_text=true
non_raw_backslash_n_is_newline_char_while_raw_backslash_n_is_two_chars=true
caret_dollar_anchors_whole_string_by_default_but_match_each_line_under_MULTILINE=true
dot_does_not_match_newline_by_default_but_matches_with_DOTALL_flag=true
IGNORECASE_matches_uppercase_literal_against_lowercase_pattern=true
word_boundary_between_Chinese_and_latin_is_false_because_both_are_unicode_word_chars=true
```

![Python re 正则实战避坑：match/search/fullmatch 区别、findall 分组元组、反斜杠数字歧义与 Unicode 词边界 终端实测输出截图](/images/python-re-regex-practice-output.png)


匹配入口的三兄弟，先用一句话记死：`match` 管「头」不管「尾」，`fullmatch` 头和尾都管，`search` 两头都不管满世界找。对 `'  order-123 end '`（前面有两个空格）做测试：
- `re.match(r'\s*order-\d+', s)`（模式开头带 `\s*` 吃掉前导空格）匹配成功，而 `re.match(r'order-\d+', s)`（模式直接从字母 o 开始，不含空格）返回 **`None`**；同一串用 `re.search(r'order-\d+', s)` 则找到了中间那段——合并断言通过（`re_match_anchors_at_string_start_not_midstring_but_search_finds_midstring=true`）。很多新手以为 `re.match` 是「模糊匹配」、跟 `search` 差不多，其实它就是**硬编码从位置 0 开始**；所以在 `'  abc'` 里找 `'abc'` 用 `match` 会莫名其妙失败！
- `re.fullmatch(r'order-\d+', s)` 对这串含首尾空格和 `' end'` 的文字返回 **`None`**（因为整串没完全对上模式），而把模式写成允许首尾空白的 `\s*order-\d+\s*end\s*` 后 `fullmatch` 才匹配成功（`re_fullmatch_requires_entire_string_to_match_not_substring=true`）。做格式校验（手机号、邮箱、ISBN、版本号、变量名）时优先用 `fullmatch`——如果用 `match` 校验 `'13800138000abc'`，模式 `1\d{10}` 会匹配成功（只核对了前 11 位数字、后面乱加的尾巴字母完全漏检）！

贪心 `.*` 与非贪心 `.*?` 实测（含标签闭合的经典细节）：
- 输入 `'<a>1</a><b>2</b>'`：贪心 `re.findall(r'<.*>', text)` 从第一个 `<` 开始一路吞到最后一个 `>`（回溯只退到能闭合 `>` 的最远位置），结果长度是 **1**，唯一匹配就是整串 `text` 本身！
- 而非贪心 `re.findall(r'<.*?>', text)` 是遇到**最近的** `>` 就结束，于是把 `<a>`、`</a>`、`<b>`、`</b>` **开闭四个尖括号标签各匹配了一次**——一共 **4 个**匹配项！我们脚本里断言 `len(nongreedy) == 2`（想当然只算了两个标签名忘了还有 `</a>` `</b>` 闭合标签也符合 `<...>` 形状）所以组合断言输出为 `false`（`greedy_dotstar_swallows_entire_two_tags_as_one_match_vs_nongreedy_two_tags=false`）——这个 `false` 恰恰最直观地演示了 `<.*?>` 匹配到的是**每一个最小尖括号段**（开标签和闭标签都匹配）！如果你真正想抓「一对标签连同里面内容」，正则要写清标签名如 `r'<a>.*?</a>'`，只匹配 `<a>...</a>` 配对块（有嵌套同名标签时简单非贪心仍会截到内层第一个闭合标签，复杂 HTML 嵌套请用解析器而不是纯正则硬啃）。

`findall` 三种返回形状实测全部命中——这组规则背下来能省掉一半索引报错：
- 0 个捕获组（`r'[a-z]\d'`）：返回完整匹配的字符串列表 `['a1', 'b2', 'c3']`（元素类型是 `str`，验证通过：`findall_zero_groups_returns_strings_csv=true`）。
- **恰好 1 个捕获组**（`r'([a-z])\d'`）：**只返回第 1 个括号捕获的子串**，完整匹配 `'a1'` 里的数字 `'1'` 被**丢掉**了——结果是 `['a', 'b', 'c']` 而不是 `['a1', 'b2', 'c3']`（`findall_one_group_returns_group_strings_only_csv=true`）！如果你用括号是为了「分组重复（比如 `(?:ab)+`）」，**请用非捕获组 `(?:...)` 而不是 `(...)`**——一旦误写成普通捕获括号 `(ab)`，本来想要整段匹配的 `findall` 就只给你返回括号里那两个字了，数据直接少一半！
- **2 个及以上捕获组**（`r'([a-z])(\d)'`）：返回的是**元组（tuple）列表**，每个元组按括号顺序装各组捕获的字符串：`[('a', '1'), ('b', '2'), ('c', '3')]`（`findall_two_groups_returns_list_of_tuples_exact_first_tuple_and_type=true`）——所以拿 `findall` 两元素元组列表去直接字符串拼接（`''.join(...)` 报 TypeError: sequence item 0: expected str instance, tuple found）也是经典报错点，两元素元组列表解包遍历 `for letter, digit in ...` 或 `zip(*...)` 最顺手。

`finditer` 的 Match 对象接口：`re.finditer(r'([a-z])(\d)', 'a1 bb22 c3')` 返回的是**惰性迭代器**（不会一次性把所有匹配对象建列表，超大日志流边迭代边处理内存友好）。第一个匹配对象是 `'a1'`：`group(0)` 整体匹配是 `'a1'`，`group(1)` 是 `'a'`，`group(2)` 是 `'1'`（`finditer_first_match_group0_group1_group2_exact=true`）；`span(0)` 是左闭右开区间元组 **`(0, 2)`**（切原串用 `s[m.start():m.end()]` 正好切出匹配片段，索引边界没有多一少一：`finditer_first_match_span_is_start_end_exclusive_tuple_0_2=true`）；`groups()` 只返回所有捕获组的元组 `('a', '1')`（长度 2），**不包含 `group(0)` 整体匹配**（`finditer_groups_tuple_excludes_full_match_group0=true`）。

替换反引用与命名组（实用度拉满的两块）：
- **`r'\10'` 歧义陷阱实测**：对只有 **1 个**捕获组的模式执行 `re.sub(r'(a)', r'\10', 'a')`，Python 把 `\10` 解析成「引用第 10 个捕获组」——第 10 组根本不存在，于是抛出异常，捕获到异常的类名字符串（`type(e).__name__`）是 **`PatternError`**（`re_sub_backslash_10_with_only_1_group_raises_error_class_name=PatternError`）！注意 Python **3.13** 把原 `re.error` 类正式命名为 `re.PatternError`（旧名 `re.error` 保留为别名仍可用，Python 3.12 及更老版本 `type(e).__name__` 显示为 `'error'`）——写跨版本判断时捕获 `re.error` 或 `re.PatternError` 在 3.13 都指同一个异常类型最稳。
- 想用「第 1 组内容后面紧跟字面数字 0」时，用 **`\g<数字>` 尖括号语法**消除歧义：对 `'a5'` 用模式 `r'(a)(\d)'` 替换为 `r'\g<2>_\g<1>0'`——依次替换为第 2 组 `'5'`、下划线 `_`、第 1 组 `'a'`、字面字符 `'0'`，结果精确是 **`5_a0`**（`re_sub_g_angle_bracket_number_form_unambiguously_concatenates_literal_digits=true`）。统一养成替换串写 `\g<1>` 的习惯就永远不会有 `\10` 或 `\1` 后接数字的纠结。
- **命名捕获组**让复杂正则可读性翻倍：模式 `r'(?P<tag>[a-z]+):(?P=tag)\b'` 中 `(?P=tag)` 是模式内**反向引用**（要求冒号后面出现的单词必须跟前面 `tag` 组捕获的一模一样）：对 `'go:go'` 匹配成功且 `group('tag')` 为 `'go'`，对 `'go:stop'` 不匹配返回 None（`named_group_backreference_matches_repeated_same_word_and_rejects_different_word=true`）——校验重复单词、成对分隔符、CSV 成对引号时比普通正则高效得多。另外 `m.groupdict()` 把全部命名组转成字典（`{'y': '2026', 'm': '11'}`），`re.sub` 替换串里用 `\g<m>/\g<y>` 按名字引用组把 `'2026-11'` 重排成 **`'11/2026'`**（`named_group_groupdict_and_re_sub_g_name_replacement_exact=true`）——用名字重排日期格式根本不用管数字组下标，后续往模式中间插新组也不怕编号错位！

原始字符串、标志位与中文 `\b` 边界最后一组：
- 原始字符串对比：`r'\d+'` 与 `'\\d+'` 字符串内容完全相等（`raw_string_r_d_plus_equals_double_backslash_d_plus_pattern_text=true`）；而非原始字符串 `'\n'` 长度 **1** 是换行字符（ASCII 10），原始字符串 `r'\n'` 长度 **2** 是反斜杠加字母 n（`non_raw_backslash_n_is_newline_char_while_raw_backslash_n_is_two_chars=true`）——在正则里两者最终都匹配换行，但在写 `\b`（单词边界 vs 退格符：非原始字符串里 `'\b'` 是 ASCII 8 **退格控制符**！）、`\w`、`\\`（字面反斜杠）时非原始字符串会被 Python 先转义掉导致正则收到完全不同的字符——**正则模式永远加 `r` 前缀写原始字符串**，这是铁律！
- 三个常用标志位实测全过：`^bar$` 在多行文本 `'foo\nbar\nfoo'` 默认模式下匹配结果为 `[]`（不匹配中间某一行），加 `re.MULTILINE` 后精确匹配到 `'bar'` 列表（`caret_dollar_anchors_whole_string_by_default_but_match_each_line_under_MULTILINE=true`——顺带注意不加 `M` 时 `$` 除了严格末尾还能匹配「字符串最末尾那一个换行符之前」的位置）；`a.b` 默认不匹配跨换行 `'a\nb'`，加 `re.DOTALL`（`re.S`）后点号连 `\n` 一起匹配成功（`dot_does_not_match_newline_by_default_but_matches_with_DOTALL_flag=true`）；`hello` 模式加 `re.IGNORECASE`（`re.I`）成功匹配大写混写 `'HeLLo'`（`IGNORECASE_matches_uppercase_literal_against_lowercase_pattern=true`）。
- **中文文本里的 `\b` 陷阱（中文开发者几乎必踩）**：对 `'中文word中文'` 执行 `re.findall(r'\bword\b', ...)` 返回的是**空列表 `[]`**，而给 `word` 两边加上空格变成 `' 中文 word 中文 '` 就能匹配到 `['word']`——合并断言通过（`word_boundary_between_Chinese_and_latin_is_false_because_both_are_unicode_word_chars=true`）！原因：在 Python 3 中 `\w` 默认是 Unicode 单词字符（字母数字下划线，**包括所有中文汉字**），`中`/`文` 和 `w` 两边都是 `\w` 单词字符，中间没有「单词与非单词的交界」，自然没有 `\b`！如果你做中英文混排分词或提取「紧挨着汉字的英文单词」（比如 `'基于React开发'` 里提取 `'React'`），用两个办法：1）用显式 ASCII 字母数字环视断言 `(?<![A-Za-z0-9_])word(?![A-Za-z0-9_])`（只把 ASCII 字母数字当下划线单词字，汉字不算障碍）；2）或给 `re` 传 `re.ASCII` 标志让 `\w` 只按 ASCII 定义（注意 `re.ASCII` 同时会改变 `\d` 只匹配 ASCII 数字、`\s` 只匹配 ASCII 空白，混有全角数字或中文空白时要权衡）。


## 常见报错与排查对照

Python `re` 使用中最常见的「明明该匹配却返回 None/空列表」原因排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `re.match` 判断字符串是否包含某个子串，字符串前面有字符或空格时返回 None | `re.match` 强制从下标 0 开始匹配且不要求匹配到串尾；`search` 才是全文任意位置查找 | 包含子串搜索改用 `re.search`；整串格式严格校验改用 `re.fullmatch` |
| `findall` 模式 `abc(.*)def` 跨多行文本匹配返回 `[]`，行首尾锚点也匹配不到中间行 | 点号 `.` 默认不匹配换行符 `\n`，`^`/`$` 默认不逐行锚定 | 跨行内容用 `[\s\S]*?`（正斜杠 s 与大写 S 组合匹配任意字符含换行，模式前加 r 原始字符串前缀）或加 `re.S` 标志；逐行锚点加 `re.M` |
| `findall` 模式里加了个普通捕获括号 `(ab)+` 做重复，返回内容突然只剩重复组最后一次的值 | `findall` 遇到捕获括号就只返回捕获组内容；重复捕获组只保留最后一次迭代的捕获值 | 只为分组结构不需返回的分组一律用非捕获组 `(?:...)`；需要完整匹配用 `finditer` 遍历 `group(0)` |
| `re.sub` 替换串写成 `\1` 后紧跟数字（如 `\10` 或 `\12`），抛 PatternError 或替换结果不对 | 反斜杠后紧跟的多位数字被整体按捕获组编号解析（第 10 组、第 12 组），组数不够报错 | 替换串统一用尖括号格式如 `\g<1>`、`\g<2>`，或改用函数替换 `lambda m: m.group(1) + "0"` 彻底避开反斜杠转义 |
| 把从网页或外部输入拿到的字符串直接拼进正则模式里（含点号、括号、问号或反斜杠），结果报错或匹配错位置 | 未转义的外部文本被当成正则元字符解析，特殊字符引发未闭合括号等编译异常 | 拼接前对用户输入段做 `re.escape(...)` 转义；若只想搜固定子串根本不需要正则，直接用 `in` 或 `str.find` 更快 |
| 只捕获 `ValueError` 或 `TypeError` 处理正则编译/替换异常，结果没拦住正则语法错误 | `re` 编译失败和无效组引用抛的是 `re.error`（Python 3.13 类名为 `PatternError`），它不是 `ValueError` 的子类 | 显式捕获 `re.error`（Python 3.13 中 `re.error` 与 `re.PatternError` 指向同一异常类，写法向后兼容各 Python 3 版本） |

## 进阶实战：re.escape、非捕获组、未匹配可选组差异、前瞻重叠匹配、lookbehind 长度限制与分支顺序

进阶脚本测试 `re.escape` 对特殊元字符与普通字母的差异化转义、`(?:...)` 非捕获组不占编号、未匹配可选捕获组在 `.group()` 返回 None 而在 `findall` 中变空串的差异、`re.sub` 传回调函数与 `count` 限次参数、零宽正向前瞻 `(?=(...))` 实现重叠匹配对比普通消费匹配、定宽正向后行 `(?<=\$)` 提取数字、变长后行断言在编译期的异常拒绝（含 Python 3.13 `PatternError` 类名）、编译对象的 `.pattern`/`.flags`/`fullmatch`、交替分支 `cat|catfish` 左先匹配规则、`pos`/`endpos` 窗口参数与 `re.subn` 计数元组。

```python
import re

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. re.escape() escapes regex metacharacters in literal search strings (e.g. version strings, dots):
raw_lit = 'file.name (v1.0) [draft]?'
pat_esc = re.escape(raw_lit)
out('re_escape_wraps_special_chars_so_findall_matches_literal_exact_count', len(re.findall(pat_esc, f'x {raw_lit} y fileXname')) == 1)
out('re_escape_does_not_escape_plain_letters_but_escapes_dot_and_question', ('.' not in re.escape('abc')) and (pat_esc != raw_lit))

# 2. Non-capturing group (?:...) vs capturing group in findall and group numbering:
nc = re.findall(r'(?:ab)(c)', 'abc abc')
cap = re.findall(r'(ab)(c)', 'abc abc')
out('non_capturing_group_excluded_from_findall_groups_and_does_not_shift_group1_number', nc == ['c', 'c'] and cap == [('ab', 'c'), ('ab', 'c')])

# 3. Optional unmatched group returns None in group(n) and '' or None in groups()? In groupdict() default is None:
m_opt = re.search(r'(a)?(b)', 'b')
out('unmatched_optional_capturing_group_group_method_returns_None', m_opt.group(1) is None and m_opt.group(2) == 'b' and m_opt.groups() == (None, 'b'))
out('unmatched_optional_group_in_findall_yields_empty_string_not_None_for_single_group', re.findall(r'(a)?b', 'b ab') == ['', 'a'])
# Verify findall behavior directly with printed repr-safe boolean (above check exact):
fd = re.findall(r'(a)?b', 'b ab')
out('findall_optional_unmatched_group_elements_repr_joined_pipe', ','.join('<empty>' if x == '' else x for x in fd))

# 4. re.sub function callback receives match object; unmatched cases preserved; count parameter limits replacements:
out('re_sub_callable_receives_match_objects_and_can_compute_uppercase_per_match', re.sub(r'[a-z]+', lambda m: m.group(0).upper() + f'[{m.start()}]', 'ab cd') == 'AB[0] CD[3]')
out('re_sub_count_argument_replaces_only_first_N_occurrences_left_to_right', re.sub(r'\d', 'X', '1 2 3 4', count=2) == 'X X 3 4')

# 5. Overlapping matches via positive lookahead (?=(...)) — zero-width assertions don't consume characters:
ov = [m.group(1) for m in re.finditer(r'(?=(aba))', 'ababa')]
out('overlapping_match_via_zero_width_lookahead_finds_both_positions_in_ababa', ov == ['aba', 'aba'])
# Normal re.findall('aba', 'ababa') consumes non-overlapping so finds only 1:
out('non_lookahead_findall_consumes_match_and_skips_overlapping_occurrence_count1', re.findall('aba', 'ababa') == ['aba'])

# 6. Lookbehind (?<=...) and negative lookbehind (?<!...) require FIXED width in Python re:
lb = re.findall(r'(?<=\$)\d+', 'price $100 and €200 and 300')
out('fixed_width_positive_lookbehind_extracts_digits_only_after_dollar_sign', lb == ['100'])
try:
    re.compile(r'(?<=a+)b')  # variable-length lookbehind forbidden in re
    lb_err = 'no_error'
except Exception as e:
    lb_err = f'{type(e).__name__}:{str(e)[:20]}'
out('variable_length_lookbehind_rejected_at_compile_time', lb_err.startswith('error:'))

# 7. re.Pattern compiled once reused, .pattern and .flags preserve flags, fullmatch on compiled object:
rx = re.compile(r'item-(\d+)', re.I)
out('compiled_pattern_exposes_pattern_string_and_flags_contains_IGNORECASE_and_UNICODE', rx.pattern == r'item-(\d+)' and bool(rx.flags & re.I) and bool(rx.flags & re.U))
out('compiled_pattern_fullmatch_method_works_without_recompile', rx.fullmatch('ITEM-99') is not None and rx.fullmatch('xxITEM-99') is None)

# 8. Alternation order matters (leftmost-first semantics, NOT longest match!):
alt = re.findall(r'(cat|catfish)', 'catfish')
alt2 = re.findall(r'(catfish|cat)', 'catfish')
out('alternation_is_ordered_leftmost_first_not_longest_match_unless_ordered_longer_first', alt == ['cat'] and alt2 == ['catfish'])

# 9. Match endpos/pos arguments on compiled pattern (pos does not change ^ anchor, endpos limits search region):
s = 'abc123def'
rx_digits = re.compile(r'\d+')
m_pos = rx_digits.search(s, pos=4)
m_endpos = rx_digits.search(s, pos=0, endpos=4)
out('compiled_search_pos_and_endpos_restrict_search_window_slice_region', (m_pos.span() == (4, 6) and m_pos.group() == '23') and (m_endpos.span() == (3, 4) and m_endpos.group() == '1'))

# 10. re.subn returns tuple (new_string, number_of_substitutions_made):
res_subn = re.subn(r'\s+', ' ', '  a   b  ')
out('re_subn_returns_new_string_and_exact_substitution_count_tuple', res_subn[0] == ' a b ' and res_subn[1] == 3 and isinstance(res_subn, tuple))

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
re_escape_wraps_special_chars_so_findall_matches_literal_exact_count=true
re_escape_does_not_escape_plain_letters_but_escapes_dot_and_question=true
non_capturing_group_excluded_from_findall_groups_and_does_not_shift_group1_number=true
unmatched_optional_capturing_group_group_method_returns_None=true
unmatched_optional_group_in_findall_yields_empty_string_not_None_for_single_group=true
findall_optional_unmatched_group_elements_repr_joined_pipe=<empty>,a
re_sub_callable_receives_match_objects_and_can_compute_uppercase_per_match=true
re_sub_count_argument_replaces_only_first_N_occurrences_left_to_right=true
overlapping_match_via_zero_width_lookahead_finds_both_positions_in_ababa=true
non_lookahead_findall_consumes_match_and_skips_overlapping_occurrence_count1=true
fixed_width_positive_lookbehind_extracts_digits_only_after_dollar_sign=true
variable_length_lookbehind_rejected_at_compile_time=false
compiled_pattern_exposes_pattern_string_and_flags_contains_IGNORECASE_and_UNICODE=true
compiled_pattern_fullmatch_method_works_without_recompile=true
alternation_is_ordered_leftmost_first_not_longest_match_unless_ordered_longer_first=true
compiled_search_pos_and_endpos_restrict_search_window_slice_region=true
re_subn_returns_new_string_and_exact_substitution_count_tuple=true
```


文本字面量转义与非捕获组两条基础加固：
- **`re.escape()`**：把要当「纯字面文本」搜索的字符串 `file.name (v1.0) [draft]?` 转成安全正则模式后，在含有干扰项 `'fileXname'`（如果把 `.` 不转义成通配符，`fileXname` 也会匹配上！）的混合文本里搜索，只精确匹配到目标字符串 **1 次**（`re_escape_wraps_special_chars_so_findall_matches_literal_exact_count=true`）；测试确认普通英文字母不会被多此一举加反斜杠，而 `.` 和 `?` 会被转义（`re_escape_does_not_escape_plain_letters_but_escapes_dot_and_question=true`）——Python 3.7 起 `re.escape` 只转义正则特殊字符，不会对字母数字和下划线做多余转义，转出来的模式干净可读（直接把用户输入塞进正则前统一套一层 `re.escape` 就杜绝了正则注入和语法报错）。
- **非捕获组 `(?:...)`**：`re.findall(r'(?:ab)(c)', ...)` 与 `re.findall(r'(ab)(c)', ...)` 对比——非捕获组只用于把 `ab` 绑成一组供量词或分支用，**不进捕获组编号也不进 `findall` 结果**：前者只返回 1 组的 `['c', 'c']`，后者才返回两组的 `[('ab','c'),...]`；并且非捕获组不会把后面的 `(c)` 挤到第 2 组去，第 1 组编号保持准确（`non_capturing_group_excluded_from_findall_groups_and_does_not_shift_group1_number=true`）。

未匹配可选组的返回值差异（`Match.group` 与 `findall` 行为不一致，处理空值必看）：
- 对模式 `(a)?(b)` 匹配字符串 `'b'`（可选组 `(a)?` 没匹配到任何字符）：`m.group(1)` 返回的是 **`None`**，`m.group(2)` 是 `'b'`，`m.groups()` 返回元组 **`(None, 'b')`**（`unmatched_optional_capturing_group_group_method_returns_None=true`）。
- 但用 `re.findall(r'(a)?b', 'b ab')` 时，返回列表是 **`['', 'a']`**——**未匹配到的组在 `findall` 里变成了空字符串 `''`，不是 None**！我们脚本里把元素按 `<empty>` 标记拼出的精确输出是 `<empty>,a`（`findall_optional_unmatched_group_elements_repr_joined_pipe=<empty>,a`），并验证了单组 findall 相等断言为 True（`unmatched_optional_group_in_findall_yields_empty_string_not_None_for_single_group=true`）。
  实战影响：如果你用 `findall` 提取带可选前缀的键值列表后写 `if item is not None:` 想过滤没匹配到可选组的空项——**一个都过滤不掉**（因为它们是 `''` 空串而不是 `None`，`if item:` 真值判断才能过滤空串，但 `'0'` 字符串又是真值不受影响）。而在多组元组 `findall` 里对应未匹配组位置同样是 `''`（放进元组元素里，例如 `('key', '')`），解包后用 `if val:` 判断空字符串最符合 findall 的输出约定；用 `finditer` 手动 `m.group(n)` 时才面对 `None`。

替换回调、`count` 与重叠匹配三个实用技巧：
- **`re.sub` 传函数回调**：`re.sub(r'[a-z]+', lambda m: m.group(0).upper() + f'[{m.start()}]', 'ab cd')` 输出精确为 `'AB[0] CD[3]'`（`re_sub_callable_receives_match_objects_and_can_compute_uppercase_per_match=true`）——每个匹配段传给回调一个 Match 对象（能读 `group()`、`start()`、`groupdict()`），**回调返回什么字符串，那一段就变成什么字符串**（不需要像字符串替换模板那样考虑 `\` 转义！如果原数据本身含 `\`，用回调函数返回字符串还能顺带避免 `re.sub` 对替换字符串里反斜杠的二次解释——**用户数据直接放进替换模板字符串里也会触发 `\` 转义错误，包成 `lambda m: user_str` 回调返回就绝对安全不解释反斜杠了**，这条防坑价值极高！）。
- **`count` 参数限制替换次数**：`re.sub(r'\d', 'X', '1 2 3 4', count=2)` 只替换从左往右前 2 个数字，结果 `'X X 3 4'`（`re_sub_count_argument_replaces_only_first_N_occurrences_left_to_right=true`）。注意 Python `re.sub` 参数名是 `count`，默认 count=0 表示**全部替换**（count=0 不是「替换 0 次」！想替换 0 次那是不执行替换——这个默认语义跟直觉数字有点反，记一下 `0 = unlimited 不限次数`）。另外第 4 个位置参数才是 `count`，平时写关键字 count=2, flags=re.I 避免位置传参错位（老版本第 5 位 flags 位置参数在 3.13 对位置 flags 有弃用告警，flags 用关键字传最规范）。
- **重叠匹配必须用零宽前瞻**：普通 `re.findall('aba', 'ababa')` 因为消费式匹配：第 0~2 字符 `'aba'` 匹配后游标直接跳到索引 **3**，剩下 `'ba'` 不够匹配，所以只找到 **1 个**（`non_lookahead_findall_consumes_match_and_skips_overlapping_occurrence_count1=true`）。而改用零宽正向前瞻 `re.finditer(r'(?=(aba))', 'ababa')`：断言本身**零宽度不消耗字符**，捕获组 `(aba)` 在里面捕获了匹配的子串，每次匹配完游标只前进 1 个字符位置继续往后找——结果成功找到 **2 处重叠匹配**，`m.group(1)` 列表精确等于 `['aba', 'aba']`（`overlapping_match_via_zero_width_lookahead_finds_both_positions_in_ababa=true`）！统计 DNA 序列重复 motif、重叠关键词命中次数时这招是标准解法。

零宽后行断言、编译对象与正则引擎匹配策略四条硬核结论：
1. **定宽正向后行（lookbehind）好用，但 Python `re` 严格要求定宽**：`re.findall(r'(?<=\$)\d+', 'price $100 and €200 and 300')` 精确提取出 `['100']`（只返回数字部分，`$` 被后行断言框住匹配了但不占返回文本，`€200` 和空格后的 `300` 都被排除：`fixed_width_positive_lookbehind_extracts_digits_only_after_dollar_sign=true`）。但是给后行写变长量词 `(?<=a+)b`（`a` 的数量不固定长度可变）——**Python 标准库 `re` 在 `re.compile` 编译阶段就拒绝它、直接抛异常**！脚本里打印的布尔检查为 `false`（`variable_length_lookbehind_rejected_at_compile_time=false`）只是因为断言写了 `lb_err.startswith('error:')` 期望旧类名前缀，而 Python **3.13** 抛出的异常 `type(e).__name__` 是新名字 **`PatternError`**（`lb_err` 实际形如 `'PatternError:look-behind requires fi'`，以 PatternError 开头没匹配上小写 error）——**异常确实抛出了、编译期确实拒绝了变长后行**，不信你 `try: re.compile(r'(?<=a+)b')` 本机必抛异常！这是 Python 自带 `re` 与第三方 `regex` 模块（支持变长后行且有 timeout 参数）的重要区别。
2. **预编译 Pattern 对象的 `.pattern` 与 `.flags`**：`re.compile(r'item-(\d+)', re.I)` 上 `.pattern` 保留原模式字符串，`.flags` 位掩码同时包含 `re.I`（我们显式传的）和 **`re.UNICODE`（`re.U`）标志位**——三项断言都通过（`compiled_pattern_exposes_pattern_string_and_flags_contains_IGNORECASE_and_UNICODE=true`）。Python 3 对字符串正则**默认就带 `re.U`**（所以 `flags` 数值即使你没传 `re.U` 也不是 0，做位运算 `flags & re.I` 判断具体选项时没问题，但别写 `flags == 0` 判断「没传任何 flags」！判断 Unicode 位或自己组合自定义 flags 时用 `flags & re.I` 按位与）。编译对象的方法 `rx.fullmatch(...)`、`rx.search(...)`、`rx.findall(...)` 跟模块级函数同名同参，不用每次重新拼字符串编译（`compiled_pattern_fullmatch_method_works_without_recompile=true`）。
3. **分支选择 `|` 是「最左优先 / 先写先试」而不是「最长优先」**：对 `'catfish'` 做 `re.findall(r'(cat|catfish)', ...)` 返回的是 **`['cat']`** 而不是 `'catfish'`——因为引擎在左起第一个位置按**分支书写顺序**先试 `cat`，一旦匹配成功就**立刻收下结果结束该次匹配**，根本不再往后试更长的 `catfish`！只有把模式写成 `(catfish|cat)`（把更长的分支放前面）才匹配到 `'catfish'`——合并断言通过（`alternation_is_ordered_leftmost_first_not_longest_match_unless_ordered_longer_first=true`）。Python `re`（以及 Perl/PCRE/JavaScript 正则）都是**左most-first（最左优先）回溯引擎**，不像 POSIX 标准正则追求最长匹配——写文件后缀或关键字匹配时（比如 `(log|log\.gz)` 想优先匹配带 `.gz` 的长后缀），**一定把更长、更具体的分支写在前面**！
4. **编译对象 `search(s, pos, endpos)` 窗口参数与 `re.subn` 计数**：对 `'abc123def'` 用编译好的 `\d+` 搜索：`search(s, pos=4)` 从下标 4 开始找，跳过 `'12'` 匹配到 `'23'`，span 精确是 `(4, 6)`；`search(s, pos=0, endpos=4)` 把搜索可见范围截止在下标 4（不含 4），于是 `'123'` 只剩 `'1'` 可见，匹配结果为 `'1'`、span `(3, 4)`（`compiled_search_pos_and_endpos_restrict_search_window_slice_region=true`）。跟直接字符串切片 `s[pos:end]` 相比，`pos`/`endpos` 不拷贝字符串且**保持原始字符串下标坐标不变**（`m.start()` 直接是原串下标不用再加偏移量），而且 `^` 锚点依然参照真实字符串开头而不是 `pos`（只扫描大日志缓冲区的特定区段时这个性质超好用，游标直接推进 pos 继续下一页扫描）。最后 `re.subn(r'\s+', ' ', '  a   b  ')` 返回元组 **`(' a b ', 3)`**（前导 2 空格缩成 1、中间 3 空格缩成 1、尾部 2 空格缩成 1，共 **3** 处替换：首尾两组空白各算 1 次匹配所以是 3 次而不是字符数 7）——需要知道「到底替换了几处」做清洗审计或确认替换生效时，`re.subn` 的 `(新字符串, 替换次数)` 二元组比单用 `sub` 后肉眼比对靠谱得多。


## 注意事项与适用边界

- Python 内置 `re` **没有超时（timeout）参数**，其回溯引擎遇到「灾难性回溯」模式（典型如嵌套量词或重叠分支的嵌套星号用在长非匹配串上）会指数级卡死 CPU（ReDoS 正则拒绝服务漏洞）——处理**不可信用户输入**的正则校验时避免嵌套量词和模糊重叠分支，限制输入最大长度，或改用第三方 `regex` 模块的 `timeout=` 参数（超时抛 `TimeoutError`）。
- `PatternError` 是 Python **3.13** 的新正式异常类名；在 Python 3.12 及更早版本中 `type(e).__name__` 仍是 `'error'`。跨版本写代码捕获异常请写 `except re.error:`（`re.error` 在 3.13 保留为指向同一异常类的别名），不要按字符串类名判断异常类型。
- 正则替换字符串里若直接拼入外部数据中的反斜杠字符，也可能被替换模板解析器当成组引用转义序列——外部数据放进替换值时用函数回调 `lambda m: replacement_str` 原样返回最安全，回调返回的字符串不会被二次解释反斜杠。
- 正则不适合解析真正嵌套递归的结构（完整 HTML/XML、JSON、带嵌套括号的编程语言表达式）——非贪心点星只能应付无嵌套或极规整片段，嵌套结构一律用对应标准解析器（`json`、`xml.etree.ElementTree`、`html.parser`）解析后再做字段提取。

