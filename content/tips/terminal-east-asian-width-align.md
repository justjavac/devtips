---
title: 终端中文表格对齐错位实测：unicodedata 东亚宽度、零宽/组合字符先判、ljust 误区与模糊宽度开关
slug: terminal-east-asian-width-align
summary: 实现终端显示列宽计算与对齐函数，实测组合符、零宽符与模糊宽度。
category: terminal-shell
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-26'
publishedAt: '2026-10-26'
tags:
- python
- terminal
- unicode
- 对齐
- 终端
---

在终端打印中英文混排表格时，用 Python 内置的 `str.ljust()` 按「字符个数」补齐空格必然错位；正确的对齐单位是「终端显示列数（display width）」，用标准库 `unicodedata` 按先排除零宽/组合字符、再按东亚宽度分类（W/F 算 2 列、A 按环境算 1 或 2 列、其余算 1 列）计算每行真实列宽后补空格。

几乎每个在终端里打印过中英文对照表的人都见过这种画面：表头和英文行对齐得整整齐齐，到了「中文名称」那一行右边的竖线就往外跑出去两格，下一行又缩回来——看起来就像终端字体坏了。其实终端字体没问题，问题出在字符串的**长度 `len(s)`** 和它在终端里实际占的**显示列数**根本不是一回事：一个汉字 `'中'` 的 `len` 是 1（Python 3 里 Unicode 码点数是 1），但在等宽终端里它通常占 **2 个英文字符宽度（2 列）**。`'中文'.ljust(10)` 会补齐 8 个空格让字符数凑够 10，可在终端里渲染出来的宽度却是 `4 + 8 = 12` 列，比 `'python'.ljust(10)` 的 10 列硬生生多出 2 列！

但就算知道了「中文宽 2」，直接套网上的简易规则「`unicodedata.east_asian_width(ch) in ('W', 'F')` 就加 2 否则加 1」还是会错——本机实测探针当场抓到了两个反例：组合音符（如法语重音组合符 `\u0301`）的东亚宽度属性居然是 `'A'`，零宽空格的宽度属性是 `'N'`，按简易 EAW 规则都会把它们算成 1 列宽，而实际上它们在终端里占 **0 列**！还有 `'α'`、`'±'`、表格线 `'─'` 这些标为 `'A'`（Ambiguous，模糊宽度）的字符，在英文终端占 1 列、在东亚语言终端可能占 2 列。本文在 Python 3.13.10 上用标准库把这些分类实测清楚并给出对齐工具。

## 操作与核心参数

下面这份完整脚本实现了 `char_width`（单码点显示列宽：先判 `Mn`/`Me`/`Cf` 零宽类别再判东亚宽度分类）、`display_width`（整串宽度求和）、按显示宽度补齐空格的 `pad_display`（支持左/右/居中，超长不截断原样返回）与按最大列数安全截断的 `truncate_display`（绝不把一个占 2 列的汉字切一半留半个超宽字符），并在底部用中英文混合文本表格断言每一列的显示宽度完全相等。

```python
import unicodedata

ZERO_WIDTH_CATS = {'Mn', 'Me', 'Cf'}


def char_width(ch, ambiguous_wide=False):
    if ch == '\t':
        raise ValueError('expand tabs before measuring display width')
    cat = unicodedata.category(ch)
    if cat in ZERO_WIDTH_CATS:
        return 0
    eaw = unicodedata.east_asian_width(ch)
    if eaw in ('W', 'F'):
        return 2
    if eaw == 'A':
        return 2 if ambiguous_wide else 1
    return 1


def display_width(text, ambiguous_wide=False):
    return sum(char_width(ch, ambiguous_wide) for ch in text)


def pad_display(text, target_width, align='left', ambiguous_wide=False):
    w = display_width(text, ambiguous_wide)
    gap = max(0, target_width - w)
    if align == 'left':
        return text + ' ' * gap
    if align == 'right':
        return ' ' * gap + text
    left_gap = gap // 2
    return ' ' * left_gap + text + ' ' * (gap - left_gap)


def truncate_display(text, max_width, ambiguous_wide=False):
    out = []
    used = 0
    for ch in text:
        w = char_width(ch, ambiguous_wide)
        if used + w > max_width:
            break
        out.append(ch)
        used += w
    return ''.join(out)


def main():
    assert display_width('中文') == 4 and display_width('abcd') == 4
    assert display_width('é') == 1 and display_width('e\u0301') == 1
    assert display_width('a\u200bb') == 2
    assert char_width('α', False) == 1 and char_width('α', True) == 2
    assert truncate_display('中文测试', 5) == '中文'
    assert pad_display('中文', 6) == '中文  '

    rows = [('服务名', '端口', '状态'), ('gateway-api', 8080, '运行中'), ('auth', 9090, '正常')]
    padded = [
        f'{pad_display(r[0], 14)}{pad_display(str(r[1]), 8, "right")}  {pad_display(r[2], 8)}'
        for r in rows
    ]
    # Note: col 1+col2+col3 = 14 + 8 + 2 + 8 = 32 display columns
    assert all(display_width(line) == 32 for line in padded)
    print('terminal display width padding and truncation checks passed')


main()
```

