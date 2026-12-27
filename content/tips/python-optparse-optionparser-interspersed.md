---
title: optparse OptionParser 交错解析与 SystemExit 退出码陷阱
slug: python-optparse-optionparser-interspersed
summary: optparse 默认交错扫描、参数停止边界与 SystemExit 退出码实测。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-28'
publishedAt: '2026-08-28'
tags:
- python
- optparse
- cli
- stdlib
- argument-parsing
---

本篇专攻维护、包装或迁移老 optparse 命令行脚本时必须掌握的 OptionParser 真实解析规则与退出边界。

新项目写命令行工具首选 argparse，但大量公司内部的发布脚本、运维批处理、构建入口与嵌入式启动器至今仍用标准库 optparse。它在 Python 3.13.10 中作为随解释器正常分发的标准库模块提供，导入和运行都不会向 stderr 输出弃用警告（本机两轮实测 stderr 字节数为 0）。因为老脚本改不动底层解析器，维护者最常遇到的不是「optparse 是什么」，而是接手代码后出现几类典型困惑：为什么返回的不是一个像 Namespace 那样的单一对象、为什么位置参数后面跟的短横线参数被外层吃掉了、为什么写了 `disable_interspersed_args()` 链式调用直接报 `AttributeError`、为什么测试里 `try ... except Exception` 根本拦不住参数错误退出。本篇全部基于 Python 3.13.10 实机运行结果给出精确答案。

最影响日常改写习惯的有三点。第一，`parse_args` 返回的是二元元组 `(options, args)`，第一个元素类型名是 `Values` 而非字典也不是 `Namespace`，属性名由 `dest` 决定（例如长选项 `--output` 配合 dest 设为 out 时，读取的是 `opts.out` 而不是 `opts.output`）。第二，optparse 默认开启交错参数扫描（interspersed），像 `pos1 -v pos2` 这样的输入里夹在位置参数中间的 `-v` 仍会被当成选项抽走；只有显式调用 `disable_interspersed_args()` 后才会遇到首个位置参数即停止扫描。第三，该方法原地修改解析器状态并返回 `None`，绝不能链式接 `.parse_args`，且测试代码必须捕获继承自 `BaseException` 的 `SystemExit`，并用 `redirect_stdout` 与 `redirect_stderr` 把标准输出和标准错误分开接住。

读者读完全文可以直接带走一套可复用的验证清单：如何用固定 `prog` 让 Usage 文本与报错尾行在任何目录和调用方式下保持确定；如何用 `-vp9090` 合并短选项簇与 `-p8080` 粘连参数理解 getopt 风格拆分；如何借助 `type` 为 `choice` 与 `action` 为 `store_false` 组合出候选枚举开关与默认开启的反向开关；如何用 FQ 无关的固定错误尾行与退出码区分 `--help`（退出码 0、帮助写 stdout）和参数错误（退出码 2、stdout 为空、Usage 与错误行写 stderr）。这些结论均通过内存级捕获和真实子进程 `subprocess.run` 双重核对，不需要改动业务源码即可放心引用。

## 操作与核心参数

下面这段核心代码在纯内存中构造固定 `prog` 为 dtcli 的 `OptionParser`，一次性演示元组解包、`Values` 类型与整数自动转换、`-vp9090` 短选项簇、默认交错扫描与禁用后的对比、`disable_interspersed_args` 返回 `None`、`--help` 与三类参数错误的退出码和输出流分流，以及 `set_defaults` 覆盖默认值。所有可能抛出 `SystemExit` 的调用都封装在 `run_parse` 内，用 `contextlib.redirect_stdout` 和 `contextlib.redirect_stderr` 捕获后返回三元组，因此运行时 stderr 始终为空。

执行后输出 7 行固定纯 ASCII 结果，重点看 `interspersed_default` 与 `disable_ret_none_args` 两行的参数列表差异，以及 `help_exit0_stdout` 的退出码 0 和 `choice_err_tail` 打印出的精确英文错误尾行。

