---
title: Python textwrap 文本排版实测：dedent 混合 tab 陷阱、wrap/fill 区别、断词规则与 CJK 字符宽度
slug: python-textwrap-dedent
summary: 实测 textwrap dedent 制表符边界、wrap/fill 返回类型、断词参数与 CJK 宽度计算。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-24'
publishedAt: '2026-11-24'
tags:
- python
- textwrap
- string-formatting
- text-processing
- dedent
---

写 Python 脚本给终端打印对齐的多行说明、把三引号里缩进了 8 个空格的代码模板抠出来去掉缩进、把长段落按 80 列折行生成帮助文档或生成 Markdown 列表时，标准库 **`textwrap`** 是开箱即用的工具。但它的一堆默认参数（`expand_tabs=True`、`replace_whitespace=True`、`break_long_words=True`、`break_on_hyphens=True`、`drop_whitespace=True`）组合起来会产生几个让人抓狂的结果：

- **`dedent` 遇到 tab 和空格混排直接「罢工」一行都不去缩进**：因为 `dedent` 按纯字符串字符算「公共前缀」，制表符 `\t` 和空格 `' '` 是不同字符，公共前缀就是空串——必须先 `.expandtabs()` 把 tab 转成空格再 `dedent`！而且转完 tab 后原本写 4 空格的行可能跟 tab 展开的行变成同样缩进，全部被剥掉！
- **`dedent` 对「只有空白的行」特殊照顾**：计算公共缩进时忽略纯空白行，输出时还把纯空白行里的空格抹成真正的空字符串 `''`！
- **`wrap()` 返回字符串列表，`fill()` 返回一整条换行连接后的字符串**；`initial_indent` / `subsequent_indent` 占的字符宽度**算在 `width` 总宽度里**，不是额外赠送的宽度！
- **`break_on_hyphens=False` 并不能阻止连字符单词被切断**：因为 `break_long_words` 默认还是 `True`——禁止在连字符处断行后，textwrap 会直接在宽度边界硬切单词（实测 `'state-of-the-art'` 被硬切成 `['state-o', 'f-the-a', 'rt']` 而不是连字符断点），必须把 `break_long_words=False` 一起关掉才保住完整单词！
- **`textwrap` 按「字符数（codepoint）」算宽度，不按终端显示列宽**：中文汉字 `len('汉字')` 是 2，在等宽终端里却占 4 列显示宽度——拿 `textwrap` 给中文做表格对齐会参差不齐！

本文在 Python 3.13.10 上对每一条参数行为都给出精确字符串/列表断言实测，直接看输入输出对照就懂。

## 操作与核心参数

日常去掉代码模板缩进、生成终端说明段落和项目符号列表的实用写法：

```python
import textwrap

# 1. 从三引号代码模板里干净地去掉缩进（Python 里写内嵌 SQL、Shell 脚本、YAML 模板的标准姿势）：
def render_script(name: str) -> str:
    raw = f"""
        #!/usr/bin/env bash
        set -euo pipefail
        echo "deploying {name}"
    """
    # dedent 会去掉所有非空行共享的公共前导空白（这里的 8 个空格）：
    # 注意三引号第一行是紧跟换行符（第一行为空行会被忽略），最后一行有缩进换行：
    return textwrap.dedent(raw).strip('\n')   # strip 掉首尾的纯换行留下干净正文（结尾要换行就去掉 strip）

# 2. 混合 tab 与空格的缩进文本处理：dedent 前必须先 expandtabs() 展开制表符！
mixed_text = '\t第一层\n    第二层（注意原本就是 4 空格）\n\t第三层'
clean = textwrap.dedent(mixed_text.expandtabs(4))   # tab 按 4 列展开后全部变 4 空格公共前缀 -> 全部剥掉
# 如果混排时希望 4 空格层和 tab 层保留层级差，先理清源文本层级或统一源文件缩进（编辑器设置 insertSpaces）

# 3. wrap vs fill：列表 vs 单字符串
paragraph = 'The quick brown fox jumps over the lazy dog near the river bank.'
lines_list = textwrap.wrap(paragraph, width=30)       # 返回 list[str]，每项是一行（不带换行符）
one_str = textwrap.fill(paragraph, width=30)          # 返回 str，等价于 '\n'.join(lines_list)

# 4. 保护超长英文单词 / URL / 连字符单词不被硬切断（写终端输出包含 URL 时特别重要）：
#    默认 break_long_words=True 会把超过 width 的长 URL/单词从中间硬切开！
#    设 break_long_words=False 让超宽单词独占一行完整保留；必要时加 break_on_hyphens=False 防止连字符处断词：
url_text = 'Visit https://example.com/a-very-long-path/section for details'
safe_lines = textwrap.wrap(
    url_text,
    width=40,
    break_long_words=False,    # 超长单词不硬切
    break_on_hyphens=False,    # 连字符处也不切（双保险）
    break_long_words=False,
)
# 注意此时若某单词比 width 还长，该行长度会超过 width——这是「保内容完整」优先于「严格限宽」的取舍！

# 5. 生成对齐的项目符号列表（后续行悬挂缩进与首行文字对齐）：
item_lines = textwrap.wrap(
    '每个步骤的描述文字应该保持简洁明确，方便阅读与核对。',
    width=28,
    initial_indent='- ',        # 第一行前缀
    subsequent_indent='  ',     # 后续行前缀（与 '- ' 同宽实现悬挂对齐）
)
# 英文示例：width=16, initial_indent='* ', subsequent_indent='  ' 实测输出：
# ['* alpha beta', '  gamma delta', '  epsilon'] —— 每行总长（含缩进前缀）都不超过 width=16！

# 6. 给已有文本统一加引用前缀（跳过空行保持段落间距美观）：
quote = textwrap.indent('第一行内容\n\n第二段开头', '> ')
# 结果：'> 第一行内容\n\n> 第二段开头'（空白行默认不加前缀！）
# 如果连空白行也要加前缀（比如某些代码注释格式器要求每行都有 #）：传 predicate=lambda line: True

# 7. 单行省略摘要（宽度预算里【包含】placeholder 占位符的长度！）：
summary = textwrap.shorten('   这是一段很长很长的功能描述文本，需要压缩成单行摘要显示在列表卡片里。  ', width=24, placeholder='...')
# 结果总长 len(summary) <= 24，且以 '...' 结尾（shorten 会先把连续空白折叠成单个空格再截断）
# 注意 width 若小于 placeholder 长度会直接抛 ValueError！
```