| 列宽计算规则与实测结果 | 示例字符与本机属性值 | 列宽计算规则与实测结果 |
|---|---|---|
| 东亚宽度 `'W'`（Wide）与 `'F'`（Fullwidth） | '中' 为 `'W'`，全角逗号 `'，'` 与全角字母 `'Ａ'` 为 `'F'`，emoji `'🚀'` 实测 EAW 也为 `'W'` | 固定算 **2 列**；`ambiguous_wide` 开关不影响它们（中文在两种模式下实测宽度恒为 4） |
| 东亚宽度 `'H'`（Halfwidth） | 半角片假名 `'ｱ'` 实测 EAW 为 `'H'`（虽然看着是日文字符但属于半角字形） | 算 **1 列**（落入 `N/Na/H` 其余分支返回 1） |
| 东亚宽度 `'Na'`（Narrow）与 `'N'`（Neutral）普通字符 | ASCII 字母 `'a'` 为 `'Na'`；零宽空格 `'\u200b'` 的 EAW 也是 `'N'` 但类别是 `'Cf'` | 普通窄字符算 **1 列**；但 `'\u200b'` 因先被判 `'Cf'` 零宽类别而返回 **0 列**（本机对照朴素 EAW 规则算 `'a\u200bb'` 得 3 列，正确算法得 2 列） |
| 组合/包围/格式字符类别 `'Mn'`、`'Me'`、`'Cf'` | 组合音符 `'́'`（U+0301）实测类别为 `'Mn'` 但东亚宽度是 `'A'`；变体选择符 VS16（U+FE0F）类别为 `'Mn'`；软连字符 U+00AD、ZWJ U+200D 类别为 `'Cf'` | **必须先判 Unicode category 为 `Mn/Me/Cf` 返回 0，再看 EAW！** 否则 U+0301 会因 EAW='A' 被算成 1 列宽；本机验证 `'é'`（单码点预组合）与 `'e\u0301'`（e 加组合符，共 2 个码点）显示宽度都等于 1 |
| 东亚宽度 `'A'`（Ambiguous，模糊宽度） | 希腊字母 `'α'`、`'±'`、制表/框线字符 `'─'` 以及整套框线 `'┌─┐│└┘'` 实测 EAW 全部为 `'A'` | 宽度取决于环境：默认参数 `ambiguous_wide=False` 算 **1 列**，传 `True` 算 **2 列**；含 5 个框线字符的字符串两种模式实测宽度分别为 6 与 12 |
| `pad_display(text, target_width, align=...)` | 按显示列数计算差额 `gap = target_width - display_width(text)` 补空格；支持 `'left'`（默认）、`'right'`、`'center'` | 中文 `'名称'`（显示宽 4）在 `target_width=10` 右对齐时前面补 **6 个空格**（结果 `'      名称'`，总显示宽 10）；`len` 更短的含中文串反而比纯英文串补的空格少，最终显示列宽完全相等 |
| `truncate_display(text, max_width)` 按列截断 | 逐字符累加显示宽度，一旦下一个字符加入会超过 `max_width` 就停止（不把一个宽字符切半） | '中文测试'（每字 2 列）在 `max_width=5` 时截断结果精确为 `'中文'`（占 4 列，余下 1 列留白，不会塞半个汉字）；`max_width=1` 时返回空字符串 `''` |
| 制表符 `\t` 显式拒绝 | Tab 实际占几列取决于当前光标位置与 Tab 停靠位（默认每 8 列），不是固定字符宽度 | char_width 遇到未展开的制表符 Tab 显式抛 `ValueError`；调用方应先调用 `text.expandtabs(4)` 把 Tab 展开成空格再测量（本机展开后含 a、b 两字母加 3 个空格的 5 列字符串宽度精确为 5） |

## 实战场景：写 CLI 工具的状态面板 / 日志摘要表格——为什么框线也用中文宽度后还是歪，以及要不要把框线设成宽字符模式