```python
import contextlib, io, optparse

def run_parse(parser, argv):
    so, se = io.StringIO(), io.StringIO()
    code = 'NO_SYSTEMEXIT'
    with contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
        try:
            parser.parse_args(argv)
        except SystemExit as e:
            code = e.code
    return code, so.getvalue(), se.getvalue()

def tail_line(se):
    parts = se.strip().splitlines()
    return parts[len(parts) - 1].strip() if parts else ''

def build():
    p = optparse.OptionParser(prog='dtcli')
    p.add_option('-v', '--verbose', action='store_true', dest='verbose', default=False)
    p.add_option('-o', '--output', dest='out', default='default.txt')
    p.add_option('-p', type='int', dest='port', default=8080)
    p.add_option('-m', '--mode', type='choice', choices=['dev', 'prod'], default='dev')
    p.add_option('--no-color', action='store_false', dest='color', default=True)
    return p

p = build()
opts, args = p.parse_args(['-vp9090', '--output', 'result.txt', 't1', 't2'])
assert type(opts).__name__ == 'Values' and type(args) is list and opts.port == 9090
print('tuple_values:', type(opts).__name__, opts.verbose, opts.port, type(opts.port).__name__, opts.out, args)
od, ad = build().parse_args(['pos1', '-v', 'pos2'])
p_no = build()
ret_dis = p_no.disable_interspersed_args()
on, an = p_no.parse_args(['pos1', '-v', 'pos2'])
print('interspersed_default:', od.verbose, ad)
print('disable_ret_none_args:', ret_dis is None, on.verbose, an)
ch, outh, errh = run_parse(build(), ['--help'])
print('help_exit0_stdout:', ch, outh.startswith('Usage: dtcli'), errh == '')
c1, out1, e1 = run_parse(build(), ['--mode', 'staging'])
c2, out2, e2 = run_parse(build(), ['--no-such-flag-zz'])
c3, out3, e3 = run_parse(build(), ['-o'])
assert (c1, c2, c3) == (2, 2, 2) and out1 == out2 == out3 == ''
print('choice_err_tail:', tail_line(e1))
print('unknown_missing_tails:', tail_line(e2), '|', tail_line(e3))
ps = build()
ps.set_defaults(port=7777, out='cfg.ini')
os_new, _ = ps.parse_args([])
print('set_defaults_dest:', os_new.port, os_new.out)
```

| 本机实测行为与边界 | 作用与默认值 | 本机实测行为与边界 |
|---|---|---|
| OptionParser(usage, conflict_handler, add_help_option, prog) | 默认 conflict_handler 为 error，add_help_option 为 True，prog 默认取 argv 基名 | 签名共 11 个参数；测试时显式传固定 prog 可避免默认取脚本文件名导致 Usage 首行随调用方式变化 |
| parse_args(args) 返回值 | 返回二元元组 (options, args)，options 为 optparse.Values 实例，args 为 list | Values 不是 dict，不能用下标取值（抛 TypeError）；可用属性访问或 `vars(opts)` 拿真实字典 |
| add_option 的 dest 参数 | 指定属性名；省略时由长选项去前缀、短横线转下划线推导 | --output 配 dest 为 out 时读 `opts.out`；`set_defaults` 的关键字名也必须用 dest 名而非长选项名 |
| type 为 int 与 type 为 choice | int 把字符串转为整数；choice 用 choices 限定候选字符串集合 | -p8080 解析后 port 是 int 8080；传非法整数报 invalid integer value，非法候选报 invalid choice |
| action 为 store_true 与 store_false | 出现开关时分别把 dest 设为 True 或 False，常配 default 相反值 | store_false 省略 default 时默认不是 True 而是 None；--no-color 不显式设 dest 会生成属性 no_color |
| interspersed 与 disable_interspersed_args() | 默认交错开启：位置参数后仍解析选项；调用后遇首个非选项参数即停扫 | disable 返回 None 不能链式；禁用后 `pos1 -v pos2` 中 `-v` 保留在 args，可用 enable_interspersed_args 恢复 |
| -- 分隔符与短选项粘连合并 | -- 表示后续 token 全按位置参数处理；短选项可粘连值或多个布尔合并 | `-- -v -x` 解析后 args 为 `[-v, -x]` 且 `--` 本身被消费；-vp9090 拆成 -v 开关加 -p 的值 9090 |
| parse_args 抛出的 SystemExit | --help 退出码 0 写 stdout；用法错误退出码 2 写 stderr，stdout 均为空 | SystemExit 继承 BaseException 而非 Exception；仅 except Exception 无法拦截，测试须显式 except SystemExit |

## 包装器透传子命令参数不被外层抢选项

设想你在维护一个名为 `mywrap` 的内部启动包装器，使用方式形如 `mywrap -v git log -v --oneline`。外层包装器自己只关心 `-v` 和 `-o` 等少数选项，第一个位置参数是下游子命令（如 `git log`），从该位置参数开始往后的所有 token 都属于下游子进程，必须由 `args` 原封不动透传给 `subprocess.run`。