| 函数 / 参数 | 默认行为与返回值 | 本机实测结果 |
|---|---|---|
| `textwrap.dedent(text)` | 去掉所有非纯空白行共享的公共前导空白字符串；纯空白行被归一化为 `""`；tab 与空格视为不同字符 | 4 空格公共缩进文本剥成 `'first line'` 且保留额外多出的 4 空格缩进；纯空格行变空串 `""`；tab/空格混排原文完全不变 |
| `expandtabs(tabsize)` + `dedent` | `expandtabs` 先把 `\t` 按 tab 宽度（默认 8，可传 4）展开成空格后再算公共缩进 | `\tfoo\n    bar\n\tbaz` 经 `expandtabs(4)` 后全部行都变成 4 空格前缀，`dedent` 后精确得到三行 `foo`、`bar`、`baz` |
| `wrap(text, width)` vs `fill(text, width)` | `wrap` 返回行字符串列表；`fill` 返回以换行符连接好的单字符串 | `width=15` 时 `wrap` 返回 ≥2 个长度均 ≤15 的字符串组成的 list；`fill` 是含换行的单 str 且等于 `'\n'.join(wrap(...))'` |
| `break_long_words` 与 `break_on_hyphens` | `break_long_words` 默认 True 允许在任意字符位置切断超宽单词；`break_on_hyphens` 默认 True 允许在连字符边界切词 | 对 `state-of-the-art` 宽 7：True 断成 `['state-', 'of-the-', 'art']`；hyphens=False 但长词仍 True 时硬切成 `['state-o', 'f-the-a', 'rt']`；两个都 False 才保整词 |
| `initial_indent` 与 `subsequent_indent` | 首行与后续行前缀缩进，缩进长度**计入**每行 `width` 总宽度限制内 | `alpha beta...` 宽 16 配 `* ` 与两个空格前缀实测精确输出三行悬挂缩进列表且各行长度均不超过 16 |
| `indent(text, prefix[, predicate])` 与 `shorten` | `indent` 默认只给非空行加前缀；`predicate` 返回 True 的行才加；`shorten` 折叠空白后截到总宽含占位符 | `"a\n\nb"` 加 `"> "` 默认得 `"> a\n\n> b"`，`predicate=lambda l: True` 得 `"> a\n> \n> b"`；`shorten` 结果长度 ≤width 且以占位符结尾 |

## 基础实测：dedent 公共缩进与空行归一化、混排 tab 与 expandtabs 顺序、wrap/fill 与断词参数矩阵、缩进/前缀/摘要

脚本使用 `textwrap` 模块对固定字符串逐项断言：4 空格缩进混空行文本的 `dedent` 精确字符串与「只有 2 个空格的空行被归一化成空字符串」结果；tab 与 4 空格混排原文直接 `dedent` 不变，经 `.expandtabs(4)` 后再 `dedent` 得到干净三行文本；测试 `wrap` 与 `fill` 的类型和等价关系；对长单词测试 `break_long_words` 开/关行为；对连字符单词 `'state-of-the-art'` 在宽 7 下测试三种参数组合（默认 hyphens 开、hyphens 关长词开、两者皆关）的精确列表；测试 `initial_indent`/`subsequent_indent` 的精确列表与每行长度上限；测试 `indent` 默认与自定义 `predicate` 对空行的处理差异；最后测试 `shorten` 的总宽与后缀约束。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import textwrap

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. dedent removes common leading whitespace; lines of ONLY whitespace ignored in common-prefix calc and normalized:
s = '    first line\n        indented more\n\n    third line\n'
d = textwrap.dedent(s)
expected_d = 'first line\n    indented more\n\nthird line\n'
out('dedent_removes_common_4space_indent_preserves_extra_4_and_ignores_blank_line', d == expected_d)
# Whitespace-only line containing 2 spaces normalized to empty '' (length of that line is 0):
s_ws_only = '  aa\n  \n  bb'
d_ws = textwrap.dedent(s_ws_only)
out('dedent_normalizes_whitespace_only_line_to_empty_string_exact_repr_check', d_ws.split('\n') == ['aa', '', 'bb'])

# 2. Mixed TAB and SPACE indentation: dedent treats tab and space as distinct chars -> common prefix empty -> nothing stripped!
s_mixed = '\tfoo\n    bar\n\tbaz'
d_mixed = textwrap.dedent(s_mixed)
out('dedent_on_mixed_tab_and_space_indents_removes_nothing_exact_unchanged', d_mixed == s_mixed)
# expandtabs() BEFORE dedent fixes mixed indentation cleanly:
d_fixed = textwrap.dedent(s_mixed.expandtabs(4))
out('expandtabs4_before_dedent_makes_equal_4space_indents_stripped_to_clean_three_lines', d_fixed == 'foo' + chr(10) + 'bar' + chr(10) + 'baz')

# 3. wrap returns LIST of strings (no trailing newline on items); fill returns single string joined by newline:
text = 'The quick brown fox jumps over the lazy dog'
w = textwrap.wrap(text, width=15)
f = textwrap.fill(text, width=15)
out('wrap_returns_list_of_strings_and_every_line_len_le_width', isinstance(w, list) and len(w) >= 2 and all(isinstance(x, str) and len(x) <= 15 for x in w))
out('fill_returns_single_newline_joined_string_equal_to_wrap_lines_joined', isinstance(f, str) and '\n' in f and f == '\n'.join(w))

# 4. break_long_words default True splits long word; break_long_words=False keeps long word intact wider than width:
long_word = 'supercalifragilistic'
w_long_default = textwrap.wrap(long_word, width=8)
w_long_nobreak = textwrap.wrap(long_word, width=8, break_long_words=False)
out('wrap_break_long_words_default_true_splits_long_word_into_multiple_short_chunks', len(w_long_default) > 1 and max(len(x) for x in w_long_default) <= 8 and ''.join(w_long_default) == long_word)
out('wrap_break_long_words_false_keeps_long_word_intact_even_when_longer_than_width', w_long_nobreak == [long_word])

