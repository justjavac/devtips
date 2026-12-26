---
title: Python fnmatch 与 glob 通配符实测：Windows 大小写归一化、星号跨斜杠与点文件规则、include_hidden 及 bytes/Path
  输入差异
slug: python-fnmatch-glob-wildcards
summary: 实测 fnmatch 字符串通配与 glob 文件通配的大小写、隐藏文件与参数边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-20'
publishedAt: '2026-10-20'
tags:
- python
- glob
- fnmatch
- 通配符
- 文件匹配
---

Python 里 `fnmatch` 和 `glob` 都能用 `*`、`?`、`[...]` 通配符，但 `fnmatch` 做的是纯字符串模式匹配（不碰文件系统），`glob` 做的是真实目录枚举匹配，两者对斜杠、点开头的隐藏文件和大小写的规则截然不同。

在 Windows 上混用这两个模块最容易遇到四连坑：第一，`fnmatch` 默认会经过 `os.path.normcase` 转换（Windows 上把字母转小写、正斜杠转反斜杠），所以 `'A.TXT'` 默认能匹配 `'a.txt'`，而 `fnmatchcase` 不转；第二，`fnmatch` 的 `*` 连路径分隔符和换行符都能吞，甚至能匹配点开头的 `.hidden.txt`，而 `glob` 的 `*` 默认不匹配点开头条目也不跨目录；第三，`glob('**/*.txt')` 忘了加 `recursive=True` 时 `**` 只退化成单层 `*`，实测只剩下一层子目录结果；第四，`glob` 的 `pathname` 模式传 `Path` 对象会直接抛 `TypeError`，`root_dir` 却支持传 `Path`。本文在 Windows + Python 3.13.10 上用真实临时目录文件逐项实测了这些边界。

## 操作与核心参数

核心代码在内存字符串和真实临时目录两侧对照 `fnmatch` 与 `glob` 的差异，重点展示 `include_hidden`、`recursive`、`root_dir` 和 `glob.escape` 的实际效果：

```python
import fnmatch
import glob
import tempfile
from pathlib import Path

BS = chr(92)

# Pure string matching vs case/sep normalization on Windows
print('fnmatch default on Windows case:', fnmatch.fnmatch('A.TXT', 'a.txt'))
print('fnmatchcase strict case:', fnmatch.fnmatchcase('A.TXT', 'a.txt'))
print('fnmatch star crosses slash:', fnmatch.fnmatchcase('a/b/c', 'a/*'))
print('fnmatch matches leading dot:', fnmatch.fnmatchcase('.hidden.txt', '*.txt'))

with tempfile.TemporaryDirectory() as td:
    d = Path(td)
    (d / 'a.txt').write_text('a', encoding='utf-8')
    (d / '.hidden.txt').write_text('h', encoding='utf-8')
    (d / 'b.py').write_text('b', encoding='utf-8')
    sub = d / 'sub'
    sub.mkdir()
    (sub / 'inner.txt').write_text('i', encoding='utf-8')

    print('glob *.txt default:', sorted(glob.glob('*.txt', root_dir=d)))
    print('glob *.txt include_hidden=True:', sorted(glob.glob('*.txt', root_dir=d, include_hidden=True)))
    print('glob **/*.txt recursive=True:', sorted(glob.glob('**/*.txt', root_dir=str(d), recursive=True)))
    print('glob **/*.txt without recursive flag:', sorted(glob.glob('**/*.txt', root_dir=str(d))))
    print('escape brackets for a[1].txt pattern transform:', glob.escape('a[1].txt'))
```