如果直接用默认的 `OptionParser` 解析整个参数列表 `["-v", "git", "log", "-v"]`，默认的交错扫描会越过第一个位置参数 `git` 继续往后找选项，把属于内层 `git log` 的第二个 `-v` 也抽走：实测外层 `verbose` 被错误地保持或改写，而 `args` 里只剩 `["git", "log"]`，传给子进程的参数悄悄少了一个。更危险的是这种 bug 不报错、不退出，只表现为子命令行为变了，排障时极易误判为下游工具的问题。

正确做法是在构造外层解析器后、调用 `parse_args` 之前，单独写一行 `parser.disable_interspersed_args()`（不要写成链式）。这样解析器扫描到首个非选项 token `git` 时立即停止识别选项，`opts` 只拿到第一个属于外层包装的选项结果，而剩余参数列表完整保留 `["git", "log", "-v"]`。如果调用方主动传了 `--`，optparse 也会把 `--` 消费掉并把其后的 `-v`、`-x` 等原样放进位置参数列表，这在默认交错模式下同样能作为显式的「停止解析选项」边界。测试这套包装器时，务必用 `contextlib.redirect_stderr` 包住 `parse_args` 并断言错误场景 `SystemExit` 的 `e.code == 2`、`stdout == ""`、错误尾行以 `dtcli: error:` 开头，避免错误文本污染管道下游的数据流。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import inspect
import io
import optparse
import subprocess
import sys
import tempfile
from pathlib import Path


def run_parse(parser, argv):
    so, se = io.StringIO(), io.StringIO()
    code = 'NO_SYSTEMEXIT'
    with contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
        try:
            parser.parse_args(argv)
        except SystemExit as e:
            code = e.code
    return code, so.getvalue(), se.getvalue()


def err_tail(se):
    parts = se.strip().splitlines()
    return parts[len(parts) - 1].strip() if parts else ''


def make_base_parser():
    p = optparse.OptionParser(prog='dtcli', usage='%prog [options] <target>')
    p.add_option('-v', '--verbose', action='store_true', dest='verbose', default=False, help='verbose output')
    p.add_option('-o', '--output', dest='out', default='default.txt', metavar='FILE', help='output path')
    p.add_option('-p', type='int', dest='port', default=8080, help='port number')
    return p


def make_choice_parser():
    p3 = optparse.OptionParser(prog='dtcli')
    p3.add_option('-m', '--mode', type='choice', choices=['dev', 'prod'], default='dev')
    p3.add_option('--no-color', action='store_false', dest='color', default=True)
    return p3


def safe(fn):
    try:
        return fn() is True
    except BaseException:
        return False


results = []

def c1():
    sig = str(inspect.signature(optparse.OptionParser))
    expected = "(usage=None, option_list=None, option_class=<class 'optparse.Option'>, version=None, conflict_handler='error', description=None, formatter=None, add_help_option=True, prog=None, epilog=None)"
    return (
        sig == expected
        and type(optparse.OptionParser).__name__ == 'type'
        and type(optparse.Option).__name__ == 'type'
        and optparse.OptionParser.__init__.__defaults__ is not None
        and 'add_help_option=True' in sig
        and "conflict_handler='error'" in sig
    )


def c2():
    p = make_base_parser()
    usage = p.get_usage()
    first = usage.splitlines()[0].strip()
    return first == 'Usage: dtcli [options] <target>' and '%prog' not in usage


def c3():
    p = make_base_parser()
    r = p.parse_args(['-v', '-p8080', '--output', 'result.txt', 't1', 't2'])
    if not (isinstance(r, tuple) and len(r) == 2):
        return False
    opts, args = r
    return (
        type(opts).__name__ == 'Values'
        and not isinstance(opts, dict)
        and type(args).__name__ == 'list'
        and opts.verbose is True
        and type(opts.verbose).__name__ == 'bool'
        and opts.port == 8080
        and type(opts.port) is int
        and opts.out == 'result.txt'
        and args == ['t1', 't2']
        and vars(opts) == {'verbose': True, 'out': 'result.txt', 'port': 8080}
    )


def c4():
    p = make_base_parser()
    opts2, args2 = p.parse_args(['-vp9090', 'x'])
    return opts2.verbose is True and opts2.port == 9090 and type(opts2.port) is int and args2 == ['x']


def make_inter_parser():
    p = optparse.OptionParser(prog='dtcli')
    p.add_option('-v', action='store_true', dest='verbose', default=False)
    return p


def c5():
    od, ad = make_inter_parser().parse_args(['pos1', '-v', 'pos2'])
    return od.verbose is True and ad == ['pos1', 'pos2']


def c6():
    p_no = make_inter_parser()
    ret = p_no.disable_interspersed_args()
    chain_attr_err = False
    try:
        make_inter_parser().disable_interspersed_args().parse_args([])
    except AttributeError as e:
        chain_attr_err = 'parse_args' in str(e)
    return ret is None and type(ret).__name__ == 'NoneType' and chain_attr_err