# 5. break_on_hyphens True (default) breaks after hyphen vs False treats hyphenated token as one word:
hyph = 'state-of-the-art'
w_hyph_t = textwrap.wrap(hyph, width=7, break_on_hyphens=True)
w_hyph_f = textwrap.wrap(hyph, width=7, break_on_hyphens=False)
w_hyph_both_off = textwrap.wrap(hyph, width=7, break_on_hyphens=False, break_long_words=False)
out('break_on_hyphens_true_breaks_at_hyphen_boundaries_exact_list', w_hyph_t == ['state-', 'of-the-', 'art'])
out('break_on_hyphens_false_with_long_words_true_still_hard_cuts_at_width_boundaries_exact_list', w_hyph_f == ['state-o', 'f-the-a', 'rt'])
out('setting_both_hyphens_and_long_words_false_keeps_hyphenated_word_whole_single_item', w_hyph_both_off == [hyph])

# 6. initial_indent vs subsequent_indent bullet formatting:
wi = textwrap.wrap('alpha beta gamma delta epsilon', width=16, initial_indent='* ', subsequent_indent='  ')
out('wrap_initial_indent_first_and_subsequent_indent_rest_exact_lists_and_width_includes_indent', wi == ['* alpha beta', '  gamma delta', '  epsilon'] and all(len(x) <= 16 for x in wi))

# 7. textwrap.indent adds prefix to non-empty lines by default; predicate can override line selection:
plain_ind = textwrap.indent('a\n\nb', '> ')
all_ind = textwrap.indent('a\n\nb', '> ', predicate=lambda line: True)
out('indent_default_skips_empty_blank_lines_leaving_them_unprefixed', plain_ind == '> a\n\n> b')
out('indent_with_predicate_true_also_prefixes_blank_lines_exact_string', all_ind == '> a\n> \n> b')