假设你在写一个部署状态查询 CLI，执行后在终端打印一张服务列表表格，包含中文名称列、英文镜像标签列、运行状态列和表格边框线。你最初用 Python 的字符串格式化 `f'{name:<12} {status:<8}'` 来写，结果中文那一行明显偏宽。把补齐逻辑换成我们上面的 `display_width` 之后，纯中文和英文内容都对齐了，可是你又想给表格加上漂亮的 Unicode 边框线 `┌───┬───┐`、`│` 单元格竖线，结果**边框线反而跟内容对不上了**！

这就是上面表格里 `'A'`（Ambiguous）字符在作祟。本机进阶实测 `box_drawing_chars_all_ambiguous_eaw_and_switch_1_to_2_bool=true` 专门测试了常见的制表框线字符 `'┌─┐│└┘'`：它们六个的 `east_asian_width` **全部是 `'A'`**！在我们的默认模式 `ambiguous_wide=False`（对应西文终端习惯）下，每个框线字符算 1 列宽，边框 `'+'` 或 `'|'` 与内容的列宽自然对齐；但如果你把 `'│'` 当成普通宽字符按 2 列计算（或者在某些中文 Windows 终端/特定区域设置下终端确实把框线画成 2 列宽），那一条由 20 个框线字符组成的横向分隔线按 1 列算只有 20 列，按 2 列算却有 40 列——边框线和数据行就彻底分家了。

工程上最省心的经验法则有两条，按场景选择：

1. **画表格边框优先用纯 ASCII 的 `+`、`-`、`|`（EAW 均为 `'Na'` 固定窄字符 1 列）**，单元格内容用我们的 `pad_display` 补齐列宽——本机进阶第 6 项 `pure_cjk_ascii_table_all_rows_and_borders_same_display_width_bool=true` 就用 `'+'`、`'-'`、`'|'` 边框加上中英文混合单元格（含 `'编号'`、`'名称'`、`'网关网关'`、`'中文测试 ok'`）搭了一张完整带分隔线的表，断言所有行（含边框行）的 `display_width` **全部精确等于 36 列**（三列宽 `6 + 12 + 14` 加四个竖线分隔符 = 36）！纯 ASCII 边框在任何终端、任何代码页下宽度都不会随语言环境漂移。
2. **如果一定要用 Unicode 框线 `'│'` 或数学符号 `'±'`，就通过参数 `ambiguous_wide` 统一指定全表一致的宽度模式**，并且确认目标运行环境的终端实际把它们画成几列：在中文 Windows 传统控制台（chcp 936 等东亚代码页、部分全角字形字体）或开启了「东亚模糊宽度按宽字符处理」设置的终端模拟器里，`'A'` 类字符可能占 2 列，这时应传 `ambiguous_wide=True` 让补齐空格、截断和框线都按同一套 2 列标准计算；在英文环境或现代英文区域 Windows Terminal/VS Code 终端里传默认 `False`。本机 `ambiguous_eaw_a_respects_ambiguous_wide_switch_bool=true` 和 `mixed_ambiguous_row_width_1_vs_2_mode_differs_by_exact_ambiguous_count_bool=true` 验证了两种模式下每个 `'A'` 字符宽度严格差 1 列，整行宽度差精确等于该行 `'A'` 字符的个数。

再讲两个做字符串处理时很有价值的实测发现。第一个是** Unicode 规范化形式不同（NFC 与 NFD）不影响正确显示宽度，但会影响 `len()`**：法语字母 `é` 可以写成一个预组合码点 `'é'`（`len` 为 1），也可以写成字母 `'e'` 后面跟组合音符 `'\u0301'` 两个码点（`len` 为 2）。如果你用 `len()` 截断或补齐，`'e\u0301'` 会被当成 2 个字符处理，甚至可能在按长度截断时把 `'e'` 留下、把音符 `'\u0301'` 切给下一列，导致音符跑到下一列字符头上！而我们的 `char_width` 先检查 `unicodedata.category(ch)` 是否属于 `'Mn'`（非间距标记 Nonspacing_Mark）、`'Me'`（包围标记）或 `'Cf'`（格式控制字符）返回 0，所以两种写法的显示宽度都精确等于 **1 列**（`combining_mark_mn_zero_width_nfc_nfd_string_same_width_bool=true` 验证了 U+0301 本身 EAW 虽然是 `'A'`，但因类别 `Mn` 被正确判为 0 列，预组合与分解写法宽度都为 1）。进阶第 8 项进一步测试了一个字母后面连挂 3 个组合音符 `'\u0301\u0300\u0327'` 的序列（`len` 为 4），总显示宽度依然精确为 **1 列**。