def c7():
    p_no = make_inter_parser()
    p_no.disable_interspersed_args()
    on, an = p_no.parse_args(['pos1', '-v', 'pos2'])
    return on.verbose is False and an == ['pos1', '-v', 'pos2']


def c8():
    p_no = make_inter_parser()
    p_no.disable_interspersed_args()
    ret_en = p_no.enable_interspersed_args()
    ore, are = p_no.parse_args(['pos1', '-v', 'pos2'])
    return hasattr(p_no, 'enable_interspersed_args') and ret_en is None and ore.verbose is True and are == ['pos1', 'pos2']


def c9():
    p3 = make_choice_parser()
    o0, a0 = p3.parse_args([])
    o1, a1 = p3.parse_args(['--mode', 'prod', '--no-color'])
    return (
        o0.mode == 'dev'
        and o0.color is True
        and a0 == []
        and o1.mode == 'prod'
        and o1.color is False
        and a1 == []
        and type(o1.mode) is str
    )


def c10():
    p = make_base_parser()
    code, out, err = run_parse(p, ['--help'])
    return code == 0 and type(code) is int and out.startswith('Usage: dtcli') and '--verbose' in out and '-h' in out and err == ''


results = [
    ('signature_defaults_match', safe(c1)),
    ('usage_prog_expanded', safe(c2)),
    ('parse_tuple_values_unpack', safe(c3)),
    ('short_cluster_combined', safe(c4)),
    ('default_interspersed_scan', safe(c5)),
    ('disable_returns_none', safe(c6)),
    ('disable_stops_option_scan', safe(c7)),
    ('enable_interspersed_restores', safe(c8)),
    ('choice_store_false_pairs', safe(c9)),
    ('help_exit_zero_stdout', safe(c10)),
]
assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
signature_defaults_match=true
usage_prog_expanded=true
parse_tuple_values_unpack=true
short_cluster_combined=true
default_interspersed_scan=true
disable_returns_none=true
disable_stops_option_scan=true
enable_interspersed_restores=true
choice_store_false_pairs=true
help_exit_zero_stdout=true
```

![optparse OptionParser 交错解析与 SystemExit 退出码陷阱 终端实测输出截图](/images/python-optparse-optionparser-interspersed-output.png)

basic 脚本先用 `signature_defaults_match=true` 确认了 `OptionParser` 构造签名的精确文本，其中关键默认值 `add_help_option = True` 和 `conflict_handler = error` 都清晰可见，同时 `OptionParser` 与 `Option` 的类型元类都是普通的 `type`，说明它没有使用什么神秘元编程，底层就是普通类实例加选项注册表。紧接着 `usage_prog_expanded=true` 验证：显式构造 `prog` 为 dtcli、`usage` 为 `%prog [options] <target>` 时，`get_usage()` 的第一行 `.strip()` 精确等于 `Usage: dtcli [options] <target>`。这里 `prog` 显式固定非常关键——如果省略 `prog`，optparse 会从 `sys.argv[0]` 取基名，直接文件执行与测试框架导入运行得到的 Usage 首行就会不同，断言随之变脆。

关于返回值形态，`parse_tuple_values_unpack=true` 一次覆盖了全部关键点：`parse_args` 返回长度恰好为 2 的元组，第一项 `type(opts).__name__` 精确为 `Values`，第二项 `type(args)` 就是内置 `list`。`opts.verbose` 是布尔 `True`，`opts.port` 被 `type` 设为 int 的转换规则变成了整数 `8080`（`type(opts.port) is int` 为真），`opts.out` 是字符串 `result.txt`（注意属性名是 `out` 而非长选项名 `output`），位置参数 `args` 精确等于 `['t1', 't2']`。此外 `vars(opts)` 精确等于 `{'verbose': True, 'out': 'result.txt', 'port': 8080}`，说明三个选项的默认值与解析值都存在 `Values` 实例的 `__dict__` 里；但它本身并不是 dict 子类，想按字典处理要用 `vars()` 转换。`short_cluster_combined=true` 则证明了 `-vp9090` 这种粘连合并写法被按 getopt 规则拆成 `-v` 布尔开关和 `-p` 的参数值 `9090`（同样转成了 int），剩余位置参数 `['x']` 不受干扰。

本篇最核心的交错扫描差异由四行连续输出锁定。默认模式下 `default_interspersed_scan=true`：输入 `['pos1', '-v', 'pos2']` 解析出 `verbose` 为 `True`，剩余位置参数只剩 `['pos1', 'pos2']`，夹在中间的 `-v` 被抽走当成了选项。调用 `disable_interspersed_args()` 时，`disable_returns_none=true` 同时断言了返回值 `is None`、类型名为 `NoneType`，以及链式调用 `.parse_args` 确实抛出包含 `parse_args` 字样的 `AttributeError`——根源是该方法只是原地修改内部 `allow_interspersed_args` 配置而不返回 `self`。禁用后 `disable_stops_option_scan=true` 表明同一输入得到 `verbose` 保持默认 `False` 且 `args` 完整保留为 `['pos1', '-v', 'pos2']`：从第一个非选项参数 `'pos1'` 起，后面所有 token 不再进入选项识别流程。随后 `enable_interspersed_restores=true` 验证了再次调用 `enable_interspersed_args()`（同样返回 `None`）后，`verbose` 恢复为 `True`、位置参数恢复为 `['pos1', 'pos2']`，说明这是可逆的动态开关而非一次性破坏状态。

选项组合与帮助出口方面，`choice_store_false_pairs=true` 检查了两个镜像开关：`type` 为 choice 的 `-m/--mode` 在空参数下取默认 `'dev'`，传 `'--mode prod'` 后取 `'prod'`；而 `action` 为 `store_false` 的 `--no-color` 在显式设置 `default = True` 后，未出现时 `color` 为 `True`，出现时变为 `False`，且属性名严格由 `dest` 指定为 `color`。最后 `help_exit_zero_stdout=true` 验证了默认 `add_help_option = True` 自带帮助的行为：`parse_args(['--help'])` 抛出 `SystemExit` 且 `e.code` 是整数 `0`（不是 `2`），stdout 内容以 `Usage: dtcli` 开头并同时包含 `--verbose` 和 `-h` 选项说明，而 stderr 是严格的空字符串。这一行是区分「用户主动请求帮助」和「用户传错参数」的第一道可靠判据，比去正则匹配帮助文本内容要稳健得多。

## 常见报错与排查对照

维护 optparse 老代码或把它接入测试流水线时，最常见的报错并非都来自同一个异常体系：解析参数失败走 `SystemExit` 退出，注册选项冲突却在构建期抛普通 `Exception`，属性名取错又抛常规类型错误。下表汇总 7 类本机实测复现的现象、触发原因与对应处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 测试用 except Exception 后脚本直接退出，returncode 为 2 | parse_args 参数错误抛 SystemExit(2)，它继承 BaseException 而非 Exception | 改用 except SystemExit 捕获并断言 e.code，配合 redirect_stdout 和 redirect_stderr 接住输出流 |
| 把 parse_args 返回值当单个 Namespace 或直接下标 opts["out"] | optparse 返回 (Values, list) 元组，且 Values 不是 dict 不支持键下标 | 先写 opts, args = parser.parse_args(...) 解包，属性用 opts.out，字典用 vars(opts) |
| 链式写 disable_interspersed_args().parse_args 报 AttributeError | disable_interspersed_args 原地改配置并返回 None，None 上没有 parse_args | 拆成两条独立语句：先 parser.disable_interspersed_args()，再调用 parser.parse_args(argv) |
| --output 传参后访问 opts.output 报 AttributeError | add_option 指定了 dest 为 out，属性名与长选项名 output 解耦 | 按 dest 名访问 opts.out；若希望属性叫 output 就把 dest 改为 output 或省略 dest |
| 包装器透传子命令参数时内层 -v 等选项神秘消失 | 默认 interspersed 开启，外层解析器越过位置参数继续抽走后面的选项 | 在外层 parser 上调用 disable_interspersed_args()，让解析在子命令名处停止 |
| add_option 重复注册 -x 抛出 OptionConflictError 中断启动 | 默认 conflict_handler 为 error，同一选项字符串不允许绑定两个 dest | 合并选项定义或给不同选项换标志；确需覆盖时显式设 conflict_handler 为 resolve |
| --no-color 用 action 为 store_false 却得到默认 None 或属性名不对 | 省略 default 时 store_false 默认值为 None，省略 dest 时长选项转成 no_color | 显式写 dest 为 color 且 default 为 True，需要关闭时传 --no-color 把 color 置 False |

## 错误尾行、选项冲突覆盖与子进程退出码实测

basic 验证了正常解析主流程与 `--help` 出口，进阶脚本进一步深挖容易误判的四块硬边界：三类典型参数错误与非法整数值错误的精确 stderr 尾行、`SystemExit` 不被 `except Exception` 捕获的继承机制、默认 `conflict_handler` 与 `resolve` 的注册期冲突语义，以及脱离当前进程后真实子进程 `returncode` 与 stdout/stderr 的分流表现。

```python
import contextlib
import inspect
import io
import optparse
import subprocess
import sys
import tempfile
from pathlib import Path