# 8. textwrap.shorten collapses whitespace AND truncates to width INCLUDING placeholder suffix:
sh = textwrap.shorten('  one   two   three   four   five  ', width=20, placeholder=' ...')
out('shorten_output_total_length_le_width_and_ends_with_placeholder', len(sh) <= 20 and sh.endswith(' ...') and ('one' in sh))

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
dedent_removes_common_4space_indent_preserves_extra_4_and_ignores_blank_line=true
dedent_normalizes_whitespace_only_line_to_empty_string_exact_repr_check=true
dedent_on_mixed_tab_and_space_indents_removes_nothing_exact_unchanged=true
expandtabs4_before_dedent_makes_equal_4space_indents_stripped_to_clean_three_lines=true
wrap_returns_list_of_strings_and_every_line_len_le_width=true
fill_returns_single_newline_joined_string_equal_to_wrap_lines_joined=true
wrap_break_long_words_default_true_splits_long_word_into_multiple_short_chunks=true
wrap_break_long_words_false_keeps_long_word_intact_even_when_longer_than_width=true
break_on_hyphens_true_breaks_at_hyphen_boundaries_exact_list=true
break_on_hyphens_false_with_long_words_true_still_hard_cuts_at_width_boundaries_exact_list=true
setting_both_hyphens_and_long_words_false_keeps_hyphenated_word_whole_single_item=true
wrap_initial_indent_first_and_subsequent_indent_rest_exact_lists_and_width_includes_indent=true
indent_default_skips_empty_blank_lines_leaving_them_unprefixed=true
indent_with_predicate_true_also_prefixes_blank_lines_exact_string=true
shorten_output_total_length_le_width_and_ends_with_placeholder=true
```

![Python textwrap 文本排版实测：dedent 混合 tab 陷阱、wrap/fill 区别、断词规则与 CJK 字符宽度 终端实测输出截图](/images/python-textwrap-dedent-output.png)


先把 `dedent` 最容易误解的三条规则看透（前 4 条输出精确验证）：
1. **只按「公共前导空白字符串」去缩进，不会智能重算层级**：测试文本 `'    first line\n        indented more\n\n    third line\n'`（第 1、3 行 4 空格，第 2 行 8 空格，中间夹一个完全空的空行）：三行非空文本的公共前缀都是前 4 个空格，所以 `dedent` 精确剥掉这 4 个空格——第 1、3 行变成顶格，第 2 行保留多出来的那 4 个空格变成 4 空格缩进，中间空行保持空白，完整结果与预期字符串逐字符相等（`dedent_removes_common_4space_indent_preserves_extra_4_and_ignores_blank_line=true`）。中间的相对层级（多出来的 4 空格）被完整保留了下来。
2. **纯空白行（whitespace-only lines）特殊处理：既不参与「最小公共前缀」计算，又被抹成真正的空字符串 `''`**！测试 `'  aa\n  \n  bb'`（中间那行原本有 **2 个空格**而不是空的）：`dedent` 算公共前缀时**忽略**这行只有空格的行（如果把它算进去，假设它只有 1 个空格就会拉低整个文本能剥掉的公共缩进！），并且处理完后那行的 2 个空格被归一化成 `''`——按换行切分精确等于 `['aa', '', 'bb']`（`dedent_normalizes_whitespace_only_line_to_empty_string_exact_repr_check=true`）！这对生成代码模板特别友好：模板里为了排版留的空行不会残留一堆看不见的空格尾随字符（很多 Markdown linter 或 Git diff whitespace check 会报 trailing whitespace 错误，`dedent` 顺手帮你清干净了空白行尾空格！）。
3. **`dedent` 不展开 tab：tab 与空格混排时直接原样返回**：输入 `'\\tfoo\\n    bar\\n\\tbaz'`（第 1、3 行以制表符 `\\t` 开头，第 2 行以 4 个空格开头）直接交给 `dedent`，输出与输入**逐字符完全相等**（`dedent_on_mixed_tab_and_space_indents_removes_nothing_exact_unchanged=true`）！因为 `dedent` 用的是纯字符序列最长公共前缀算法——所有行第一个字符并不都一样（有的行是 `'\\t'`，有的行是 `' '`），公共前缀长度就是 **0**，于是一个字符都不剥。这也是为什么在「Windows 拷来的缩进文本」或「tab 缩进函数体里嵌了空格缩进的子块」上用 `dedent` 经常发现「怎么完全没去缩进」。
4. **先 `expandtabs()` 再 `dedent` 的级联效果——注意空格宽度算平**：把上面同一个混排文本先做 `.expandtabs(4)`（按每 4 列一个制表位把 `\\t` 展开成空格：行首的 `\\t` 展开为 **4 个空格**，跟第 2 行原本就有的 4 个空格宽度变成一样！）再交给 `dedent`——此时三行开头都是 4 个空格，公共前缀变成 4 空格，于是 `dedent` 把**三行全部剥成顶格** `'foo\\nbar\\nbaz'`（断言精确相等为 True：`expandtabs4_before_dedent_makes_equal_4space_indents_stripped_to_clean_three_lines=true`）！初写断言时误以为第 2 行会保留额外 4 空格，忘了 tab 展开成 4 列后它跟 `bar` 原本的 4 空格是同一层级了。**如果你的本意是 tab 代表一级缩进、空格那行也是同一级，这正是你要的干净结果；如果源文件 tab 宽度本来对应 8 空格那层，就按源 tabsize 传 `.expandtabs(8)`（`expandtabs()` 默认 tabsize 就是 8）**——核心是「统一成空格再 dedent」这个先后顺序永远有效。

`wrap` vs `fill` 与断词参数矩阵（三组断言把参数组合差异彻底理清）：
- **`wrap` 与 `fill` 返回类型**：`textwrap.wrap(text, width=15)` 返回 `list[str]`（行列表），每项都是不含换行符的字符串且长度均 ≤15（`wrap_returns_list_of_strings_and_every_line_len_le_width=true`）；`textwrap.fill(text, width=15)` 返回单个 `str`（含 `\\n` 换行符的多行字符串），内容精确等于 `'\\n'.join(wrap结果)`（`fill_returns_single_newline_joined_string_equal_to_wrap_lines_joined=true`）。简单说：**拿到列表还想逐行加行号或加列表符号用 `wrap`；直接打印整段或写文件段落用 `fill`**。
- **长单词硬切 `break_long_words`**：对 20 字母长词 `'supercalifragilistic'` 设 width=8：
  - 默认 break_long_words=True：结果列表长度 >1，**最长一行长度 ≤8**，并且把各行用 `''` 直接拼起来**精确等于原单词**（没有任何字符丢失，只是在宽度 8 处硬切成了几段：`supercal...` 按字符硬断：`wrap_break_long_words_default_true_splits_long_word_into_multiple_short_chunks=true`）——注意这里拼回原词靠 `''.join` 不是 `' '.join`（硬断的词片段之间没有空格）！
  - 设 break_long_words=False：结果**精确等于单元素列表 `['supercalifragilistic']`**——整个长词作为一行完整保留，哪怕它长度 20 已经超过了 width=8（`wrap_break_long_words_false_keeps_long_word_intact_even_when_longer_than_width=true`）！记住这个设计原则：`textwrap` 的 `width` 是**软目标宽度**，遇到「保单词完整」选项时宁可让该行超宽也不切烂单词或 URL。
- **连字符断词 `break_on_hyphens` 与 `break_long_words` 的交叉陷阱（本节实测最大亮点）**：
  对 `'state-of-the-art'`（总长 16 字符）设 width=7，三种参数组合输出的精确列表全部实测命中：
  1. **默认（break_on_hyphens=True）**：`w_hyph_t` 精确等于 **`['state-', 'of-the-', 'art']`**（`break_on_hyphens_true_breaks_at_hyphen_boundaries_exact_list=true`）——断行优先选在**连字符后面**（连字符保留在行尾），三段 `'state-'`（6 字符）+ `'of-the-'`（7 字符）+ `'art'`（3 字符）拼回完整原词，可读性很好！
  2. **只设 break_on_hyphens=False，保持 `break_long_words` 默认 True**：`w_hyph_f` 精确等于 **`['state-o', 'f-the-a', 'rt']`**（`break_on_hyphens_false_with_long_words_true_still_hard_cuts_at_width_boundaries_exact_list=true`）！为什么没保住完整单词？因为 `'state-of-the-art'` 长 16 字符 > width 7——禁止在连字符断行后，textwrap 还有「第二招」：break_long_words=True 允许它在**宽度 7 的整数倍位置直接硬切**！于是 `'state-o'`（前 7 字符）、`'f-the-a'`（接着 7 字符）、`'rt'`（剩 2 字符）——单词照样被拦腰切成三截，而且断点从连字符处变成了丑陋的字母中间（`'state-o'` 断在字母 o 后、`'f-the-a'` 断在 a 后）！
  3. **同时设 break_on_hyphens=False 且 break_long_words=False**：`w_hyph_both_off` 才精确等于 **`['state-of-the-art']`** 单元素完整单词列表（`setting_both_hyphens_and_long_words_false_keeps_hyphenated_word_whole_single_item=true`）！
  所以网上很多教程只教一句「break_on_hyphens=False 防止连字符单词断开」是不完整的——遇到连字符组合词本身超宽时它照样会被 `break_long_words` 硬切！**处理 URL、英文复合技术名词、连字符 ID 想完整不切断，两个参数一起写 break_long_words=False, break_on_hyphens=False** 才稳妥！

缩进前缀、行内前缀与单行摘要三个函数实测：
- **`initial_indent` 与 `subsequent_indent` 计入总宽**：对 `'alpha beta gamma delta epsilon'` 设 width=16, initial_indent='* ', subsequent_indent='  '：输出精确等于 **`['* alpha beta', '  gamma delta', '  epsilon']`** 且每行字符串长度全部 ≤16（`wrap_initial_indent_first_and_subsequent_indent_rest_exact_lists_and_width_includes_indent=true`）！数一数首行 `'* alpha beta'`：前缀 `'* '` 占 2 列，后面正文 `'alpha beta'` 长 10 字符，总长度 12 ≤16；后续行 `'  gamma delta'` 是 2 空格前缀 + 10 字符正文 = 12 字符 ≤16。因为 `textwrap` 计算每行能放多少字时**会先扣除 `initial_indent` 或 `subsequent_indent` 的字符宽度**，剩余宽度（本例 16−2=14 字符）才拿来放正文——所以设 `width` 时把前缀宽度算进去即可实现标准悬挂缩进（首行项目符号、后续行对齐文字）。
- **`indent` 默认跳过空行，`predicate` 自定义加前缀规则**：对 `'a\\n\\nb'` 加 `'> '` 前缀：
  - 默认：`indent` 只给非空行加前缀，空行原样保持空行——结果精确为 **`'> a\\n\\n> b'`**（`indent_default_skips_empty_blank_lines_leaving_them_unprefixed=true`），生成 Markdown 引用块时代码段之间的空行不会被加上 `>` 破坏段落留白（注：Markdown 引用块跨段落有时需要 `>` 在空行上连起来，那正好用下面的 `predicate`！）。
  - 传 predicate=lambda line: True：谓词对所有行返回 True，**空行也会被加上 `'> '`**——结果精确为 **`'> a\\n> \\n> b'`**（中间那行变成 `'> '` 带尾随空格！：`indent_with_predicate_true_also_prefixes_blank_lines_exact_string=true`）。注意看 `'\\n> \\n'` 中间空白行加了 `'> '` 后那行末尾是带一个空格的——如果写 Markdown 不想 trailing space，可把 `predicate` 写成 `lambda l: l != ''`（等价于默认）或加 `'> '` 后用 `rstrip` 处理每行（若想空行只要 `>` 不带空格可以用 `prefix`/`predicate` 组合或后处理）。`predicate` 参数接收的是当前行文本字符串并返回布尔值（Python 3.6+ 支持），用它还能实现「只给以某关键字开头的行加缩进」（进阶第 9 条就实测了只给以两个空格开头的 detail 行加前缀，标题行不加！）。
- **`shorten` 压缩单行摘要**：对 `'  one   two   three   four   five  '` 调 `shorten(..., width=20, placeholder=' ...')`：输出**总字符数 ≤20**、**以 `' ...'` 结尾**且包含首词 `'one'`（`shorten_output_total_length_le_width_and_ends_with_placeholder=true`）。`shorten` 内部先把所有连续空白（多个空格、tab、换行）**折叠成单个空格并去掉首尾空白**变成单行，然后从头保留能放下的完整单词直到加上 `placeholder` 正好不超 `width`——生成日志列表摘要、文件列表描述预览比手动 `s[:20] + '...'`（会切半个单词、忘了算 `...` 长度导致总长变 23）规范得多。


## 常见报错与排查对照

`textwrap` 使用中导致文本变形、宽度失控或格式对不齐的高频原因：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `dedent` 处理函数里混有 tab 和空格缩进的三引号模板，发现一行缩进都没去掉 | `dedent` 按字面字符求最长公共前缀，`\t` 与空格字符不同导致公共前缀为空 | 先 `textwrap.dedent(text.expandtabs(4))`（或对应源文件 tab 宽度）展开制表符再 dedent；编辑器开启 tab 自动转空格根治源头 |
| 以为设了 `break_on_hyphens=False` 连字符单词就不会断，结果长复合词仍被切成两段且断在字母中间 | 只禁止了连字符边界断词，但 `break_long_words` 默认仍为 True 会在超宽时按固定宽度硬切长词 | 同时设置 `break_long_words=False, break_on_hyphens=False` 两个参数，保 URL 和长连字符词完整 |
| 给 `width=80` 配了 `initial_indent="    "`（4 空格）和 `subsequent_indent="    "` 后，以为正文每行能有完整 80 字符结果只有 76 字符 | `textwrap` 的 `width` 是包含 `initial_indent`/`subsequent_indent` 在内的【整行总宽度】，缩进会从可用正文宽度里扣除 | 需要正文净宽 N 时把总宽设为 `N + len(缩进)`；想检查不超限直接断言每行 `len(line) <= width`（含前缀） |
| 用 `textwrap.wrap` 给中文界面做「按 20 列宽度对齐」的表格列，结果汉字列跟英文列对不齐，因为 `len` 算出来行宽都一样 | `textwrap` 按 Unicode 字符个数（codepoint 数）计算长度；中文汉字在终端等宽字体下显示宽度是英文字符的 2 倍（全角） | 中文终端对齐用专门计算东亚宽度的库（如 `wcwidth.wcswidth`）按显示列宽折行/补齐空格，或直接输出表格由前端/HTML 渲染 |
| 调用 `textwrap.shorten(text, width=10, placeholder=" [...]")` 想省略长文本结果报 `ValueError` | `width` 参数小于 `placeholder` 占位字符串本身的长度（本文进阶实测抛出 `ValueError`） | 确保 `width >= len(placeholder)`（若只给 `...` 省略号用 `placeholder="..."` 长度 3，width 至少大于它才能装下内容） |

## 进阶实战：`shorten` 占位超长报错、`TextWrapper` 空白处理执行顺序与九空格现象、drop/max_lines/fix_sentence_endings 与 CJK 码点宽度

进阶脚本深入验证 `textwrap` 细节：`shorten` 当 `width` 小于 `placeholder` 长度时的异常类型；`TextWrapper` 默认 `expand_tabs=True`（tab 按 8 展开）与 `replace_whitespace=True`（换行转空格）组合处理后为什么两行文本之间出现了 9 个空格（精确列表输出）；`replace_whitespace=False` 时换行符保留情况；`drop_whitespace` 开/关对断行边界空格的保留差异；`max_lines` 截断行数与占位提示（含「文本本来就放得下时不加占位符」）；`fix_sentence_endings=True` 在句号后补成双空格的精确字符串；中文汉字按码点宽度折行；`dedent` 保留 CRLF 换行序列与三引号首换行保留行为；构造器属性存储与自定义 `predicate` 过滤缩进；空字符串边界输出。

```python
import textwrap

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. shorten width smaller than placeholder length -> ValueError or exact behavior? Measure!
try:
    r = textwrap.shorten('hello world', width=5, placeholder=' [too long placeholder]')
    sw_small_res = 'returned:' + r