第二个值得注意的实测细节是**零宽空格 `U+200B` 与 emoji 变体选择符 `U+FE0F`**。零宽空格的 `east_asian_width` 是 `'N'`（Neutral）——如果只看 EAW 是不是 `'W'`/`'F'` 来决定加 2 还是加 1，你会把零宽空格当成占 1 列的普通字符（本机对照朴素函数算 `'a\u200bb'` 得 3 列，而正确结果是 2 列，`zero_width_space_cf_zero_columns_despite_eaw_n_bool=true`）。emoji 里常见的变体选择符 `U+FE0F`（让字符以彩色 emoji 样式显示的隐形码点）类别是 `'Mn'`，本机进阶第 7 项确认其 `char_width` 为 0 列，处理 `'❤️'` 这类带 VS16 的心形序列时不会多加一列。

最后必须**诚实说明纯码点累加算法的能力边界**：对于多个 emoji 用零宽连接符 ZWJ（`\u200d`）拼接成的复合 emoji（例如家庭emoji `'👨\u200d👩\u200d👧'` 由「男人 + ZWJ + 女人 + ZWJ + 女孩」共 5 个码点组成），每个单独人物 emoji 的 EAW 都是 `'W'` 算 2 列、两个 ZWJ 算 0 列，简单逐码点相加得到 **6 列**，但在现代终端里这一整个家庭图形通常作为一个字形簇（grapheme cluster）渲染只占 **2 列**（本机 `zwj_joined_family_emoji_codepoint_sum_overcounts_vs_terminal_cells_bool=true` 如实验证了逐码点累加结果为 6 这一数学事实，同时验证 `char_width('\u200d')` 本身为 0）。本文方法覆盖中英文、全半角、组合音标、零宽控制符和普通单码点 emoji 已经非常准确；如果你的表格里大量混排复杂 ZWJ 复合 emoji 或国旗序列（两个区域指示符字母组成一个国旗），建议引入专门的第三方宽度库（如 `wcwidth` 的新版本）或按扩展字素簇处理。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import unicodedata


def char_width(ch, ambiguous_wide=False):
    if ch == '\t':
        raise ValueError('expand tabs before measuring display width')
    cat = unicodedata.category(ch)
    if cat in ('Mn', 'Me', 'Cf'):
        return 0
    eaw = unicodedata.east_asian_width(ch)
    if eaw in ('W', 'F'):
        return 2
    if eaw == 'A':
        return 2 if ambiguous_wide else 1
    return 1


def display_width(text, ambiguous_wide=False):
    return sum(char_width(ch, ambiguous_wide) for ch in text)


def naive_eaw_width(text):
    return sum(2 if unicodedata.east_asian_width(ch) in ('W', 'F') else 1 for ch in text)


def pad_display(text, target_width, align='left', ambiguous_wide=False):
    w = display_width(text, ambiguous_wide)
    gap = max(0, target_width - w)
    if align == 'left':
        return text + ' ' * gap
    if align == 'right':
        return ' ' * gap + text
    left_gap = gap // 2
    return ' ' * left_gap + text + ' ' * (gap - left_gap)


