---
title: Python getopt 实测：长选项前缀缩写与精确优先、GetoptError.opt 无横线、双横线被当参数吞掉与 GNU 重排差异
slug: python-getopt-long-prefix-stop
summary: 实测 getopt/getopt.gnu_getopt 解析规则、前缀缩写、参数消费与报错属性。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-19'
publishedAt: '2026-10-19'
tags:
- python
- getopt
- 命令行参数
- cli
- 参数解析
---

标准库 `getopt` 提供轻量、零第三方依赖的类 Unix `argv` 解析：`getopt.getopt` 遇到第一个非选项位置参数即停止解析，`getopt.gnu_getopt` 则会把位置参数后面的选项也扫描进来重排。

别看接口只有两个函数加一组字符串规则，细节里藏着不少容易写错测试或误判用户输入的点：`GetoptError.opt` 属性里的选项名**不带前导横线**（`'-z'` 报错时 `.opt` 是 `'z'` 不是 `'-z'`）；无参标志选项的解析值是**空字符串 `''`** 不是 `None`；长选项支持唯一前缀缩写并自动返回完整规范名（但同前缀歧义报错、有精确同名项时精确项优先）；短选项带参时如果写 `-f=x` 值里会包含字面等号 `'=x'`；更反直觉的是需要参数的选项会把紧跟其后的 `--` 或 `-a` **当成参数值吞掉**而不是当终止符/选项！本文在 Python 3.13.10 上把 `getopt` 与 `gnu_getopt` 的这些行为逐例实测清楚。

## 操作与核心参数

核心示例对比展示短选项捆绑、长选项规范名、唯一/歧义前缀、`GetoptError.opt` 与 `.msg` 属性，以及标准 `getopt` 与 `gnu_getopt` 在位置参数前后的处理差异：

```python
import getopt


def show(label, fn):
    try:
        opts, rest = fn()
        print(label, '-> opts:', opts, 'rest:', rest)
    except getopt.GetoptError as e:
        print(label, '-> ERR class:', type(e).__name__, 'opt attr:', repr(e.opt), 'msg:', e.msg)


show('short bundle -abcval:', lambda: getopt.getopt(['-abcval'], 'abc:'))
show('short -f=x literal equals in value:', lambda: getopt.getopt(['-f=x'], 'f:'))
show('long --file=x and --mode fast:', lambda: getopt.getopt(['--file=x', '--mode', 'fast'], '', ['file=', 'mode=']))

# Long option unique prefix abbreviation canonicalizes to full name
show('unique prefix --vers:', lambda: getopt.getopt(['--vers'], '', ['version', 'verbose']))
show('ambiguous prefix --ver:', lambda: getopt.getopt(['--ver'], '', ['version', 'verbose']))
show('exact --version with sibling version2:', lambda: getopt.getopt(['--version'], '', ['version', 'version2']))

# Error .opt attribute has no leading dashes
show('unknown short -z error:', lambda: getopt.getopt(['-z'], 'a'))

# Positional handling: POSIX stop vs GNU permute
argv_mix = ['-a', 'pos1', '-b', 'pos2']
show('standard getopt stops at pos1:', lambda: getopt.getopt(argv_mix, 'ab'))
show('gnu_getopt permutes -b past pos1:', lambda: getopt.gnu_getopt(argv_mix, 'ab'))

# Option requiring an argument consumes next token even if it is '--'
show('short -f consumes -- as value:', lambda: getopt.getopt(['-f', '--', 'pos'], 'f:'))

# Double dash normal use
show('normal -- terminator:', lambda: getopt.getopt(['-a', '--', '-b'], 'ab'))
```