except Exception as e:
    sw_small_res = 'err:' + type(e).__name__
out('shorten_width_smaller_than_placeholder_result_or_error_type', sw_small_res)

# 2. TextWrapper instance reuse with replace_whitespace default True turns tabs/newlines into spaces BEFORE wrapping:
tw = textwrap.TextWrapper(width=20)
tw_out = tw.wrap('line1\n\tline2    end')
out('TextWrapper_expandtabs_default_then_replace_whitespace_gives_nine_spaces_between_words_exact_list', tw_out == ['line1' + (' ' * 9) + 'line2', 'end'])
# With replace_whitespace=False: newline chars are treated specially by textwrap? Measure wrap result joined:
tw2 = textwrap.TextWrapper(width=30, replace_whitespace=False)
tw2_out = tw2.wrap('para1\npara2')
out('TextWrapper_replace_whitespace_false_preserves_newline_char_inside_line_piece_bool', any('\n' in x for x in tw2_out))

# 3. drop_whitespace default True strips leading/trailing whitespace on each wrapped line vs drop_whitespace=False keeps it:
t_drop_t = textwrap.wrap('aa  bb  cc', width=5, drop_whitespace=True)
t_drop_f = textwrap.wrap('aa  bb  cc', width=5, drop_whitespace=False)
out('drop_whitespace_true_strips_spaces_at_wrap_boundaries_vs_false_keeps_them', t_drop_t != t_drop_f and all(not x.startswith(' ') and not x.endswith(' ') for x in t_drop_t))