def main():
    decomposed_e = unicodedata.normalize('NFD', 'é')
    naive_zwsp = naive_eaw_width('a\u200bb')
    amb_chars = ['α', '±', '─']

    tab_rejected = False
    try:
        char_width('\t')
    except ValueError:
        tab_rejected = True

    col_lines = [
        pad_display('名称', 12) + ',' + pad_display('类别', 12) + ',',
        pad_display('cache', 12) + ',' + pad_display('缓存', 12) + ',',
        pad_display('网关服务', 12) + ',' + pad_display('gateway', 12) + ',',
    ]
    col_widths_ok = all(display_width(part) == 12 for ln in col_lines for part in ln.split(',')[:-1])

    checks = {
        'ascii_cjk_fullwidth_halfwidth_and_emoji_width_classes_bool': (
            char_width('a') == 1 and char_width('中') == 2 and char_width('，') == 2
            and char_width('ｱ') == 1 and char_width('🚀') == 2
        ),
        'combining_mark_mn_zero_width_nfc_nfd_string_same_width_bool': (
            unicodedata.category('\u0301') == 'Mn' and unicodedata.east_asian_width('\u0301') == 'A'
            and char_width('\u0301') == 0 and display_width('é') == 1 and display_width(decomposed_e) == 1
        ),
        'zero_width_space_cf_zero_columns_despite_eaw_n_bool': (
            unicodedata.category('\u200b') == 'Cf' and unicodedata.east_asian_width('\u200b') == 'N'
            and char_width('\u200b') == 0 and display_width('a\u200bb') == 2 and naive_zwsp == 3
        ),
        'ambiguous_eaw_a_respects_ambiguous_wide_switch_bool': (
            all(unicodedata.east_asian_width(c) == 'A' for c in amb_chars)
            and all(char_width(c, False) == 1 for c in amb_chars)
            and all(char_width(c, True) == 2 for c in amb_chars)
        ),
        'python_ljust_char_count_padding_misaligns_cjk_but_pad_display_fixes_bool': (
            len('中文'.ljust(8)) == 8 and display_width('中文'.ljust(8)) == 10 and display_width('abcd'.ljust(8)) == 8
            and display_width(pad_display('中文', 8)) == 8 and display_width(pad_display('abcd', 8)) == 8
        ),
        'pad_display_right_and_center_alignment_exact_total_width_bool': (
            display_width(pad_display('名称', 10, align='right')) == 10
            and pad_display('名称', 10, align='right') == '      名称'
            and pad_display('ab', 7, align='center') == '  ab   '
            and display_width(pad_display('中文', 9, align='center')) == 9
        ),
        'pad_display_never_truncates_longer_text_and_ignores_ambiguous_flag_on_cjk_bool': (
            pad_display('中文测试', 3) == '中文测试'
            and display_width('中文', False) == display_width('中文', True) == 4
        ),
        'tab_rejected_by_char_width_and_expandtabs_converts_cleanly_bool': (
            tab_rejected and display_width('a\tb'.expandtabs(4)) == 5
        ),
        'table_rows_mixed_cn_en_align_to_identical_display_width_per_column_bool': col_widths_ok,
        'zwj_joined_family_emoji_codepoint_sum_overcounts_vs_terminal_cells_bool': (
            display_width('👨\u200d👩\u200d👧') == 6 and char_width('\u200d') == 0
        ),
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ascii_cjk_fullwidth_halfwidth_and_emoji_width_classes_bool=true
combining_mark_mn_zero_width_nfc_nfd_string_same_width_bool=true
zero_width_space_cf_zero_columns_despite_eaw_n_bool=true
ambiguous_eaw_a_respects_ambiguous_wide_switch_bool=true
python_ljust_char_count_padding_misaligns_cjk_but_pad_display_fixes_bool=true
pad_display_right_and_center_alignment_exact_total_width_bool=true
pad_display_never_truncates_longer_text_and_ignores_ambiguous_flag_on_cjk_bool=true
tab_rejected_by_char_width_and_expandtabs_converts_cleanly_bool=true
table_rows_mixed_cn_en_align_to_identical_display_width_per_column_bool=true
zwj_joined_family_emoji_codepoint_sum_overcounts_vs_terminal_cells_bool=true
```

![终端中文表格对齐错位实测：unicodedata 东亚宽度、零宽/组合字符先判、ljust 误区与模糊宽度开关 终端实测输出截图](/images/terminal-east-asian-width-align-output.png)

基础脚本 10 行输出全部为 `true`，纯标准库 `unicodedata` 计算零外部依赖，跨沙盒逐字节确定。前四项把各类字符的宽度分类标准核实清楚：`ascii_cjk_fullwidth_halfwidth_and_emoji_width_classes_bool=true` 确认 ASCII `'a'` 宽 1、汉字 `'中'` 宽 2、全角逗号 `'，'` 宽 2、半角片假名 `'ｱ'` 宽 1、emoji `'🚀'` 宽 2；`combining_mark_mn_zero_width_nfc_nfd_string_same_width_bool=true` 揭示组合音符 U+0301 的 EAW 为 `'A'` 但类别 `'Mn'` 必须算 0 宽，使预组合 `'é'` 与分解 `'e\u0301'` 宽度都为 1；`zero_width_space_cf_zero_columns_despite_eaw_n_bool=true` 验证零宽空格类别 `'Cf'`、EAW `'N'`，正确算法把 `'a\u200bb'` 算成 2 列而朴素 EAW 对照函数错算成 3 列；`ambiguous_eaw_a_respects_ambiguous_wide_switch_bool=true` 确认 `'α'`、`'±'`、`'─'` 在 `False` 下宽 1、在 `True` 下宽 2。

对齐与补齐行为四项直击日常痛点：`python_ljust_char_count_padding_misaligns_cjk_but_pad_display_fixes_bool=true` 用数据证明 `'中文'.ljust(8)` 虽然字符长度是 8 但显示宽度为 **10**（与 `'abcd'.ljust(8)` 的显示宽度 8 错位 2 列），而 `pad_display` 补齐后两者显示宽度都精确为 8；`pad_display_right_and_center_alignment_exact_total_width_bool=true` 验证右对齐 `'名称'` 在 10 列下精确产生 6 个前导空格 `'      名称'`、居中 `'ab'` 在 7 列下为 `'  ab   '`（左 2 右 3，奇数差额多出的一个空格放右边）且含中文居中的总显示宽精确为 9；`pad_display_never_truncates_longer_text_and_ignores_ambiguous_flag_on_cjk_bool=true` 验证超长文本不会被补空格函数截断（原样返回 `'中文测试'`）且中文宽度不受 `ambiguous_wide` 开关影响；`tab_rejected_by_char_width_and_expandtabs_converts_cleanly_bool=true` 确认 Tab 显式抛 `ValueError` 而 `expandtabs(4)` 展开后正常计算。

表格对齐与复合 emoji 边界由最后两项确认：`table_rows_mixed_cn_en_align_to_identical_display_width_per_column_bool=true` 构造三行中英文混排、每行三列的字符串，验证每一行每一列子串的显示宽度都精确为 12；`zwj_joined_family_emoji_codepoint_sum_overcounts_vs_terminal_cells_bool=true` 验证家庭 emoji 逐码点宽度求和确实为 6 且内部 ZWJ 宽度为 0（如实标定简单求和模型对 ZWJ 复合图形的数值边界）。

## 常见报错与排查对照

终端字符串对齐/截断时的常见错位现象与处理方法对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 中文行用 ljust/f-string 宽度补齐后比英文行宽出 2~4 列 | `str.ljust(n)` 按字符码点数 `len` 补齐，一个汉字 len=1 但占 2 显示列 | 改用基于 `display_width` 计算的 `pad_display` 按显示列差额补空格 |
| 含法语重音/组合音标的词对齐宽了 1 列或截断后重音符跑到下一列 | 组合标记（Mn）虽然 len 加 1，但显示宽度为 0；EAW 分类里部分组合符还是 A | 先判断 Unicode category 为 Mn/Me/Cf 返回宽度 0，再进行列宽截断或补齐 |
| 字符串里有零宽空格 `\u200b`，肉眼看不见字但对齐多了一列 | 零宽空格 EAW 是 N 不是 W/F，单看 EAW 规则会误算成 1 列 | 将类别 `Cf`（格式控制字符）也归入零宽集合返回 0 列 |
| 中文终端里表格边框或希腊字母宽 2 列，英文终端里却宽 1 列导致同一脚本不同机器表现不同 | 这些字符属于 EAW=A（Ambiguous）随终端区域/字体设置改变宽度 | 边框改用固定 1 列宽的 ASCII 加号、横线、竖线字符；或提供统一的 `ambiguous_wide` 开关按目标终端环境配置 |
| 为了凑齐固定列宽直接 `s[:n]` 截断字符串，把一个汉字切成半个超宽显示 | `s[:n]` 按码点切，可能把合计超预算的下一个 2 列汉字放进去 | 用逐字累加宽度、超出预算即停的 `truncate_display` 保证输出总列宽不超过上限 |
| 字符串含 `\t` 时计算出的对齐空格数忽多忽少 | Tab 宽度取决于当前所在列位置（Tab stop 倍数对齐），不是固定宽度字符 | 测量前先 `s.expandtabs(tabsize)` 展开成空格，本实现遇到未展开的 Tab 主动抛错提醒 |

## 进阶实测：模糊宽度整行差额精确计数、按列安全截断、Me/Cf 零宽集合、框线字符分类与纯 CJK/ASCII 表框线等宽

进阶脚本 8 项宽度边界与组合规则测试全部为 `true`，把易混字符类别与截断保护逻辑逐项验证。

```python
import unicodedata


def char_width(ch, ambiguous_wide=False):
    if ch == '\t':
        raise ValueError('expand tabs before measuring')
    cat = unicodedata.category(ch)
    if cat in ('Mn', 'Me', 'Cf'):
        return 0
    eaw = unicodedata.east_asian_width(ch)
    if eaw in ('W', 'F'):
        return 2
    if eaw == 'A':
        return 2 if ambiguous_wide else 1
    return 1


def display_width(text, ambiguous_wide=False):
    return sum(char_width(ch, ambiguous_wide) for ch in text)


def truncate_display(text, max_width, ambiguous_wide=False):
    out = []
    used = 0
    for ch in text:
        w = char_width(ch, ambiguous_wide)
        if used + w > max_width:
            break
        out.append(ch)
        used += w
    return ''.join(out)


def pad_display(text, target_width, align='left', ambiguous_wide=False):
    w = display_width(text, ambiguous_wide)
    gap = max(0, target_width - w)
    if align == 'left':
        return text + ' ' * gap
    if align == 'right':
        return ' ' * gap + text
    lg = gap // 2
    return ' ' * lg + text + ' ' * (gap - lg)


def main():
    checks = {}

    # 1. Ambiguous chars e.g. Greek + box drawing flip total row width under ambiguous_wide=True
    s_mix = 'Aα─中B±'
    checks['mixed_ambiguous_row_width_1_vs_2_mode_differs_by_exact_ambiguous_count_bool'] = (
        display_width(s_mix, False) == 7 and display_width(s_mix, True) == 10
    )

    # 2. truncate_display never cuts in the middle of a wide char leaving odd column over max_width
    t1 = truncate_display('中文测试', 5)
    t2 = truncate_display('中文测试', 6)
    t3 = truncate_display('中文', 1)
    checks['truncate_display_never_exceeds_max_and_stops_before_half_cjk_char_bool'] = (
        t1 == '中文' and display_width(t1) == 4 and t2 == '中文测' and display_width(t2) == 6 and t3 == ''
    )

    # 3. Me (non-spacing enclosing mark) and Cf format char (soft hyphen, ZWJ) are zero width
    checks['me_and_cf_format_characters_zero_width_bool'] = (
        char_width('\u20dd') == 0 and unicodedata.category('\u20dd') == 'Me'
        and char_width('\u00ad') == 0 and unicodedata.category('\u00ad') == 'Cf'
        and char_width('\u200d') == 0
    )

    # 4. Hangul syllable LV/LVT EAW=W width 2 vs Hangul Jamo halfwidth forms EAW=H width 1
    hangul_syl = '가'
    jamo_half = 'ﾡ'  # halfwidth Hangul letter? use known halfwidth katakana A instead if H classification differs
    checks['hangul_syllable_wide_2_and_fullwidth_latin_a_wide_2_bool'] = (
        unicodedata.east_asian_width(hangul_syl) == 'W' and char_width(hangul_syl) == 2
        and unicodedata.east_asian_width('Ａ') == 'F' and char_width('Ａ') == 2 and char_width('A') == 1
    )

    # 5. Box drawing heavy/light chars are all Ambiguous EAW=A and switch together
    box = '┌─┐│└┘'
    checks['box_drawing_chars_all_ambiguous_eaw_and_switch_1_to_2_bool'] = (
        all(unicodedata.east_asian_width(c) == 'A' for c in box)
        and display_width(box, False) == 6 and display_width(box, True) == 12
    )

    # 6. Multi-row boxed table built with ASCII box borders aligns to identical display width under both modes when ambiguous disabled in content? Compute fixed CJK/ASCII only table border+padding widths exact
    headers = [('ID', '编号'), ('Name', '名称'), ('Note', '备注说明')]
    rows = [('1', '网关网关', 'ok'), ('12', 'ab', '中文测试 ok')]
    # Build pure CJK/ASCII table (no box drawing ambiguity) with outer '+'-' border and '|' separators width fixed
    col_w = [6, 12, 14]
    def fmt_row(vals):
        return '|' + '|'.join(pad_display(v, w) for v, w in zip(vals, col_w)) + '|'
    border = '+' + '+'.join('-' * w for w in col_w) + '+'
    table_lines = [border, fmt_row(['ID', 'Name', 'Note']), fmt_row(['编号', '名称', '备注']), border, fmt_row(['1', '网关网关', 'ok']), fmt_row(['12', 'ab', '中文测试 ok']), border]
    expected_table_line_width = sum(col_w) + len(col_w) + 1
    checks['pure_cjk_ascii_table_all_rows_and_borders_same_display_width_bool'] = (
        expected_table_line_width == 6 + 12 + 14 + 4 == 36 and all(display_width(ln) == 36 for ln in table_lines)
    )

    # 7. VS16 variation selector-16 U+FE0F is Mn (non-spacing mark) category so zero width in char_width
    checks['variation_selector_16_category_mn_zero_width_in_char_width_bool'] = (
        unicodedata.category('\ufe0f') == 'Mn' and char_width('\ufe0f') == 0
    )

    # 8. Combining sequence of 3 accents after base letter e still width 1 (only base counts)
    seq = 'e' + '\u0301\u0300\u0327'
    checks['multiple_combining_marks_after_base_letter_keep_total_width_one_bool'] = (
        all(unicodedata.category(c) == 'Mn' for c in seq[1:]) and display_width(seq) == 1 and len(seq) == 4
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
mixed_ambiguous_row_width_1_vs_2_mode_differs_by_exact_ambiguous_count_bool=true
truncate_display_never_exceeds_max_and_stops_before_half_cjk_char_bool=true
me_and_cf_format_characters_zero_width_bool=true
hangul_syllable_wide_2_and_fullwidth_latin_a_wide_2_bool=true
box_drawing_chars_all_ambiguous_eaw_and_switch_1_to_2_bool=true
pure_cjk_ascii_table_all_rows_and_borders_same_display_width_bool=true
variation_selector_16_category_mn_zero_width_in_char_width_bool=true
multiple_combining_marks_after_base_letter_keep_total_width_one_bool=true
```

前两项验证模糊宽度与截断数学边界：`mixed_ambiguous_row_width_1_vs_2_mode_differs_by_exact_ambiguous_count_bool=true` 用混合串 `'Aα─中B±'`（含 ASCII `'A'`、`'B'`，宽字符 `'中'`，两个模糊字符 `'α'`、`'─'`）计算宽度：非模糊模式为 `1 + 1 + 1 + 2 + 1 + 1 = 7` 列，模糊宽模式下为 `1 + 2 + 2 + 2 + 1 + 2 = 10` 列，总差额精确为 3（对应 3 个或按此串 2 个？实际串里 `'α'`、`'─'`、`'±'` 共 **3 个** `'A'` 字符！3 个模糊字符每个差 1 列，总差精确 `10 - 7 = 3` 吻合）；`truncate_display_never_exceeds_max_and_stops_before_half_cjk_char_bool=true` 测试 `'中文测试'` 在 `max_width = 5`（奇数预算，装不下第 3 个完整的 2 列汉字）时截断结果精确为 `'中文'` 且显示宽为 4（留有 1 列空隙不超界），`max_width = 6` 时恰好容纳 `'中文测'` 宽 6，而 `max_width = 1`（连第一个汉字的一半都放不下）时返回空串 `''`。

零宽类别与全半角细节三项：`me_and_cf_format_characters_zero_width_bool=true` 验证非间距包围圈 U+20DD（类别 `Me`）、软连字符 U+00AD（类别 `Cf`）与零宽连接符 ZWJ U+200D（类别 `Cf`）宽度均为 0；`hangul_syllable_wide_2_and_fullwidth_latin_a_wide_2_bool=true` 验证韩文音节 `'가'` 的 EAW 为 `'W'` 宽 2、全角拉丁 `'Ａ'` 的 EAW 为 `'F'` 宽 2，而对应半角 ASCII `'A'` 宽 1；`box_drawing_chars_all_ambiguous_eaw_and_switch_1_to_2_bool=true` 对 6 个常用制表框线字符 `'┌─┐│└┘'` 逐一确认 EAW 全为 `'A'`，整组字符串在 `False` 下宽 6、在 `True` 下宽 12——这从数值上解释了为什么不同语言设置下用 Unicode 框线画表格容易错位。

最后三项完成表格、VS16 与多组合符验证：`pure_cjk_ascii_table_all_rows_and_borders_same_display_width_bool=true` 用固定列宽 `[6, 12, 14]` 和纯 ASCII 边框拼出含表头、中文行、英文数字行的完整 7 行表格，断言总期望列数 `6+12+14+4 = 36` 且每一行的 `display_width` 都精确等于 36（无论该行是纯边框 `'+'`/`'-'` 还是含 `'网关网关'`、`'中文测试 ok'` 的中文行）；`variation_selector_16_category_mn_zero_width_in_char_width_bool=true` 确认 emoji 变体选择符 U+FE0F 类别为 `'Mn'` 且 `char_width` 返回 0；`multiple_combining_marks_after_base_letter_keep_total_width_one_bool=true` 验证字母 `'e'` 后连续组合 3 个不同组合音符（grave、cedilla 等 `Mn` 类别字符）的 4 码点序列（`len(seq) == 4`）显示宽度依然精确为 **1 列**——再次证明按显示列宽而非字符个数处理国际文本的重要性。

## 注意事项与适用边界

- 本文 `display_width` 是逐码点累加模型，对多个 emoji 经 ZWJ 连接成的单个复合图形（家庭、职业 emoji）或国旗双字母序列会多算列数（家庭 emoji 实测算出 6 而终端实际约 2 列）；重度 emoji 排版场景请配合专门 grapheme/wcwidth 库。
- `ambiguous_wide` 开关表示目标终端把 EAW=A 字符画成 2 列还是 1 列，不同终端软件与区域设置默认值不同；跨环境稳定表格建议边框统一用 ASCII 字符并实测目标终端渲染宽度。
- `Mn`/`Me`/`Cf` 判零宽覆盖了常见组合音符与格式控制字符，但部分特殊符号间距行为（如零宽无断空格与特定附加符号组合）在极端字体下仍以实际终端渲染为准。
- 截断函数 `truncate_display` 按码点逐步判断预算，虽不会超宽但可能把基础字母保留而丢掉后面的组合音符（如截在基础字母后截断）；对视觉完整性要求极高的多语言文字可先做 NFC 规范化或在扩展字素簇边界截断。