| 实测精确行为 | 写法或语义 | 实测精确行为 |
|---|---|---|
| 短选项 spec 字符串 | 无参选项写字母如 `'ab'`，需参数选项字母后加冒号 `':'`（如 `'abc:'` 表示只有 c 需参数） | 短选项可捆绑连写；遇需参数短选项后，剩余串作为值（`-abcval` 得 c 值 `'val'`），剩余串为空则取下一个 argv token；无参选项的值都是空字符串 `''` |
| 短选项 `-f=x` 中的等号 | 短选项紧贴写法 | 短选项把紧贴后的所有字符原样当值，所以 `-f=x` 解析出的值是 **`'=x'`（包含字面等号）**；而长选项 `--f=x` 的值是 `'x'` |
| 长选项 spec 列表 | 如 `['version', 'file=']`（不带前导 `--`，需参选项名末尾加 `'='`） | 输出元组里的选项名统一带规范前缀 `'--'` 和**完整选项名**；`--file=x` 与 `--file x` 等价；`--file=` 明确给了空值得到 `''`，而裸 `--file` 缺参报错 |
| 长选项前缀缩写 | 用户只写长选项唯一前缀如 `--vers` 或 `--fil=x` | 唯一前缀可缩写，输出自动规范化为**完整名**（`'--version'`/`'--file'`）；多个长选项共享前缀且缩写不唯一时报 `GetoptError`（`not a unique prefix`）；**若输入恰好等于某完整长选项名则精确匹配优先**，即使另有以它为前缀的更长选项 |
| `GetoptError`（及别名 `getopt.error`） | 参数解析错误异常类 | `getopt.error is getopt.GetoptError` 为 True；`.opt` 属性保存**去掉前导短横线**的选项名（`'-z'` 对应 `'z'`、`'--file'` 对应 `'file'`）；`.msg` 与 `str(e)`、`e.args[0]` 相同 |
| `getopt.getopt`（标准模式） | POSIX 风格遇首个非选项停止 | 一旦遇到非选项参数立即停止解析，后续所有 token（包括 `-b` 形式的选项）原封不动放进剩余位置参数列表 |
| `getopt.gnu_getopt` | GNU 风格置换扫描选项 | 跳过位置参数继续向后找选项并解析，把非选项集中保留到剩余列表且保持它们之间的相对顺序；遇 `'--'` 仍正常停止解析 |
| 参数值消费优先级 | 当选项声明了需要参数时 | **下一个 token 即使是 `'--'` 或 `'-a'` 也会被当成选项的值吞掉**（如 `-f --` 得到值 `'--'` 而不再充当选项终止符） |
| 返回结构与重复选项 | 返回 `(opts, rest)` 二元组 | 两者都是真实 `list`；重复出现的选项**全部保留并按输入顺序排列**（不去重不覆盖），因此直接 `dict(opts)` 会丢掉前面的重复项 |

## 实测场景：给脚本设计同时支持简短选项和严格参数检查的小 CLI，避免选项与位置参数解析歧义

标准库自带 `argparse` 功能更全，但如果你写一个几十行的工具脚本，或者需要精确复刻传统 Unix 命令「选项在前、位置参数在后」的习惯，`getopt` 非常轻。实战中想让参数解析既宽松又不坑用户，建议遵守四条：第一，**脚本内部优先读取完整规范选项名**（`getopt` 返回的长选项名已规范化为完整名），下游按 `'--file'` 键查找即可；第二，若不希望用户靠 `--ver` 缩写猜选项、或长选项之间容易撞前缀，自己先校验一次参数或文档写全名；第三，若脚本位置参数可能出现在选项之前（如 `tool run -v` 里 `'run'` 是子命令），明确想清楚应该用 `getopt`（首位置参数即停）还是 `gnu_getopt`（跨位置扫描）——`argparse` 子命令或 `argparse` 解析器更适合复杂子命令树；第四，**直接把重复选项列表转成 dict 前想清楚语义**：`--tag a --tag b` 转成 dict 只剩 `'b'`，多值选项应遍历 `opts` 累积成列表。下面完整基础脚本 10 项断言覆盖了短捆绑、长传参、`.opt` 无横线、flag 拒值、唯一/歧义前缀与精确优先、两种停止/重排模式、`--` 处理、短选项字面等号值。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import getopt