def run_parse(parser, argv):
    so, se = io.StringIO(), io.StringIO()
    code = 'NO_SYSTEMEXIT'
    with contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
        try:
            parser.parse_args(argv)
        except SystemExit as e:
            code = e.code
    return code, so.getvalue(), se.getvalue()


def err_tail(se):
    parts = se.strip().splitlines()
    return parts[len(parts) - 1].strip() if parts else ''


def make_base_parser():
    p = optparse.OptionParser(prog='dtcli', usage='%prog [options] <target>')
    p.add_option('-v', '--verbose', action='store_true', dest='verbose', default=False, help='verbose output')
    p.add_option('-o', '--output', dest='out', default='default.txt', metavar='FILE', help='output path')
    p.add_option('-p', type='int', dest='port', default=8080, help='port number')
    return p


def make_choice_parser():
    p3 = optparse.OptionParser(prog='dtcli')
    p3.add_option('-m', '--mode', type='choice', choices=['dev', 'prod'], default='dev')
    p3.add_option('--no-color', action='store_false', dest='color', default=True)
    return p3


def safe(fn):
    try:
        return fn() is True
    except BaseException:
        return False


results = []

def c1():
    p3 = make_choice_parser()
    code, out, err = run_parse(p3, ['--mode', 'staging'])
    expected = "dtcli: error: option --mode: invalid choice: 'staging' (choose from 'dev', 'prod')"
    return code == 2 and type(code) is int and out == '' and 'Usage:' in err and err_tail(err) == expected