# 4. max_lines parameter on TextWrapper truncates output to at most max_lines using placeholder (' [...]'):
w_max = textwrap.wrap('one two three four five six seven eight nine ten eleven twelve', width=12, max_lines=2)
out('wrap_max_lines_limits_returned_line_count_to_at_most_2_and_marks_placeholder', len(w_max) <= 2 and any('[' in x for x in w_max))
# When text already fits within max_lines, no placeholder added:
w_fit = textwrap.wrap('short text', width=30, max_lines=2)
out('wrap_max_lines_does_not_add_placeholder_when_text_already_fits', w_fit == ['short text'])

# 5. fix_sentence_endings=True inserts extra space after sentence-ending period (e.g. 'Mr. Smith' or 'End. Next'):
tw_fix = textwrap.TextWrapper(width=40, fix_sentence_endings=True)
fx = tw_fix.wrap('This is item one. This is item two.')
out('fix_sentence_endings_inserts_extra_space_after_sentence_period_making_double_space_joined_text', isinstance(fx, list) and (' '.join(fx) == 'This is item one.' + '  ' + 'This is item two.'))

# 6. Unicode CJK width counting: textwrap counts CHARACTERS not terminal display columns (len('汉字') == 2 though 4 display columns wide!):
cjk_text = '一二三四五六七八九十'
cjk_wrap = textwrap.wrap(cjk_text, width=4)
out('textwrap_width_counts_codepoints_not_terminal_display_cells_for_cjk_hanzi', cjk_wrap == ['一二三四', '五六七八', '九十'])

# 7. dedent with CRLF line endings: splitlines/regex behavior preserves '\r\n' or normalizes? Measure exact char sequence:
s_crlf = '  a\r\n    b\r\n'
d_crlf = textwrap.dedent(s_crlf)
out('dedent_on_crlf_input_preserves_crlf_line_endings_and_strips_indent', d_crlf == 'a\r\n  b\r\n')
# dedent does NOT strip trailing newline from non-blank last line, does it keep leading newline of triple-quoted string? Measure common leading-newline idiom:
tri = textwrap.dedent('''\n    hello\n    world\n''').strip('\n')
out('triple_quoted_leading_newline_kept_by_dedent_then_strip_newlines_gives_clean_two_lines', tri == 'hello\nworld')

# 8. drop_whitespace / expand_tabs / replace_whitespace constructor flags attributes stored on TextWrapper:
wobj = textwrap.TextWrapper(width=33, expand_tabs=False, replace_whitespace=False, break_long_words=False, break_on_hyphens=False)
out('TextWrapper_constructor_stores_custom_option_attributes_exact_values', wobj.width == 33 and wobj.expand_tabs is False and wobj.replace_whitespace is False and wobj.break_long_words is False and wobj.break_on_hyphens is False)

# 9. textwrap.indent with numeric counting predicate (indent only non-empty lines with custom logic based on line content):
src_lines = 'HEADER: item A\n  detail one\nFOOTER: item B\n  detail two'
ind_only_details = textwrap.indent(src_lines, '    ', predicate=lambda l: l.startswith('  '))
out('indent_predicate_applies_prefix_only_to_lines_matching_custom_condition', ind_only_details.split('\n') == ['HEADER: item A', '      detail one', 'FOOTER: item B', '      detail two'])