def run_go(args, short, longs=(), gnu=False):
    try:
        fn = getopt.gnu_getopt if gnu else getopt.getopt
        opts, rest = fn(args, short, list(longs))
        return ('ok', opts, rest)
    except Exception as e:
        return ('err', type(e).__name__, getattr(e, 'opt', None), getattr(e, 'msg', None))


def main():
    checks = {}

    checks['short_option_bundling_attached_and_separate_arg_flag_value_empty_string_bool'] = (
        run_go(['-abcval'], 'abc:', []) == ('ok', [('-a', ''), ('-b', ''), ('-c', 'val')], [])
        and run_go(['-abc', 'val'], 'abc:', []) == ('ok', [('-a', ''), ('-b', ''), ('-c', 'val')], [])
    )

    checks['long_option_equals_and_space_argument_forms_canonical_opt_names_bool'] = (
        run_go(['--file=x.txt', '--mode', 'fast'], '', ['file=', 'mode='])
        == ('ok', [('--file', 'x.txt'), ('--mode', 'fast')], [])
    )

    r_z = run_go(['-z'], 'a', [])
    r_f = run_go(['-f'], 'f:', [])
    r_lf = run_go(['--file'], '', ['file='])
    checks['getopterror_opt_attribute_strips_leading_dashes_for_short_and_long_bool'] = (
        getopt.error is getopt.GetoptError
        and r_z[0] == 'err' and r_z[1] == 'GetoptError' and r_z[2] == 'z' and 'not recognized' in r_z[3]
        and r_f[0] == 'err' and r_f[2] == 'f' and 'requires argument' in r_f[3]
        and r_lf[0] == 'err' and r_lf[2] == 'file' and 'requires argument' in r_lf[3]
    )

    r_flag_val = run_go(['--flag=1'], '', ['flag'])
    checks['passing_equals_value_to_long_flag_rejected_with_opt_name_bool'] = (
        r_flag_val[0] == 'err' and r_flag_val[1] == 'GetoptError'
        and r_flag_val[2] == 'flag' and 'must not have an argument' in r_flag_val[3]
    )

    checks['unique_long_option_prefix_resolves_to_canonical_full_option_name_bool'] = (
        run_go(['--vers'], '', ['version', 'verbose', 'file=']) == ('ok', [('--version', '')], [])
    )

    r_amb = run_go(['--ver'], '', ['version', 'verbose'])
    checks['ambiguous_prefix_raises_unique_prefix_error_but_exact_match_wins_over_longer_sibling_bool'] = (
        r_amb[0] == 'err' and r_amb[2] == 'ver' and 'not a unique prefix' in r_amb[3]
        and run_go(['--version'], '', ['version', 'version2']) == ('ok', [('--version', '')], [])
    )

    checks['standard_getopt_stops_at_first_positional_argument_bool'] = (
        run_go(['-a', 'pos1', '-b', 'pos2'], 'ab', []) == ('ok', [('-a', '')], ['pos1', '-b', 'pos2'])
    )

    checks['gnu_getopt_permutes_options_past_positionals_and_keeps_positional_order_bool'] = (
        run_go(['-a', 'pos1', '-b', 'pos2'], 'ab', [], gnu=True) == ('ok', [('-a', ''), ('-b', '')], ['pos1', 'pos2'])
    )

    checks['double_dash_marker_removed_and_following_dash_args_kept_positional_in_both_modes_bool'] = (
        run_go(['-a', '--', '-b', 'pos'], 'ab') == ('ok', [('-a', '')], ['-b', 'pos'])
        and run_go(['-a', 'pos', '--', '-b'], 'ab', [], gnu=True) == ('ok', [('-a', '')], ['pos', '-b'])
        and run_go(['--'], 'ab') == ('ok', [], [])
    )

    checks['short_option_attached_equals_sign_is_part_of_value_unlike_long_option_bool'] = (
        run_go(['-f=x'], 'f:', []) == ('ok', [('-f', '=x')], [])
        and run_go(['--f=x'], '', ['f=']) == ('ok', [('--f', 'x')], [])
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
short_option_bundling_attached_and_separate_arg_flag_value_empty_string_bool=true
long_option_equals_and_space_argument_forms_canonical_opt_names_bool=true
getopterror_opt_attribute_strips_leading_dashes_for_short_and_long_bool=true
passing_equals_value_to_long_flag_rejected_with_opt_name_bool=true
unique_long_option_prefix_resolves_to_canonical_full_option_name_bool=true
ambiguous_prefix_raises_unique_prefix_error_but_exact_match_wins_over_longer_sibling_bool=true
standard_getopt_stops_at_first_positional_argument_bool=true
gnu_getopt_permutes_options_past_positionals_and_keeps_positional_order_bool=true
double_dash_marker_removed_and_following_dash_args_kept_positional_in_both_modes_bool=true
short_option_attached_equals_sign_is_part_of_value_unlike_long_option_bool=true
```

![Python getopt 实测：长选项前缀缩写与精确优先、GetoptError.opt 无横线、双横线被当参数吞掉与 GNU 重排差异 终端实测输出截图](/images/python-getopt-long-prefix-stop-output.png)

前三条明确基础解析形态与报错属性命名：短捆绑测试 `short_option_bundling_attached_and_separate_arg_flag_value_empty_string_bool=true` 证明 `-abcval` 与 `-abc val` 结果完全一致——`[('-a', ''), ('-b', ''), ('-c', 'val')]`，其中无参选项 `a`、`b` 的值都是**空字符串 `''`**（不是 `None`），带参短选项 `c` 拿到了紧贴或下一个 token 的 `'val'`。`long_option_equals_and_space_argument_forms_canonical_opt_names_bool=true` 显示 `--file=x.txt` 和 `--mode fast` 输出规范选项名 `('--file', 'x.txt')` 和 `('--mode', 'fast')`（长选项名不带输入里是否有等号的差异）。最容易踩的是 `getopterror_opt_attribute_strips_leading_dashes_for_short_and_long_bool=true`：对未知短选项 `'-z'`、缺参短选项 `'-f'`、缺参长选项 `'--file'` 分别报错时，`e.opt` 属性值精确为 `'z'`、`'f'`、`'file'`——**全都不带任何前导短横线**！如果你写错误恢复代码按 `if e.opt == '--file'` 判断会永远不匹配，应该用 `if e.opt == 'file'`（消息文本 `.msg` 里倒是带完整横线，如 `'option --file requires argument'`）。另外 `getopt.error` 与 `getopt.GetoptError` 是同一个类对象。

第 4~6 行讲透长选项前缀规则：`passing_equals_value_to_long_flag_rejected_with_opt_name_bool=true` 验证对声明为无参的长标志（spec 里写 `'flag'` 不带 `'='`）传 `'--flag=1'`，会抛 `GetoptError` 且 `.opt == 'flag'`、消息为 `'option --flag must not have an argument'`。`unique_long_option_prefix_resolves_to_canonical_full_option_name_bool=true` 确认长选项 `'version'` 与 `'verbose'` 并存时，唯一前缀 `'--vers'` 能匹配并输出**完整规范名** `[('--version', '')]`——下游代码只需处理 `'--version'`，不用管用户写的是缩写还是全名。`ambiguous_prefix_raises_unique_prefix_error_but_exact_match_wins_over_longer_sibling_bool=true` 则给出两条互补规则：`--ver` 同时是 `version` 和 `verbose` 的前缀时报错 `'option --ver not a unique prefix'`（`.opt` 为 `'ver'`）；但 `'--version'` 面对 `['version', 'version2']` 时**因为精确等于完整选项 `'version'` 而直接匹配成功**，不会被更长的 `'version2'` 搅成歧义报错。

第 7~10 行对比停止/重排、终止标记与短选项等号：`standard_getopt_stops_at_first_positional_argument_bool=true` 显示 `['-a', 'pos1', '-b', 'pos2']` 在 `getopt` 下只解析出 `'pos1'` 之前的 `('-a', '')`，剩余参数原样是 `['pos1', '-b', 'pos2']`（`pos1` 后面的 `-b` 根本没被当成选项解析）；而同一输入交给 `gnu_getopt`（`gnu_getopt_permutes_options_past_positionals_and_keeps_positional_order_bool=true`）会把 `-a` 和 `-b` **都**收进 opts，剩余位置参数收敛成 `['pos1', 'pos2']`——位置参数的先后顺序依然保留。`double_dash_marker_removed_and_following_dash_args_kept_positional_in_both_modes_bool`（对应键 `double_dash_marker_removed_and_following_dash_args_kept_positional_in_both_modes_bool=true`）确认独立的 `'--'` 标记在标准和 GNU 模式下都会被**消费移除**，并把其后参数保留为位置参数（如 `['-a', '--', '-b', 'pos']` 剩余 `['-b', 'pos']`）；GNU 模式下前面已有的 `'pos'` 也按顺序排在剩余首位得到 `['pos', '-b']`，空终止标记单独输入时得到 `([], [])`。最后 `short_option_attached_equals_sign_is_part_of_value_unlike_long_option_bool=true` 给出长短选项细微差别：`-f=x`（短选项）解析出的值精确是 **`'=x'`**（连等号一起作为紧贴字符收下），而长选项 `--f=x` 解析值是 `'x'`——脚本若把长选项习惯套到短选项 `-o=filename` 上，得到的文件名开头会多一个等号！

## 常见报错与排查对照

使用 `getopt` 解析命令行参数时最容易遇到的六个坑如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本支持 `--config` 和 `--confirm`，用户输入 `--conf` 时期望解析 config 结果报错 | `--conf` 同时是两个长选项的前缀，属于歧义缩写报 `not a unique prefix` | 文档和脚本调用写全完整选项名；如要杜绝前缀歧义，可在预检时拒绝非完整长选项或在代码层关闭依赖缩写 |
| 写 `-o=output.log` 传短选项值，程序打开文件名变成 `'=output.log'` 或报找不到文件 | 短选项参数是紧贴的所有剩余字符，不做 `=` 分隔识别（长选项才按 `=` 分隔） | 短选项写 `-ooutput.log` 或 `-o output.log`（分开传）；长选项写 `--output=output.log` 或 `--output output.log` |
| 用户执行 `tool -c --` 想少传一个参数让 shell 处理，结果 `c` 的值变成了 `'--'` | 带参选项把下一个 token 无条件当参数值消费，即使这个 token 是终止符 `--` | 对必填值参数检查空值/合法性（如值恰好等于 `'--'` 且不符合业务时给出明确报错），并用 `getopt.GetoptError` 捕获真正缺参 |
| 把 `getopt` 返回的 `opts` 直接 `dict(opts)` 转换后处理多次出现的 `-v` 或 `--tag` 选项，只剩最后一个 | `getopt` 忠实返回所有重复选项的列表元组，但 `dict` 键唯一会覆盖前值 | 多值选项遍历 `opts` 列表用 `if opt == '--tag': tags.append(val)` 收集；标志计数（如 `-vv`）用列表计数 |
| 命令格式习惯写 `mytool input.txt -f out`（位置参数在前、选项在后），用 `getopt.getopt` 后 `-f` 没被解析 | 标准 `getopt` 遇到首个非选项参数 `input.txt` 即停止解析 | 明确使用 `getopt.gnu_getopt` 支持选项后置，或者在文档中规定选项写在位置参数之前（或直接用 `argparse`） |
| 捕获 `GetoptError` 后检查 `e.opt` 拼写带横线导致自定义错误提示分支不生效 | `e.opt` 保存不含前导 `-` 的选项名 | 直接展示 `e.msg`（含完整选项形式）给用户看，或在代码匹配 `e.opt` 时用 `'file'`/`'f'` 形式 |

## 进阶验证：`--opt=` 空值、`-f` 吞终止符与 `-a`、捆绑中带参字符、重复选项列表与异常对象契约

进阶脚本专门压测容易写出边界 bug 的解析场景：显式空等号值与真缺参的区别、带参选项吞掉 `'--'` 哨兵和 `'-a'`/`'--flag'` 选项形式 token、捆绑中段的带参短选项截取剩余串、前缀缩写带等号规范化、重复选项顺序与 dict 转换信息丢失、空输入与纯位置参数的真实列表类型、首位置参数前后两种模式差异、交错重复长选项顺序，以及 `GetoptError` 的 `str`/`.msg`/`.args`/`getopt.error` 别名契约。

```python
import getopt


def go(args, short, longs=(), gnu=False):
    fn = getopt.gnu_getopt if gnu else getopt.getopt
    return fn(args, short, list(longs))


def err_obj(fn):
    try:
        fn()
        return None
    except getopt.GetoptError as e:
        return e


def main():
    checks = {}

    e_miss = err_obj(lambda: go(['--file'], '', ['file=']))
    checks['long_equals_explicit_empty_value_accepted_while_missing_value_raises_bool'] = (
        go(['--file='], '', ['file=']) == ([('--file', '')], [])
        and e_miss is not None and e_miss.opt == 'file' and 'requires argument' in e_miss.msg
    )

    checks['short_arg_option_consumes_double_dash_sentinel_token_as_value_bool'] = (
        go(['-f', '--', 'pos'], 'f:') == ([('-f', '--')], ['pos'])
    )

    o_s, r_s = go(['-f', '-a'], 'f:')
    o_l, r_l = go(['--file', '--flag'], '', ['file=', 'flag'])
    checks['dash_prefixed_next_token_consumed_as_value_for_short_and_long_arg_options_bool'] = (
        o_s == [('-f', '-a')] and r_s == [] and o_l == [('--file', '--flag')] and r_l == []
    )

    checks['short_bundle_middle_option_with_arg_consumes_rest_of_bundle_or_next_argv_bool'] = (
        go(['-abc'], 'ab:c') == ([('-a', ''), ('-b', 'c')], [])
        and go(['-ab', 'next'], 'ab:') == ([('-a', ''), ('-b', 'next')], [])
    )

    checks['long_prefix_abbreviation_with_equals_or_separate_value_canonicalizes_name_bool'] = (
        go(['--fil=x'], '', ['file=']) == ([('--file', 'x')], [])
        and go(['--fil', 'y'], '', ['file=']) == ([('--file', 'y')], [])
    )

    opts_rep, rest_rep = go(['-a', '-a', '--file', 'x', '--file=y'], 'a', ['file='])
    d_collapse = dict(opts_rep)
    checks['repeated_options_preserved_in_order_dict_conversion_loses_earlier_occurrences_bool'] = (
        opts_rep == [('-a', ''), ('-a', ''), ('--file', 'x'), ('--file', 'y')] and rest_rep == []
        and len(opts_rep) == 4 and len(d_collapse) == 2 and d_collapse['--file'] == 'y'
    )

    r_empty = go([], 'a')
    r_pos = go(['p1', 'p2'], 'a')
    r_gnu_pos = go(['p1', 'p2'], 'a', (), gnu=True)
    checks['empty_argv_and_positionals_only_return_real_list_objects_with_empty_opts_bool'] = (
        r_empty == ([], []) and type(r_empty[0]) is list and type(r_empty[1]) is list
        and r_pos == ([], ['p1', 'p2']) and r_gnu_pos == ([], ['p1', 'p2'])
        and r_pos[1] is not r_pos[0]
    )

    checks['leading_positional_before_any_option_standard_stops_immediately_gnu_scans_ahead_bool'] = (
        go(['posA', '-x', 'val', 'posB'], 'x:') == ([], ['posA', '-x', 'val', 'posB'])
        and go(['posA', '-x', 'val', 'posB'], 'x:', (), gnu=True) == ([('-x', 'val')], ['posA', 'posB'])
    )

    checks['long_flags_and_value_options_repeated_in_interleaved_order_bool'] = (
        go(['--verbose', '--out=a.txt', '--verbose', '--out', 'b.txt'], '', ['verbose', 'out='])
        == ([('--verbose', ''), ('--out', 'a.txt'), ('--verbose', ''), ('--out', 'b.txt')], [])
    )

    e_obj = err_obj(lambda: go(['--flag=1'], '', ['flag']))
    checks['getopterror_exception_contract_str_equals_msg_args_and_opt_alias_bool'] = (
        e_obj is not None and isinstance(e_obj, Exception) and isinstance(e_obj, getopt.GetoptError)
        and getopt.error is getopt.GetoptError
        and str(e_obj) == e_obj.msg and len(e_obj.args) > 0 and e_obj.args[0] == e_obj.msg
        and e_obj.opt == 'flag' and e_obj.msg == 'option --flag must not have an argument'
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
long_equals_explicit_empty_value_accepted_while_missing_value_raises_bool=true
short_arg_option_consumes_double_dash_sentinel_token_as_value_bool=true
dash_prefixed_next_token_consumed_as_value_for_short_and_long_arg_options_bool=true
short_bundle_middle_option_with_arg_consumes_rest_of_bundle_or_next_argv_bool=true
long_prefix_abbreviation_with_equals_or_separate_value_canonicalizes_name_bool=true
repeated_options_preserved_in_order_dict_conversion_loses_earlier_occurrences_bool=true
empty_argv_and_positionals_only_return_real_list_objects_with_empty_opts_bool=true
leading_positional_before_any_option_standard_stops_immediately_gnu_scans_ahead_bool=true
long_flags_and_value_options_repeated_in_interleaved_order_bool=true
getopterror_exception_contract_str_equals_msg_args_and_opt_alias_bool=true
```

前三条把「参数值消费」的优先级和边界测透：`long_equals_explicit_empty_value_accepted_while_missing_value_raises_bool=true` 区分了两种外观相似但结果完全不同的输入——`'--file='`（有等号但等号右侧为空）**合法通过**并返回值 `''`（调用者显式提供了空参数），而裸 `'--file'`（没有等号后面也没跟 token）抛 `GetoptError`（`.opt == 'file'`、`.msg` 含 `requires argument`）。对 `if value:` 写必填非空校验的程序要注意：`--file=` 解析本身不报错，空字符串检查需要业务自己加！`short_arg_option_consumes_double_dash_sentinel_token_as_value_bool=true` 和 `dash_prefixed_next_token_consumed_as_value_for_short_and_long_arg_options_bool=true` 证明参数消费优先于选项/终止符解释：短选项 `-f`（spec `'f:'`）后面紧跟 `'--'` 时，解析结果是 `opts` 得到 `[('-f', '--')]`、剩余只有 `['pos']`——`'--'` 被当成 `-f` 的参数吃掉了，没有触发终止标记语义！同样 `-f` 后面跟 `'-a'` 时结果只有 `[('-f', '-a')]`（`'-a'` 没有变成第二个选项 `-a`）；长选项 `'--file'` 后面跟 `'--flag'` 时也得到 `[('--file', '--flag')]` 而没有解析出 `flag` 标志。所以用户漏写选项值导致下一面选项被吞作参数值时，命令不会立刻报缺参错误，而是用错参数值继续执行——对文件路径类参数最好额外检查路径是否存在或是否以 `-` 开头。

第 4~6 条验证捆绑截取、前缀带参规范化和重复选项保留：`short_bundle_middle_option_with_arg_consumes_rest_of_bundle_or_next_argv_bool=true` 展示短选项捆绑遇到需参字符的规则——spec `'ab:c'` 下传 `'-abc'`，先解出 `'a'` 标志，接着 `'b'` 需要参数就把同一 token 剩下的 `'c'` 全拿来当值（输出 `[('-a', ''), ('-b', 'c')]`，`'c'` 不再被当选项）；而 spec `'ab:'` 下传 `'-ab' 'next'`，`b` 在同一 token 内已无剩余字符，就取下一个 argv token `'next'` 作为值。`long_prefix_abbreviation_with_equals_or_separate_value_canonicalizes_name_bool=true` 确认长选项前缀缩写搭配值参数同样工作且两种写法等价：`'--fil=x'` 和 `'--fil' 'y'` 都规范化为完整选项名（前者值 `'x'`、后者值 `'y'`），规范名都是 `'--file'`。`repeated_options_preserved_in_order_dict_conversion_loses_earlier_occurrences_bool=true` 用具体数据展示 `dict(opts)` 的隐患：输入产生 4 个选项元组 `[('-a', ''), ('-a', ''), ('--file', 'x'), ('--file', 'y')]`（顺序与输入完全一致），而 `dict(opts)` 后字典长度只剩 **2**（`'-a'` 值还是 `''`，`'--file'` 值被后一个 `'y'` 覆盖）——做多选参数处理务必遍历列表而不要图省事转 dict。

第 7~10 行覆盖空/纯位置输入、首位置差异、交错重复与异常对象契约：`empty_argv_and_positionals_only_return_real_list_objects_with_empty_opts_bool=true` 确认返回结构恒为二元组且两个成员都是 `type` 精确为 `list` 的真实列表——空 argv 得 `([], [])`，纯位置输入在标准和 GNU 模式下都返回 `([], ['p1', 'p2'])`，没有返回元组子类或生成器的差异。`leading_positional_before_any_option_standard_stops_immediately_gnu_scans_ahead_bool`（对应键 `leading_positional_before_any_option_standard_stops_immediately_gnu_scans_ahead_bool=true`）把首 token 就是位置参数的场景跑一遍：`['posA', '-x', 'val', 'posB']` 在标准 `getopt` 下选项列表为 **空 `[]`**（第一个 token 是 `posA` 就直接停止，后面所有内容原封不动当剩余参数）；在 `gnu_getopt` 下则扫描越过 `posA` 找到 `-x` 并消费 `'val'` 得到 `opts = [('-x', 'val')]`，剩余位置参数保留为 `['posA', 'posB']`。`long_flags_and_value_options_repeated_in_interleaved_order_bool=true` 验证多个长标志与长值选项交错重复出现时（如 `--verbose` 出现两次、`--out` 用 `=` 和空格两种方式各传一次值），输出元组列表按精确出现顺序排列。最后 `getopterror_exception_contract_str_equals_msg_args_and_opt_alias_bool`（对应键 `getopterror_exception_contract_str_equals_msg_args_and_opt_alias_bool=true`）核对异常对象的完整契约：`isinstance(e, Exception)` 和 `isinstance(e, getopt.GetoptError)` 均为 True，`getopt.error is getopt.GetoptError` 为 True，`str(e)` 与 `e.msg` 字符串完全相等，`e.args` 首元素也是 `.msg` 字符串，且 `.opt` 为去横线的 `'flag'`、`.msg` 精确等于 `'option --flag must not have an argument'`——写错误处理或快照断言时这些属性完全稳定可用。

## 注意事项与适用边界

- `getopt` 只做语法层面选项切分与参数配对，不检查参数值类型（如把字符串转成 int）、不检查必填选项是否出现、也不生成 usage 帮助文本——这些都要调用方自己写（或选用 `argparse`）。
- 长选项前缀缩写是 `getopt` 默认行为，如果你修改了 longopts 列表新增了一个共享前缀的长选项，原本能用的用户缩写可能突然变成歧义报错——对外稳定脚本建议文档和示例始终用完整长选项名。
- 使用 `gnu_getopt` 时要注意未知选项在遇到位置参数后依然会被当作选项报错（因为会跨位置参数扫描）；如果某个位置参数内容本身以 `-` 开头，必须用 `'--'` 显式终止选项解析。
- 环境编码下 Windows 中文路径参数由 Python 3.13 按 Unicode `sys.argv` 字符串传入，`getopt` 处理 `str` 列表无编码障碍；测试时传入构造好的 `list[str]` 即可完全离线复现。