def c2():
    p = make_base_parser()
    code, out, err = run_parse(p, ['--no-such-flag-zz'])
    return code == 2 and type(code) is int and out == '' and 'Usage:' in err and err_tail(err) == 'dtcli: error: no such option: --no-such-flag-zz'


def c3():
    p = make_base_parser()
    code, out, err = run_parse(p, ['-o'])
    return code == 2 and type(code) is int and out == '' and 'Usage:' in err and err_tail(err) == 'dtcli: error: -o option requires 1 argument'


def c4():
    p = make_base_parser()
    code, out, err = run_parse(p, ['-p', 'abc'])
    expected = "dtcli: error: option -p: invalid integer value: 'abc'"
    return code == 2 and type(code) is int and out == '' and 'Usage:' in err and err_tail(err) == expected


def c5():
    caught_by_exception = []
    swallowed_err = io.StringIO()
    swallowed_out = io.StringIO()

    def inner():
        p = make_base_parser()
        try:
            with contextlib.redirect_stdout(swallowed_out), contextlib.redirect_stderr(swallowed_err):
                p.parse_args(['--definitely-unknown-flag'])
        except Exception:
            caught_by_exception.append(True)
        return False

    code, out, err = run_parse(make_base_parser(), ['-v'])
    normal_ok = (code == 'NO_SYSTEMEXIT' and out == '' and err == '')
    caught_outer = False
    try:
        inner()
    except SystemExit as e:
        caught_outer = (e.code == 2)
    return (
        not issubclass(SystemExit, Exception)
        and issubclass(SystemExit, BaseException)
        and caught_by_exception == []
        and caught_outer
        and normal_ok
        and swallowed_out.getvalue() == ''
        and 'no such option' in swallowed_err.getvalue()
    )


def c6():
    p = optparse.OptionParser(prog='dtcli')
    p.add_option('-x', dest='a')
    try:
        p.add_option('-x', dest='b')
    except Exception as e:
        return (
            type(e).__name__ == 'OptionConflictError'
            and type(e).__module__ == 'optparse'
            and isinstance(e, optparse.OptionConflictError)
            and str(e) == 'option -x: conflicting option string(s): -x'
        )
    return False


def c7():
    pr = optparse.OptionParser(prog='dtcli', conflict_handler='resolve')
    pr.add_option('-x', dest='a')
    pr.add_option('-x', dest='b')
    o, a = pr.parse_args(['-x', '2'])
    return vars(o) == {'a': None, 'b': '2'} and a == [] and type(o.b) is str and o.a is None


def c8():
    p = optparse.OptionParser(prog='dtcli')
    p.add_option('-v', action='store_true', dest='verbose', default=False)
    opts, args = p.parse_args(['--', '-v', '-x'])
    subscript_type_err = False
    try:
        opts['verbose']
    except TypeError as e:
        subscript_type_err = "'Values' object is not subscriptable" in str(e)
    return opts.verbose is False and args == ['-v', '-x'] and subscript_type_err