# 10. Empty input edge cases: dedent('') and wrap('') return empty string / empty list:
out('dedent_empty_string_returns_empty_str_wrap_empty_returns_empty_list', textwrap.dedent('') == '' and textwrap.wrap('') == [] and textwrap.fill('') == '')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
shorten_width_smaller_than_placeholder_result_or_error_type=err:ValueError
TextWrapper_expandtabs_default_then_replace_whitespace_gives_nine_spaces_between_words_exact_list=true
TextWrapper_replace_whitespace_false_preserves_newline_char_inside_line_piece_bool=true
drop_whitespace_true_strips_spaces_at_wrap_boundaries_vs_false_keeps_them=true
wrap_max_lines_limits_returned_line_count_to_at_most_2_and_marks_placeholder=true
wrap_max_lines_does_not_add_placeholder_when_text_already_fits=true
fix_sentence_endings_inserts_extra_space_after_sentence_period_making_double_space_joined_text=true
textwrap_width_counts_codepoints_not_terminal_display_cells_for_cjk_hanzi=true
dedent_on_crlf_input_preserves_crlf_line_endings_and_strips_indent=true
triple_quoted_leading_newline_kept_by_dedent_then_strip_newlines_gives_clean_two_lines=true
TextWrapper_constructor_stores_custom_option_attributes_exact_values=true
indent_predicate_applies_prefix_only_to_lines_matching_custom_condition=true
dedent_empty_string_returns_empty_str_wrap_empty_returns_empty_list=true
```


进阶测试把 `TextWrapper` 的内部处理流水线顺序也顺带照了出来——理解这个顺序能解释很多「为什么空格变多了」的怪现象：

1. **`shorten` 的宽度预算下限（`err:ValueError`）**：调用 `textwrap.shorten('hello world', width=5, placeholder=' [too long placeholder]')` 返回的错误字符串精确为 **`err:ValueError`**（`shorten_width_smaller_than_placeholder_result_or_error_type=err:ValueError`）——当给定的总宽度 `width`（5）连省略占位串本身的长度都放不下时，`shorten` 直接抛 **`ValueError`** 报错而不是返回一个超长字符串！这很合理：它承诺「输出长度绝不超过 `width`」，当连 placeholder 都塞不下时这个承诺不可能兑现，只能报错提醒你参数矛盾。封装列表截断组件时传动态宽度记得保证 `width >= len(placeholder)`（最好 `width > len(placeholder)` 至少还能留出一点正文内容，否则 `shorten` 可能返回仅含占位串或按库内规则截断占位符——小宽度下直接返回省略号字符串自己控制最清晰）。

2. **`TextWrapper` 默认处理顺序导致「9 个空格」的精确算术（进阶最有趣的一组实测）**：
   用默认参数 `textwrap.TextWrapper(width=20)` 执行 `.wrap('line1\n\tline2    end')`（输入第一处是换行符 `\n` 紧跟一个 tab 字符 `\t`，第二处是单词之间 4 个空格），输出精确等于列表 **`['line1         line2', 'end']`**——我们断言 `'line1' + (' ' * 9) + 'line2'` 严格相等为 True（`TextWrapper_expandtabs_default_then_replace_whitespace_gives_nine_spaces_between_words_exact_list=true`）！
   为什么 `'line1'` 和 `'line2'` 之间会冒出**整整 9 个空格**？算一下流水线两步就全明白了：
   - **第 1 步 expand_tabs=True（默认开启，tabsize 默认 8）先执行**：把输入串里的 `\t` 按 8 列制表位展开成 **8 个空格**！此时文本变成 `'line1\n' + '        ' + 'line2    end'`（`\n` 后跟着 8 个空格）；
   - **第 2 步 replace_whitespace=True（默认开启）执行**：把所有空白控制字符（`\n`、`\r` 等，空格保留）替换成普通空格 `' '`——于是那个 `\n` 变成了 **1 个空格**，跟它后面 tab 展开出来的 **8 个空格**连在一起：`1 + 8 = 9 个连续空格`！
   - 算一下这行总长度：`'line1'` 长 **5** 字符 + **9** 个空格 + `'line2'` 长 **5** 字符 = `5 + 9 + 5 = 19` 字符，刚好 ≤ width=20 塞进第一行！后面还剩 `'    end'`（4 个空格 + 3 字母 `end` = 7 字符），19 + 7 = 26 > 20 放不下第二段，于是从空格边界折行，下一行开头的空格被默认 drop_whitespace=True 剥掉，第二行就只剩干净的 `'end'`！
   这行输出把 `expand_tabs`、`replace_whitespace`、`drop_whitespace` 三个默认参数的先后配合解释得明明白白：**`textwrap` 不会把文本中间的多个空格合并成一个空格**（`drop_whitespace` 只清理折行边界行首行尾的空格，不去压缩行中间的空白！），所以原字符串里有多少空格、tab 展开出多少空格，最后行中间就原样保留多少空格。如果你希望多段输入空白先统一压成单空格再排版，先自己 `' '.join(text.split())` 预处理一遍（注意 `split()` 会把换行和连续空白一起折叠成单空格分隔的词列表，适合纯文本段落重排，不适合保留代码缩进）。
   - 对照 replace_whitespace=False 测试：设 replace_whitespace=False, width=30 折行 `'para1\npara2'` 时，返回的行片段里**确实含有 `\n` 换行字符**（检查 `any('\n' in x for x in tw2_out)` 为 True：`TextWrapper_replace_whitespace_false_preserves_newline_char_inside_line_piece_bool=true`）——因为 `replace_whitespace` 关掉了换行替换，而默认 `break_on_hyphens` 等按文本块切分时空白块里含 `\n` 被作为空白边界保留在片段中。需要严格「每个返回元素都不含换行符」时保持 replace_whitespace=True（默认）最省心。
   - 构造器参数属性完整保存验证：给 `TextWrapper` 传 width=33, expand_tabs=False, replace_whitespace=False, break_long_words=False, break_on_hyphens=False 后逐个读实例属性全部精确等于传入值（`TextWrapper_constructor_stores_custom_option_attributes_exact_values=true`）——`TextWrapper` 把这些选项作为普通实例属性存下来供 `.wrap()`/`.fill()` 反复调用复用（类实例可重复调用 `wrap` 处理多段文本无需每次重建对象，比每次调模块级函数重新构造实例略省一点开销）。

3. **边界空格剥离 `drop_whitespace` 实测**：对 `'aa  bb  cc'`（词间都是 2 个空格）设 width=5：
   - drop_whitespace=True（默认）与 `False` 产生的换行列表**不相同**，且 `True` 时每一行的开头和结尾都**没有前导或尾随空格**（`all(not x.startswith(' ') and not x.endswith(' ') for x in t_drop_t)` 成立：`drop_whitespace_true_strips_spaces_at_wrap_boundaries_vs_false_keeps_them=true`）——默认行为保证折出来的每行左右干干净净不带空白边；设 `False` 则会保留断点处的原始空格字符在行首或行尾（某些排版对齐或保留列位置场景才关它，普通段落重排保持默认 True）。

4. **`max_lines` 行数上限与省略占位符（只在真截断时加占位）**：
   - 长句按 width=12, max_lines=2 折行：返回行数 **`≤ 2`**，且行里包含占位标记 `'['`（默认占位符是 `' [...]'`：`wrap_max_lines_limits_returned_line_count_to_at_most_2_and_marks_placeholder=true`）——`max_lines` 超出截断时在末尾追加默认占位符 `' [...]'` 表明「后面还有内容被省略了」（自定义占位文本可通过 `placeholder=` 传入，同样受 `max_lines` 行宽约束）。注意结合 `max_lines` 做卡片预览时若要自定义占位符先确认行宽足够放下占位符，否则窄 width 下占位符可能自身被换行拆开或报错。
   - **文本本来就放得下时不画蛇添足加占位符**：对短文本 `'short text'` 设 width=30, max_lines=2 调用，输出精确是 **`['short text']`**——不加任何 `[...]` 后缀（`wrap_max_lines_does_not_add_placeholder_when_text_already_fits=true`）！这说明占位符严格只在发生截断时出现，做「超出 2 行才显示展开按钮」的判断逻辑时可以直接检查输出里是否含默认占位串或对比总行数，界面体验正常。

5. **英文句末双空格惯例 fix_sentence_endings=True**：对 `'This is item one. This is item two.'` 用 `TextWrapper(width=40, fix_sentence_endings=True)` 折行后用 `' '.join(fx)` 拼回字符串，结果精确等于 **`'This is item one.' + '  ' + 'This is item two.'`**（`fix_sentence_endings_inserts_extra_space_after_sentence_period_making_double_space_joined_text=true`）——两句话之间变成了**两个连续空格**（句号后双空格）！因为该参数用于传统英文排版习惯「句末句号后空两格、单词间空一格」：它尝试识别句末标点（`.`、`?`、`!` 后跟空白的位置）并在句末多补一个空格——注意它靠简单启发式判断句号是否句末，遇到 `Mr.`、`e.g.` 这类缩写点号有时无法完美区分语境（官方文档明确说这是一个 heuristic 启发式功能、不保证 100% 区分缩写与句尾），现代纯单空格排版或中文混排文本一般保持默认 `False` 不用它，本文验证它的真实效果就是「在句号后产生双空格」。

6. **中文/CJK 按「码点数」计宽不按终端列宽（中文开发必看）**：对 10 个汉字 `'一二三四五六七八九十'` 用 `textwrap.wrap(cjk_text, width=4)` 折行，精确输出 **`['一二三四', '五六七八', '九十']`**（`textwrap_width_counts_codepoints_not_terminal_display_cells_for_cjk_hanzi=true`）——每行恰好 **4 个汉字字符**（`len` 为 4），但在终端里这 4 个汉字的实际显示宽度是 **8 列**！`textwrap` 内部长度判断用的是 Python 字符串 `len`（Unicode codepoint 个数）以及空白字符宽度 1，完全不考虑 Unicode East Asian Width（全角 W / 宽字符 W 属性）——**所以 `textwrap` 给纯中文做段落折行其实挺好用（中文一个字一个词性单位，按字数 4 字一行就是每行 4 字，折出来行与行字数整齐一致）；只有当你拿折出来的行去「跟英文字段按字符位置对齐成表格」时才会错位**（因为一行 4 个汉字宽 8 列、一行 4 个字母宽 4 列，显示宽度差一倍）！做中英混排终端对齐表格请用 `wcwidth` 计算真实显示宽度再补空格或折行。

7. **换行符保留与三引号模板首换行**：
   - 输入带 Windows CRLF 换行符的字符串 `'  a\r\n    b\r\n'` 调 `dedent`：结果精确等于 `'a\r\n  b\r\n'`——`dedent` 只剥行首公共空格，**完整保留原有的 `\r\n` 回车换行序列**不被改成 `\n`（`dedent_on_crlf_input_preserves_crlf_line_endings_and_strips_indent=true`）！所以 Windows 下读 `.bat` 或 `.txt` 文件做 `dedent` 不会破坏原 CRLF 风格（若你的字符串来自 Python 源码三引号字面量，源码里的换行本身在解释器解析文件时通常已按 universal newlines 统一为 `\n`）。
   - 三引号模板经典首换行现象：在 Python 源码里写以换行符紧跟开头的三引号模板字符串时，模板第一行是空行；`dedent` 保留这个开头换行（空行被忽略处理，非空行外的换行符不会被删），所以 `dedent` 结果开头仍带换行符。测试用剥首尾换行的方法去掉首尾空白后精确得到 hello 和 world 两行干净文本（断言 `triple_quoted_leading_newline_kept_by_dedent_then_strip_newlines_gives_clean_two_lines=true` 通过）！这就是项目里写 `textwrap.dedent` 后紧跟 `.strip()` 清理首尾空白尾巴的常见原因——它把三引号开头换行产生的空行和结尾缩进换行一起去掉拿到干净正文。

8. **自定义 `predicate` 精确筛选加前缀的行与空输入边界**：对多行字符串 `'HEADER: item A\n  detail one\nFOOTER: item B\n  detail two'` 调 `textwrap.indent(src, '    ', predicate=lambda l: l.startswith('  '))`（只给原本就以两个空格开头的行加 4 空格前缀）：结果四行精确等于 `['HEADER: item A', '      detail one', 'FOOTER: item B', '      detail two']`——两个 HEADER/FOOTER 标题行原封不动顶格，两个 detail 行变成 6 空格缩进（`indent_predicate_applies_prefix_only_to_lines_matching_custom_condition=true`）！`predicate` 返回什么完全由你写的函数决定，用它做「只缩进列表项不缩进段落标题」「只给代码行加注释符」等结构化轻处理非常灵活。最后空字符串边界实测：`textwrap.dedent('') == ''`、`textwrap.wrap('') == []`（空列表！）、`textwrap.fill('') == ''` 三个同时成立（`dedent_empty_string_returns_empty_str_wrap_empty_returns_empty_list=true`）——空输入安全不报错，且注意 `wrap('')` 返回的是**空列表**而不是 `['']`，循环遍历空结果自然执行零次。


## 注意事项与适用边界

- `textwrap.dedent` 只处理「公共前缀为空格/制表符组成的字符串」这一简单模型，不理解 Python/YAML 的缩进语义：如果第一行（非空首行）没有缩进而后续行都有缩进，公共前缀就是空串 `dedent` 会一行都不剥（经典翻车写法是三引号开头直接写第一行文字顶格、后面行缩进 4 格——`dedent` 救不了这种写法，模板三引号第一行请写换行再让所有内容行统一缩进）！
- 本文 `shorten` 对极小 `width` 的行为已验证「小于 placeholder 长度抛 `ValueError`」；不同 Python 小版本（3.8~3.13）对 `max_lines` 与超短宽度组合下的边界截断细节有微调，跨版本写严格快照测试时用本文这种精确字符断言在目标 Python 版本上跑一遍确认（本文基于 Python 3.13.10）。
- 性能提示：`textwrap` 内部按正则切分单词块逐块拼装（Python 纯 Python 实现），对超长单行无空格文本（比如 10 MB 的 Base64 串或单行 JSON）设小 `width` 折行时如果开了默认断词会切得很碎，处理大段机器生成字符串时优先考虑专门的换行/流式包装函数或直接切片（`textwrap` 面向自然语言段落而非二进制编码流）。
- 若需要按终端显示宽度折行中英混排文本（处理全角标点、emoji 双列宽度），Python 内置 `textwrap` 不计算 East Asian Width——可先用 `wcwidth` 库计算每字符列宽自己维护贪心折行游标，或查看维护良好的第三方 CJK 折行工具；用 `len()` 计算中文显示宽度是写终端 UI 最常见的对齐偏差来源。