| 实测关键边界 | 匹配域与规则 | 实测关键边界 |
|---|---|---|
| `fnmatch.fnmatch(name, pattern)` | 纯字符串通配匹配；内部先对两者调用 `os.path.normcase` | 在 Windows 上默认**大小写不敏感**且统一 `/` 为 `\`；`fnmatch` 的 `*` 可匹配 `/`、`\`、开头点和换行符（纯正则不区分路径段） |
| `fnmatch.fnmatchcase(name, pattern)` | 大小写敏感、**不做路径规范化**的纯字符串匹配 | `fnmatchcase('a/b', 'a\\b')` 在 Windows 也返回 False（斜杠方向不统一）；大小写严格区分 |
| 字符类 `[!...]` 与 `[^...]` | `fnmatch` 的否定语法是 **`[!...]`** | 写正则习惯的 `[^a]` 在 `fnmatch` 里不是否定，而是包含字面量 `'^'` 和 `'a'` 的字符集合（`'^'` 能匹配它） |
| `fnmatch.translate(pattern)` 与 `fnmatch.filter(list, pat)` | 转为可直接编译的正则字符串 / 批量过滤字符串序列 | 正则被 `(?s:...)` 点全匹配包裹并以 `\Z` 绝对结尾锚定（所以能匹配内嵌换行）；`filter` 保持输入顺序并沿用 `fnmatch` 宽松斜杠规则 |
| `glob.glob(pathname, *, root_dir=None, recursive=False, include_hidden=False)` | 扫描真实目录返回路径列表；`root_dir` 支持 `str` 或 `Path` | `pathname` 模式本身**不接受 `Path` 对象**（抛 `TypeError`），也不支持直接传 Path；`root_dir` 传 Path 正常返回相对路径字符串 |
| 隐藏文件（以 `.` 开头）规则 | `glob` 默认隐藏模式段（非点开头的模式段）跳过点开头的文件和目录 | `*.txt` 默认不含 `.hidden.txt`；`include_hidden=True` 包含；**模式段显式以 `.` 开头**（如 `'.*'`）即使默认参数也会匹配点条目 |
| `**` 递归通配与 `recursive` | 只有 `recursive=True` 时 `**` 才递归匹配零层或多层目录 | `recursive=True` 时 `'**/*.txt'` 连根目录下的 `a.txt` 也包含（`**/` 匹配零层目录）；不加 `recursive=True` 时 `'**'` 退化当单层 `*` 用（本例只匹配到一层子目录的 `'sub/inner.txt'`） |
| `glob.escape(pathname)` 与 `glob.iglob(...)` | 转义模式中的通配元字符 / 惰性迭代返回结果 | `[` 转成 `[[]`、`*` 转 `[*]`、`?` 转 `[?]`；`iglob` 返回一次性迭代器，`list()` 取完后再次 `list()` 为空列表 |
| 输入为 `bytes` 路径模式 | 传 `bytes` 的 `pathname` 和 `bytes` 的 `root_dir` | 返回的是 `list[bytes]`（元素全部是 `bytes` 类型路径），不是 `str` |

## 实测场景：筛选项目目录里的文本配置文件，并防止把 `.env` 等点开头的敏感文件误打包

做「打包目录下所有文本文件发给外部」的脚本时，两个动作能帮你避开事故：一是**不要用 `fnmatch.filter` 替代目录遍历**——`fnmatch` 不知道目录层级也不知道什么是隐藏文件，它的 `*` 会跨目录还可能包含 `.hidden` 文件；二是用 `glob.glob('**/*.txt', root_dir=..., recursive=True)` 时显式确认 `include_hidden` 取值（打包外发场景保持默认 `False` 排除点开头的配置如 `.env.txt` 或隐藏目录，只有内部备份才考虑开 `True`）。文件名本身含 `[`、`]` 方括号时（例如日志导出的 `'file[2].txt'`），在拼 glob 模式前先用 `glob.escape` 处理字面目录或文件名部分。下面完整基础脚本 10 项断言在精心构造的临时目录（含点文件、点目录、多层子目录、带方括号文件名）中逐一精确比对了排序归一化后的相对路径列表。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import fnmatch
import glob
import os
import re
import tempfile
from pathlib import Path

LF = chr(10)
BS = chr(92)


def norm_sorted(items):
    return sorted(str(p).replace(BS, '/') for p in items)


def main():
    checks = {}

    checks['fnmatch_windows_default_normcase_lowercase_vs_fnmatchcase_strict_bool'] = (
        (os.name != 'nt' or fnmatch.fnmatch('A.TXT', 'a.txt'))
        and fnmatch.fnmatchcase('A.TXT', 'a.txt') is False
        and fnmatch.fnmatchcase('A.TXT', 'A.TXT') is True
        and fnmatch.fnmatchcase('A.txt', 'a.txt') is False
        and fnmatch.fnmatchcase('Report.TXT', '*.txt') is False
    )

    checks['fnmatch_star_crosses_slashes_matches_dotfiles_and_newlines_bool'] = (
        fnmatch.fnmatchcase('a/b/c', '*') is True
        and fnmatch.fnmatchcase('a/b/c', 'a/*') is True
        and fnmatch.fnmatchcase('.hidden', '*') is True
        and fnmatch.fnmatchcase('.hidden.txt', '*.txt') is True
        and fnmatch.fnmatchcase('a' + LF + '.txt', '*.txt') is True
    )

    checks['fnmatch_bang_negation_works_while_caret_treated_as_literal_char_in_set_bool'] = (
        fnmatch.fnmatchcase('b', '[!a]') is True
        and fnmatch.fnmatchcase('a', '[!a]') is False
        and fnmatch.fnmatchcase('b', '[^a]') is False
        and fnmatch.fnmatchcase('^', '[^a]') is True
        and fnmatch.fnmatchcase('a', '[^a]') is True
        and fnmatch.fnmatchcase('a1.txt', 'a[1].txt') is True
        and fnmatch.fnmatchcase('a[1].txt', 'a[1].txt') is False
    )

    expected_translate = '(?s:.*' + BS + '.txt)' + BS + 'Z'
    rx = re.compile(fnmatch.translate('a?c'))
    checks['fnmatch_translate_produces_dotall_regex_with_backslash_z_anchor_bool'] = (
        fnmatch.translate('*.txt') == expected_translate
        and rx.fullmatch('abc') is not None and rx.fullmatch('ac') is None
    )

    filtered = fnmatch.filter(['b.txt', 'a.py', '.hidden.py', 'c.py', 'sub/d.py'], '*.py')
    checks['fnmatch_filter_preserves_input_order_includes_dotfiles_and_slash_paths_bool'] = (
        filtered == ['a.py', '.hidden.py', 'c.py', 'sub/d.py']
    )

    with tempfile.TemporaryDirectory() as td:
        d = Path(td)
        (d / 'a.txt').write_text('a', encoding='utf-8')
        (d / 'b.py').write_text('b', encoding='utf-8')
        (d / '.hidden.txt').write_text('h', encoding='utf-8')
        (d / 'a[1].txt').write_text('bracket', encoding='utf-8')
        sub = d / 'sub'
        sub.mkdir()
        (sub / 'inner.txt').write_text('i', encoding='utf-8')
        deep = sub / 'deep'
        deep.mkdir()
        (deep / 'd.txt').write_text('d', encoding='utf-8')
        hdir = d / '.hdir'
        hdir.mkdir()
        (hdir / 'inside.txt').write_text('hi', encoding='utf-8')
        root_arg = str(d)

        g_star = glob.glob('*', root_dir=root_arg)
        checks['glob_star_default_excludes_leading_dot_entries_returns_relative_paths_bool'] = (
            norm_sorted(g_star) == ['a.txt', 'a[1].txt', 'b.py', 'sub']
            and all(not os.path.isabs(p) for p in g_star)
        )

        checks['glob_star_txt_include_hidden_false_vs_true_lists_bool'] = (
            norm_sorted(glob.glob('*.txt', root_dir=root_arg)) == ['a.txt', 'a[1].txt']
            and norm_sorted(glob.glob('*.txt', root_dir=root_arg, include_hidden=True)) == ['.hidden.txt', 'a.txt', 'a[1].txt']
        )

        g_rec = glob.glob('**/*.txt', root_dir=root_arg, recursive=True)
        g_rec_hid = glob.glob('**/*.txt', root_dir=root_arg, recursive=True, include_hidden=True)
        g_not_rec = glob.glob('**/*.txt', root_dir=root_arg)
        checks['glob_double_star_recursive_true_matches_zero_or_more_dirs_without_flag_single_level_bool'] = (
            norm_sorted(g_rec) == ['a.txt', 'a[1].txt', 'sub/deep/d.txt', 'sub/inner.txt']
            and norm_sorted(g_rec_hid) == ['.hdir/inside.txt', '.hidden.txt', 'a.txt', 'a[1].txt', 'sub/deep/d.txt', 'sub/inner.txt']
            and norm_sorted(g_not_rec) == ['sub/inner.txt']
        )

        esc = glob.escape('a[1].txt')
        checks['glob_escape_brackets_wraps_open_bracket_and_finds_literal_bracket_filename_bool'] = (
            esc == 'a[[]1].txt'
            and norm_sorted(glob.glob('a[1].txt', root_dir=root_arg)) == []
            and norm_sorted(glob.glob(esc, root_dir=root_arg)) == ['a[1].txt']
        )

        ig = glob.iglob('**/*.py', root_dir=root_arg, recursive=True)
        first_consume = norm_sorted(list(ig))
        second_consume = list(ig)
        checks['glob_iglob_returns_one_pass_iterator_and_exhausts_after_list_bool'] = (
            hasattr(ig, '__next__') and first_consume == ['b.py'] and second_consume == []
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
fnmatch_windows_default_normcase_lowercase_vs_fnmatchcase_strict_bool=true
fnmatch_star_crosses_slashes_matches_dotfiles_and_newlines_bool=true
fnmatch_bang_negation_works_while_caret_treated_as_literal_char_in_set_bool=true
fnmatch_translate_produces_dotall_regex_with_backslash_z_anchor_bool=true
fnmatch_filter_preserves_input_order_includes_dotfiles_and_slash_paths_bool=true
glob_star_default_excludes_leading_dot_entries_returns_relative_paths_bool=true
glob_star_txt_include_hidden_false_vs_true_lists_bool=true
glob_double_star_recursive_true_matches_zero_or_more_dirs_without_flag_single_level_bool=true
glob_escape_brackets_wraps_open_bracket_and_finds_literal_bracket_filename_bool=true
glob_iglob_returns_one_pass_iterator_and_exhausts_after_list_bool=true
```

![Python fnmatch 与 glob 通配符实测：Windows 大小写归一化、星号跨斜杠与点文件规则、include_hidden 及 bytes/Path 输入差异 终端实测输出截图](/images/python-fnmatch-glob-wildcards-output.png)

前三条展示 `fnmatch` 纯字符串匹配规则与 `glob` 的底层差异：`fnmatch_windows_default_normcase_lowercase_vs_fnmatchcase_strict_bool=true` 验证在 Windows 上 `fnmatch('A.TXT', 'a.txt')` 为 True（因为 `normcase` 把两者都转成了小写），而 `fnmatchcase` 对大小写严格区分返回 False。`fnmatch_star_crosses_slashes_matches_dotfiles_and_newlines_bool=true` 列出 `fnmatch` 星号的四大「无边界」特性：`'*'` 能匹配 `'a/b/c'`、`'a/*'` 也能匹配它（星号横跨目录斜杠），`'.hidden'` 和 `'.hidden.txt'` 也能被星号直接匹配（无隐藏文件概念），连内嵌换行符 `chr(10)` 都能被 `*.txt` 匹配（因为翻译出的正则带 DOTALL `(?s:...)`）。`fnmatch_bang_negation_works_while_caret_treated_as_literal_char_in_set_bool=true` 纠正了正则思维误区：否定集合必须写 `[!a]`，而 `[^a]` 在 `fnmatch` 里匹配的是 `'^'` 或 `'a'` 两个字符之一；同时 `'a[1].txt'` 模式只匹配 `'a1.txt'`，**不匹配字面含方括号的 `'a[1].txt'`**（字符类 `[1]` 匹配的是字符 `'1'`）。

第 4~5 行看转换正则和批量过滤：`fnmatch_translate_produces_dotall_regex_with_backslash_z_anchor_bool=true` 实测 `fnmatch.translate('*.txt')` 精确等于 `'(?s:.*' + 反斜杠 + '.txt)' + 反斜杠 + 'Z'`（即正则 `(?s:.*\.txt)\Z`，外层非捕获组开启 DOTALL、末尾 `\Z` 锚定字符串绝对末尾），并确认编译后的正则可直接用于 `fullmatch` 判断。`fnmatch_filter_preserves_input_order_and_includes_dotfiles_and_slash_paths_bool` 设为 `true` 用混合列表测得 `'*.py'` 过滤结果精确保持输入顺序且包含 `'.hidden.py'` 甚至连 `'sub/d.py'` 也被收进来（因为 `*` 跨过了 `'sub/'` 前缀）——再次证明 `fnmatch.filter` 只是字符串列表过滤器，不是目录文件筛选器。

后五条是 `glob` 在真实目录上的精确列表结果（统一将路径分隔符归一为 `/` 后排序比对）：`glob_star_default_excludes_leading_dot_entries_returns_relative_paths_bool=true` 显示默认 `glob('*', root_dir=...)` 只返回 `['a.txt', 'a[1].txt', 'b.py', 'sub']`（自动排除 `.hidden.txt` 和 `.hdir` 点开头条目），且 `root_dir` 模式下返回的都是相对路径而非绝对路径。`glob_star_txt_include_hidden_false_vs_true_lists_bool=true` 精确对比 `*.txt` 在 `include_hidden` 为 False 时是 `['a.txt', 'a[1].txt']`、为 True 时多出 `'.hidden.txt'`。`glob_double_star_recursive_true_matches_zero_or_more_dirs_without_flag_single_level_bool=true` 对比了三组最容易写错的 `**` 用法：开 `recursive` 设为 `True` 时 `'**/*.txt'` 匹配到根目录 `a.txt`、方括号文件、子目录 `sub/inner.txt` 和深层 `sub/deep/d.txt`（共 4 个非隐藏 txt），再开 `include_hidden` 设为 `True` 后收齐全部 6 个 txt（补进 `.hidden.txt` 与 `.hdir/inside.txt`）；而**不传 `recursive` 设为 `True`** 时 `'**/*.txt'` 只匹配到 `'sub/inner.txt'` 一个文件（`**` 退化成普通单层星号目录段）！`glob_escape_brackets_wraps_open_bracket_and_finds_literal_bracket_filename_bool=true` 给出转义效果：`glob.escape('a[1].txt')` 返回 `'a[[]1].txt'`，未转义模式去找 `'a[1].txt'` 返回空列表 `[]`（因为它在找名为 `a1.txt` 的文件），转义后则精确找到 `['a[1].txt']`。最后 `glob_iglob_returns_one_pass_iterator_and_exhausts_after_list_bool=true` 说明 `iglob` 返回带 `__next__` 的一次性迭代器，第一次 `list(ig)` 取到 `['b.py']` 后迭代器即耗尽，第二次 `list(ig)` 得到 `[]`——适合流式处理大量匹配结果而不必一次建列表。

## 常见报错与排查对照

在 Windows 或跨平台脚本里使用 `fnmatch` 和 `glob` 时，常见误区与处理建议如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在 Windows 本地测试 `fnmatch('A.py', 'a.py')` 通过了，部署到 Linux 服务器上同样的匹配却返回 False | `fnmatch` 内部调用 `os.path.normcase`：Windows 转小写（默认忽略大小写），Linux 不改大小写 | 需要跨平台一致匹配规则时统一使用大小写敏感的 `fnmatchcase`，或先自己 `.lower()` 统一两侧再匹配 |
| 用 `fnmatch.filter(os.listdir(path), '*.py')` 筛选文件，以为不会把目录名或隐藏文件算进来 | `fnmatch` 是纯字符串匹配，`os.listdir` 的名字里含点开头的文件也照匹配 | 需要按文件类型、隐藏属性过滤时用 `pathlib` / `os.scandir` 遍历判断 `is_file()` 并排除 `.` 开头名字，或直接用 `glob` 指定 `include_hidden` |
| 写 `glob('**/*.py', root_dir=src)` 结果漏掉了子目录深层文件或根目录文件，排查半天 | 忘了加关键字参数 `recursive=True`，`**` 只被当成单层目录通配符 | 递归搜索固定写 `glob.glob('**/*.py', root_dir=..., recursive=True)`；关心隐藏目录文件再显式决定 `include_hidden` |
| 把 `pathlib.Path('**/*.py')` 直接当模式传给 `glob.glob` 抛 `TypeError: expected string or bytes-like object` | `glob` 内部直接用正则检测 `pathname` 是否含通配符，未对 `pathname` 做 `os.fspath()` 转换（实测抛 TypeError） | 模式参数写成字符串 `str(path_obj)` 或普通 `'**/*.py'` 字符串；`root_dir` 参数可以直接传 `Path` 对象 |
| 路径目录本身叫 `'assets[1]'` 带方括号，拼进 glob 模式后匹配不到里面的文件 | 方括号被解析成字符类通配符，匹配找的是别的目录名 | 用 `os.path.join(glob.escape('assets[1]'), '*.txt')` 先转义目录部分再拼接模式 |
| 以为 `*.txt` 可以匹配 `sub/inner.txt`（用 `fnmatch` 测试通过后放到 `glob` 里却搜不到子目录文件） | `fnmatch` 的 `*` 跨斜杠，而 `glob` 非递归星号不跨目录分隔符 | 跨目录文件查找用 `glob` 配合 `'**/*.txt'` 和 `recursive=True`，字符串过滤才用 `fnmatch` |

## 进阶验证：路径分隔符规范化、未闭合方括号字面化、translate 特殊字符转义、尾斜杠目录过滤与 Path/bytes 类型规则

进阶脚本补齐日常写路径匹配工具时遇到的类型与格式细节：`fnmatch` 与 `fnmatchcase` 对斜杠方向的不同处理、未闭合 `[` 的字面化与精确翻译串、字符区间 `[a-z]`、`+`/`(` 正则特殊字符在 `translate` 中的转义、`glob` 尾斜杠只匹配目录行为、`Path` 模式抛 `TypeError` 而 `root_dir` 接受 `Path` 的对比、bytes 模式返回 bytes 列表、返回路径保留模式前缀、显式点开头模式匹配点条目，以及含多种通配元字符的 `escape` 行为。

```python
import fnmatch
import glob
import os
import re
import tempfile
from pathlib import Path

BS = chr(92)


def norm_sorted(items):
    return sorted(str(p).replace(BS, '/') for p in items)


def exc_info(fn):
    try:
        fn()
        return None
    except Exception as e:
        return (type(e).__name__, str(e))


def main():
    checks = {}

    checks['fnmatch_windows_normcase_normalizes_slash_direction_fnmatchcase_keeps_literal_bool'] = (
        fnmatch.fnmatch('a/b', 'a' + BS + 'b') is True
        and fnmatch.fnmatchcase('a/b', 'a' + BS + 'b') is False
    )

    expected_open_tr = '(?s:a' + BS + '[' + ')' + BS + 'Z'
    checks['fnmatch_unclosed_open_bracket_treated_as_literal_char_bool'] = (
        fnmatch.fnmatchcase('a[', 'a[') is True
        and fnmatch.fnmatchcase('a', 'a[') is False
        and fnmatch.translate('a[') == expected_open_tr
    )

    checks['fnmatch_bracket_alphanumeric_ranges_match_expected_members_bool'] = (
        fnmatch.fnmatchcase('m', '[a-z]') is True
        and fnmatch.fnmatchcase('A', '[a-z]') is False
        and fnmatch.fnmatchcase('5', '[0-9]') is True
        and fnmatch.fnmatchcase('z', '[a-c]') is False
    )

    rx_special = re.compile(fnmatch.translate('a+b(c)d'))
    expected_neg_tr = '(?s:[^a])' + BS + 'Z'
    checks['fnmatch_translate_escapes_regex_metachars_and_bang_class_maps_to_caret_regex_bool'] = (
        rx_special.fullmatch('a+b(c)d') is not None and rx_special.fullmatch('aXbYcZd') is None
        and fnmatch.translate('[!a]') == expected_neg_tr
    )

    with tempfile.TemporaryDirectory() as td:
        d = Path(td)
        (d / 'a.txt').write_text('a', encoding='utf-8')
        (d / '.hidden.txt').write_text('h', encoding='utf-8')
        sub = d / 'sub'
        sub.mkdir()
        (sub / 'inner.txt').write_text('i', encoding='utf-8')

        checks['glob_trailing_slash_pattern_matches_directories_only_and_keeps_slash_bool'] = (
            norm_sorted(glob.glob('sub/', root_dir=d)) == ['sub/']
            and norm_sorted(glob.glob('a.txt/', root_dir=d)) == []
        )

        info_path_pat = exc_info(lambda: glob.glob(Path('*.txt'), root_dir=d))
        glob_with_path_root = glob.glob('*.txt', root_dir=d)
        checks['glob_pathname_accepts_str_bytes_not_path_object_but_root_dir_accepts_path_bool'] = (
            info_path_pat is not None and info_path_pat[0] == 'TypeError'
            and 'expected string or bytes-like object' in info_path_pat[1]
            and norm_sorted(glob_with_path_root) == ['a.txt']
        )

        b_results = glob.glob(b'*.txt', root_dir=os.fsencode(str(d)))
        checks['glob_bytes_pattern_and_bytes_root_dir_return_list_of_bytes_paths_bool'] = (
            len(b_results) == 1 and all(type(p) is bytes for p in b_results)
            and sorted(p.decode('ascii') for p in b_results) == ['a.txt']
        )

        sub_matches = glob.glob('sub/*.txt', root_dir=str(d))
        checks['glob_pattern_with_subdirectory_keeps_literal_prefix_in_relative_results_bool'] = (
            norm_sorted(sub_matches) == ['sub/inner.txt']
            and all(str(p).replace(BS, '/').startswith('sub/') for p in sub_matches)
        )

        dot_pat_matches = norm_sorted(glob.glob('.*', root_dir=str(d)))
        checks['glob_explicit_dot_prefix_pattern_matches_dot_entries_even_with_include_hidden_false_bool'] = (
            '.hidden.txt' in dot_pat_matches and norm_sorted(glob.glob('*.txt', root_dir=d)) == ['a.txt']
        )

    with tempfile.TemporaryDirectory() as td2:
        sdir = Path(td2)
        legal_name = 'file[2].txt'
        (sdir / legal_name).write_text('special', encoding='utf-8')
        esc_pat = glob.escape(legal_name)
        found = glob.glob(esc_pat, root_dir=str(sdir))
        pure_str_esc = glob.escape('a*b?.txt')
        checks['glob_escape_roundtrip_legal_bracket_filename_and_star_question_string_escape_bool'] = (
            len(found) == 1 and norm_sorted(found) == [legal_name]
            and norm_sorted(glob.glob(legal_name, root_dir=str(sdir))) == []
            and pure_str_esc == 'a[*]b[?].txt'
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
fnmatch_windows_normcase_normalizes_slash_direction_fnmatchcase_keeps_literal_bool=true
fnmatch_unclosed_open_bracket_treated_as_literal_char_bool=true
fnmatch_bracket_alphanumeric_ranges_match_expected_members_bool=true
fnmatch_translate_escapes_regex_metachars_and_bang_class_maps_to_caret_regex_bool=true
glob_trailing_slash_pattern_matches_directories_only_and_keeps_slash_bool=true
glob_pathname_accepts_str_bytes_not_path_object_but_root_dir_accepts_path_bool=true
glob_bytes_pattern_and_bytes_root_dir_return_list_of_bytes_paths_bool=true
glob_pattern_with_subdirectory_keeps_literal_prefix_in_relative_results_bool=true
glob_explicit_dot_prefix_pattern_matches_dot_entries_even_with_include_hidden_false_bool=true
glob_escape_roundtrip_legal_bracket_filename_and_star_question_string_escape_bool=true
```

前四条深挖 `fnmatch` 的规范化与正则翻译细节：`fnmatch_windows_normcase_normalizes_slash_direction_fnmatchcase_keeps_literal_bool=true` 验证 `fnmatch` 调用的 `normcase` 不只是转小写，在 Windows 还会把正斜杠 `/` 统一转成反斜杠 `\`，所以 `fnmatch('a/b', 'a' + 反斜杠 + 'b')` 返回 True；而 `fnmatchcase` 两者都不做归一化，`fnmatchcase('a/b', 'a' + 反斜杠 + 'b')` 直接 False。`fnmatch_unclosed_open_bracket_treated_as_literal_char_bool=true` 说明写漏了右方括号的模式 `'a['` 不会被当成报错或不匹配一切，而是把 `[` 当普通字面字符处理（精确匹配 `'a['` 字符串本身），其 `translate` 结果精确为 `(?s:a\` + `[` 等组成的 `'(?s:a' + 反斜杠 + '[' + ')' + 反斜杠 + 'Z'`（`[` 被反斜杠转义成正则字面量）。`fnmatch_bracket_alphanumeric_ranges_match_expected_members_bool=true` 确认 `[a-z]`、`[0-9]` 区间语法正常按字符编码范围匹配（`'m'` 在 `[a-z]` 内、`'A'` 不在、`'5'` 在 `[0-9]` 内、`'z'` 不在 `[a-c]` 内）。`fnmatch_translate_escapes_regex_metachars_and_bang_class_maps_to_caret_regex_bool=true` 验证普通正则特殊字符 `+`、括号 `(` `)` 会被 `translate` 自动加反斜杠转义成字面量（编译后只匹配原字符串 `'a+b(c)d'`，不匹配乱替换字符串），而 `[!a]` 精确翻译成正则否定类 `(?s:[^a])` 加 `\Z` 锚——正好印证前面「`fnmatch` 的 `!` 才是否定、`^` 会被映射成正则 `[^a]`」的实现原理！

第 5~9 行聚焦 `glob` 参数与返回类型契约：`glob_trailing_slash_pattern_matches_directories_only_and_keeps_slash_bool=true` 实测模式以斜杠结尾 `'sub/'` 时只匹配目录（返回列表元素保留尾斜杠 `'sub/'`），对文件路径加尾斜杠 `'a.txt/'` 返回空列表 `[]`——利用尾斜杠可以干净地只枚举子目录。`glob_pathname_accepts_str_bytes_not_path_object_but_root_dir_accepts_path_bool=true` 把一对不对称输入类型钉死：`pathname` 模式传 `Path('*.txt')` 直接抛 `TypeError` 且消息精确包含 `expected string or bytes-like object`；但 `root_dir` 参数直接传 `Path` 对象 `d` 完全正常并返回相对路径列表——模式用 `str`，根目录可用 `Path`。`glob_bytes_pattern_and_bytes_root_dir_return_list_of_bytes_paths_bool=true` 显示当模式和根目录都给 `bytes`（如 `b'*.txt'` 配 `os.fsencode` 路径）时返回元素全部是 `bytes` 类型（本例精确为 `b'a.txt'`），方便处理非 UTF-8 原始文件名字节场景。`glob_pattern_with_subdirectory_keeps_literal_prefix_in_relative_results_bool=true` 提醒返回路径的拼接规则：模式 `'sub/*.txt'` 带字面目录前缀时，返回相对路径保留 `'sub/'` 前缀（`['sub/inner.txt']` 而不是裸文件名 `'inner.txt'`）。`glob_explicit_dot_prefix_pattern_matches_dot_entries_even_with_include_hidden_false_bool=true` 验证隐藏规则的最后一块拼图：即使 `include_hidden` 保持默认 False，只要模式段本身以字面 `.` 开头（如 `'.*'`），就照样能匹配 `.hidden.txt` 等点条目；而 `'*.txt'` 依然不含它。

最后一条在独立临时目录做转义闭环验证：`glob_escape_roundtrip_legal_bracket_filename_and_star_question_string_escape_bool=true` 用合法文件名字符（方括号）落盘验证 `escape` 往返——磁盘上建 `'file[2].txt'`，直接用未转义模式 `'file[2].txt'` 去找返回空列表（被当成 `[2]` 字符类去找 `'file2.txt'`），用 `glob.escape` 转义后精确找回该唯一文件；同时对纯字符串 `'a*b?.txt'` 验证 `escape` 输出精确是 `'a[*]b[?].txt'`（`*` 包成 `[*]`、`?` 包成 `[?]`）。**Windows 注意**：NTFS 文件名本身禁止包含 `*` 和 `?` 字符（实测试图创建含 `*` 的文件名会直接抛 `OSError` `Errno 22`），所以对星号问号的转义格式主要服务于跨平台代码或纯字符串模式处理，磁盘往返测试请用方括号等合法文件名字符。

## 注意事项与适用边界

- 跨平台代码不要依赖 `fnmatch` 的默认大小写行为（Windows 忽略大小写、Linux 敏感）；明确选用 `fnmatchcase` 或先统一规范化字符串。
- `glob` 遍历的是文件系统真实条目；Windows 上点开头不等于资源管理器「隐藏属性」文件——`include_hidden=False` 在 `glob` 里主要过滤以 `.` 开头的名字，Windows 特殊隐藏属性文件不受 Unix 点规则约束。
- `glob` 匹配符号链接目录时结合 `**` 递归需留意链接循环目录可能产生深层重复路径，重要脚本注意路径去重与深度控制。
- 结果列表顺序来自目录枚举，做快照比对或签名前先排序（或使用 `sorted(...)`）并统一路径分隔符表示，避免不同文件系统枚举顺序差异。