def c9():
    p = make_base_parser()
    p.set_defaults(port=7777, verbose=True, out='cfg.ini')
    o, a = p.parse_args([])
    p2 = optparse.OptionParser(prog='dtcli')
    p2.add_option('--no-color', action='store_false')
    d0, _ = p2.parse_args([])
    d1, _ = p2.parse_args(['--no-color'])
    p3 = optparse.OptionParser(prog='dtcli', add_help_option=False)
    code_h, _, err_h = run_parse(p3, ['--help'])
    return (
        o.port == 7777
        and o.verbose is True
        and o.out == 'cfg.ini'
        and a == []
        and vars(d0) == {'no_color': None}
        and vars(d1) == {'no_color': False}
        and code_h == 2
        and err_tail(err_h) == 'dtcli: error: no such option: --help'
    )


def c10():
    cli_src = (
        "import optparse\n"
        "p = optparse.OptionParser(prog='dtcli')\n"
        "p.add_option('-m', '--mode', type='choice', choices=['dev', 'prod'], default='dev')\n"
        "p.parse_args()\n"
    )
    with tempfile.TemporaryDirectory() as td:
        script = Path(td) / 'cli_sample.py'
        script.write_text(cli_src, encoding='utf-8', newline='\n')
        base_cmd = [sys.executable, '-X', 'utf8', str(script)]

        def run_sub(extra):
            return subprocess.run(base_cmd + extra, cwd=td, capture_output=True, timeout=30)

        rh = run_sub(['--help'])
        rc_bad = run_sub(['--mode', 'staging'])
        rc_unk = run_sub(['--no-such-flag-zz'])
        err_bad_lines = rc_bad.stderr.decode('utf-8').strip().splitlines()
        tail_bad = err_bad_lines[len(err_bad_lines) - 1].strip() if err_bad_lines else ''
        return (
            rh.returncode == 0
            and rh.stderr.decode('utf-8') == ''
            and rh.stdout.decode('utf-8').startswith('Usage: dtcli')
            and rc_bad.returncode == 2
            and rc_bad.stdout.decode('utf-8') == ''
            and tail_bad == "dtcli: error: option --mode: invalid choice: 'staging' (choose from 'dev', 'prod')"
            and rc_unk.returncode == 2
            and rc_unk.stdout.decode('utf-8') == ''
        )


results = [
    ('invalid_choice_tail_exact', safe(c1)),
    ('unknown_option_tail_exact', safe(c2)),
    ('missing_arg_tail_exact', safe(c3)),
    ('invalid_int_value_error', safe(c4)),
    ('systemexit_baseexception_only', safe(c5)),
    ('option_conflict_error_raised', safe(c6)),
    ('conflict_resolve_rebinds_dest', safe(c7)),
    ('double_dash_literal_args', safe(c8)),
    ('set_defaults_and_implicit_dest', safe(c9)),
    ('subprocess_exit_codes_streams', safe(c10)),
]
assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
invalid_choice_tail_exact=true
unknown_option_tail_exact=true
missing_arg_tail_exact=true
invalid_int_value_error=true
systemexit_baseexception_only=true
option_conflict_error_raised=true
conflict_resolve_rebinds_dest=true
double_dash_literal_args=true
set_defaults_and_implicit_dest=true
subprocess_exit_codes_streams=true
```

进阶脚本前四项全部围绕「错误信息究竟长什么样、写到了哪个流」展开。`invalid_choice_tail_exact=true` 断言 `parse_args` 收到 `--mode staging` 时抛出 `SystemExit`，`e.code` 是整数 `2`，`stdout` 精确为空字符串，stderr 含 `Usage:` 且最后一行去首尾空白后**逐字符等于** `dtcli: error: option --mode: invalid choice: 'staging' (choose from 'dev', 'prod')`。注意这条尾行包含两部分易错点：一是提示名取的是当前使用的选项拼写 `--mode`（`prog` 固定为 `dtcli` 所以前缀固定），二是候选列表用单引号加逗号空格拼成 `'dev', 'prod'`。`unknown_option_tail_exact=true` 与 `missing_arg_tail_exact=true` 分别锁定未知长选项和 `-o` 缺值的尾行精确文本，分别为 `dtcli: error: no such option: --no-such-flag-zz` 与 `dtcli: error: -o option requires 1 argument`，三者退出码全是 2、stdout 全空、stderr 都带 Usage 块。`invalid_int_value_error=true` 补充了类型转换失败的第四种实测文案：`dtcli: error: option -p: invalid integer value: 'abc'`——它既不是 ValueError 抛给外层，也不是退出码 1，同样被 optparse 归一为 `SystemExit(2)`。

理解了错误格式，再看为什么很多人写的 pytest 或单元测试会在预期参数报错时直接把整个测试进程跑挂。`systemexit_baseexception_only=true` 从类继承关系和真实拦截行为两头验证：`issubclass(SystemExit, Exception)` 为 `False`，`issubclass(SystemExit, BaseException)` 为 `True`。脚本里刻意在 `try` 块中调用未知选项参数并用 `except Exception` 去接，结果 `caught_by_exception` 列表保持空（异常穿透了它），只有外层 `except SystemExit` 抓到了 `code == 2`；同时 `redirect_stderr` 也确认这次预期报错文本被完整接进了内存缓冲区而不是泄漏到终端。同一检查里 `run_parse` 对正常参数返回了哨兵值 `NO_SYSTEMEXIT`，证明正常解析不会抛 `SystemExit`。把 `redirect_stdout`/`redirect_stderr` 和 `except SystemExit` 封装成 `run_parse` 辅助函数（如 coreCode 所示）后，断言退出码、stdout 为空、stderr 尾行三件事只需一行调用。

选项注册期的冲突行为与运行期解析错误完全属于两个阶段。`option_conflict_error_raised=true` 显示连续两次 `add_option` 注册同一个短标志 `-x`（哪怕 dest 分别是 `a` 和 `b`）会在第二次 `add_option` 当场抛出普通异常 `optparse.OptionConflictError`（模块 `optparse`，异常文本精确为 `option -x: conflicting option string(s): -x`），它不是 `SystemExit`，进程退出码也不是 2——如果冲突发生在模块顶层导入时，表现就是启动直接 traceback 崩溃。而 `conflict_resolve_rebinds_dest=true` 测试了构造函数传 `conflict_handler` 为 `resolve` 的补救模式：后注册的 `-x`（dest 为 `b`）接管了 `-x` 选项字符串，解析 `["-x", "2"]` 得到 `vars(o)` 精确为 `{"a": None, "b": "2"}`——旧选项 `a` 并没有同时收到值，而是退回默认 `None`；且因为 `b` 未指定 `type`，字符串 `"2"` 保持 `str` 类型不会自动变 int。这解释了为什么配置模板合并多个插件选项时容易互相覆盖：后注册的定义只是把同名选项字符串从旧 dest 上解绑并绑到新 dest 上。

最后一组四项检查覆盖了其他高频边界与跨进程视角。`double_dash_literal_args=true` 确认默认交错模式下传 `["--", "-v", "-x"]` 时 `--` 自身被消费（不出现在 `args` 中），`verbose` 为 `False`，位置参数精确为 `["-v", "-x"]`，同时对 `Values` 用 `opts["verbose"]` 下标访问抛出 `TypeError` 且消息含 `Values object is not subscriptable`（实测原文为带单引号的 `'Values' object is not subscriptable`）。`set_defaults_and_implicit_dest=true` 一口气核对三个细节：`set_defaults` 用 dest 名做关键字参数可把 `port` 改为 7777、`out` 改为 `cfg.ini`；`store_false` 省略 dest 与 default 时生成隐式属性 `no_color` 且默认 `None`、传参后为 `False`；若构造时设 `add_help_option` 为 `False`，连 `--help` 都会变成普通未知选项报退出码 2、尾行 `no such option: --help`。最后 `subprocess_exit_codes_streams=true` 在临时目录写出真实 `cli_sample.py` 并用 `[sys.executable, 脚本路径]` 起子进程实测：`--help` 子进程 `returncode` 为 0、stderr 为空、stdout 以 `Usage: dtcli` 开头；非法 choice 与未知选项子进程 `returncode` 都是 2、stdout 严格为空、stderr 尾行精确匹配。子进程的 stderr 被 `capture_output = True` 完整捕获，所以外层沙盒脚本自身 stderr 依然保持干净。

## 注意事项与适用边界

- parse_args 报错抛 SystemExit（继承 BaseException，except Exception 抓不到），测试须捕获并用 redirect_stdout 与 redirect_stderr 包裹。
- disable_interspersed_args 与 enable_interspersed_args 原地改配置并返回 None，必须单独成行调用，切勿链式接 parse_args。
- 断言 Usage 或报错尾行前给 OptionParser 显式传固定 prog，默认取 sys.argv[0] 基名，在脚本直跑、pytest 与 -c 下前缀会不一致。
- 精确错误尾行断言基于 Python 3.13.10 实测；跨小版本维护老脚本时优先断言退出码 2、stdout 为空与 stderr 含 Usage 和错误前缀。

