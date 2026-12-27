---
title: tabnanny 缩进检查反直觉：混用返回码为 0 易漏报
slug: python-tabnanny-check-nannynag-indentation
summary: tabnanny 混用警告只打 stdout 且退出码为 0；结构错误抛 SystemExit(1) 绕过常规异常捕获。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-30'
publishedAt: '2026-08-30'
tags:
- python
- tabnanny
- indentation
- ci
- stdlib
---

tabnanny 是 Python 标准库自带的 Tab 与空格缩进一致性检查器，本篇实测它的编程接口、命令行五种模式、NannyNag 异常与内部退出助手之间的反直觉差异。

多数开发者第一次把 tabnanny 接进检查脚本时都会套用 flake8 或编译器的直觉模型：发现缩进问题就应该退出码非零、报错写到 stderr，或者调编程接口时抛出可捕获的异常。Python 3.13.10 本机实测会把这套直觉推翻一半——干净的文件调用 tabnanny.check 不抛异常、返回 None、stdout 与 stderr 全空；而典型的 Tab 与空格混用样本同样不抛异常、返回值依然是 None、stderr 依然为空，唯一的信号是往 stdout 打印了一行违规位置报告，对应的命令行 python -m tabnanny 退出码竟然也是 0。如果 CI 门禁只检查子进程 returncode 是否为 0，这类混用问题会百分之百漏放。

真正的结构性缩进错误（例如内层块开了 8 空格缩进，回退时却退到从未声明过的 4 空格层级）走的是另一条路：check 内部捕获底层的 IndentationError 后调用内部函数 errprint 写入 stderr，随后 errprint 调用 sys.exit(1) 抛出 SystemExit，异常 code 是整数 1。这里有两个语言层面的深坑：其一，SystemExit 继承自 BaseException 而不是 Exception，业务代码里常见的 try 加 except Exception 写法根本接不住它，嵌在 Web 服务或批量检查脚本里直接把你的进程带着退出；其二，check 的返回值变量根本来不及赋值，拿「返回 None」当作通过标志也不成立——因为正常通过时也返回 None。

本篇还顺带把几个文档里很少展开的实测细节查清楚：NannyNag 构造签名是 (lineno, msg, line) 而不是直觉的行文本在前，公开异常成员里自有方法只有 get_lineno、get_msg、get_line 三个；Whitespace 辅助类的 .n 是原始空白字符数而不是 Tab 展开后的列宽，.nt 才是 Tab 字符个数；命令行只认 -q 与 -v 两个短选项（连 -h 和 --help 都会报错退出 1），-v 与 -q 同传时 -v 优先，-v -v 还会多打一行 checking 横幅。读完你可以按场景选对组合：用 -q 收集待修复文件清单、用 API 捕获 stdout 加 BaseException 做进程内体检，或者用 python -tt -m py_compile 拿非零退出码做硬门禁。

## 操作与核心参数

下面这段核心代码在 tempfile.TemporaryDirectory 里临时写入干净、Tab 混用、错误回退三份 Python 样本，文件写完由上下文管理器自动清理。api 辅助函数用 contextlib.redirect_stdout 与 redirect_stderr 把 check 的所有打印收进内存 StringIO，并用 except BaseException 把 SystemExit 也安全接住不让主流程退出。随后逐项验证干净样本全静默、混用样本不抛异常但 stdout 规范化后精确为 F 3 加违规行 repr、结构错误抛 SystemExit(1) 且 stderr 含 Indentation Error，再现场调用 errprint 与 NannyNag 核对参数顺序，最后起一次 python -m tabnanny -q 子进程证明它退出码为 0 而 stdout 非空。全程源码不含真实 Tab 字符（统一用 chr(9) 拼接），外层 stderr 严格为空。

```python
import contextlib, io, subprocess, sys, tempfile
from pathlib import Path
import tabnanny

def api(path):
    o, e = io.StringIO(), io.StringIO()
    err, ret = None, None
    with contextlib.redirect_stdout(o), contextlib.redirect_stderr(e):
        try:
            ret = tabnanny.check(str(path))
        except BaseException as ex:
            err = ex
    return ret, err, o.getvalue(), e.getvalue()

tab = chr(9)
res = []
with tempfile.TemporaryDirectory() as td:
    pc, pt, pb = (Path(td) / n for n in ('clean.py', 'mix.py', 'bad.py'))
    pc.write_text('def f():\n    return 1\n', encoding='utf-8', newline='\n')
    pt.write_text('def f():\n' + tab + 'x = 1\n        y = 2\n    return x + y\n', encoding='utf-8', newline='\n')
    pb.write_text('def f():\n        x = 1\n    return x\n', encoding='utf-8', newline='\n')
    rc, re, ro, rs = api(pc)
    res.append(('clean_silent_none', rc is None and re is None and ro == '' and rs == ''))
    tc, te, to, ts = api(pt)
    res.append(('mix_none_stdout_line3', tc is None and te is None and ts == '' and to.replace(str(pt), 'F').strip() == "F 3 '        y = 2'"))
    bc, be, bo, bs = api(pb)
    se_norm = bs.strip().replace(repr(str(pb)), "'F'")
    res.append(('bad_systemexit_1_stderr', type(be) is SystemExit and be.code == 1 and bc is None and bo == '' and 'Indentation Error' in se_norm))
    o1, e1 = io.StringIO(), io.StringIO()
    ep_code = None
    with contextlib.redirect_stdout(o1), contextlib.redirect_stderr(e1):
        try:
            tabnanny.errprint('nag stop')
        except SystemExit as ex:
            ep_code = ex.code
    res.append(('errprint_exits_1', ep_code == 1 and o1.getvalue() == '' and e1.getvalue() == 'nag stop\n'))
    ng = tabnanny.NannyNag(4, 'msg here', tab + 'x = 1')
    res.append(('nannynag_arg_order', ng.get_lineno() == 4 and ng.get_msg() == 'msg here' and ng.get_line() == tab + 'x = 1'))
    r = subprocess.run([sys.executable, '-m', 'tabnanny', '-q', str(pt)], cwd=td, capture_output=True, text=True, encoding='utf-8', timeout=30)
    res.append(('cli_q_rc0_stdout_nonempty', r.returncode == 0 and r.stderr == '' and r.stdout.strip() == str(pt)))
if not all(v for _, v in res):
    raise SystemExit('core check failed')
for k, v in res:
    print(k + '=' + str(v))
```

| 实测退出码、异常与输出通道 | 检测对象与参数含义 | 实测退出码、异常与输出通道 |
|---|---|---|
| tabnanny.check(path) 接口 | 接收单个 .py 文件路径或目录路径；目录会递归检查非符号链接子目录与 .py 文件 | 正常或混用均返回 None 不抛错；混用写 stdout；结构缩进或读写错误抛 SystemExit(1) |
| clean 干净标准四空格缩进样本 | 函数体内全部使用标准 4 空格缩进的函数定义与顶层调用，不含任何 Tab 字符 | API 返回 None 且 stdout 与 stderr 全空；对应命令行退出码为 0 且两个流均为空 |
| tab_mix 混用歧义缩进典型样本 | 定义行下一行用 1 个 Tab、再下一行用 8 个空格、最后一行 4 空格写 return | 默认输出点名第 3 行的 8 空格行而非 Tab 行；默认命令行退出码为 0 报告在 stdout |
| bad_unindent 结构回退错误样本 | 内层块先用 8 个空格开启缩进，下一行却退到从未声明过的 4 空格层级写代码 | 底层词法分析抛缩进错误经内部助手写 stderr，最终以退出码 1 的 SystemExit 结束 |
| -q 安静模式仅输出文件名选项 | 开启 filename_only 计数模式，只打印存在混用问题的文件路径本身不打印原因 | Tab 混用退出码仍为 0 且 stdout 只有路径加换行；结构错误依然退出码 1 写 stderr |
| -v 详细输出模式（可累加计数） | 每出现一次 verbose 计数加 1，打印违规行与原因；计数大于 1 时额外打印横幅 | 混用退出码仍为 0 且输出 3 行详情；与 -q 同传时 verbose 分支优先输出详细格式 |
| -tt 编译器严格缩进检查组合参数 | Python 解释器启动选项配合 py_compile 模块编译检查，并非 tabnanny 自有参数 | 混用样本退出码为 1 且 stderr 含 TabError 与缩进不一致提示；干净样本退出码为 0 |
| NannyNag 异常类的三参数构造法 | 参数顺序固定为行号整数、消息字符串、原始行文本，继承自内置 Exception | 行号与消息及原行读取器各返回对应字段，异常 args 属性等于这三个参数的三元组 |

## 在 CI 门禁与存量仓库缩进治理中选对接口组合

假设团队接手了一个历史遗留 Python 仓库，里面部分早期脚本混用了 Tab 与空格，现在想分两步治理：第一步先扫出所有存在混用风险的文件生成清单交给开发者确认，第二步在 CI 里加一道硬门禁阻止新的混用代码合并进来。如果图省事直接在流水线里写一行 python -m tabnanny 加目录路径，然后只看 shell 的 $? 或步骤是否失败，你会得到一个全是绿色的假安全感——因为 tabnanny 默认模式对 tab city 混用警告的退出码就是 0，报告只是静静地躺在 stdout 日志里，CI 系统根本不会判失败。

针对「先列清单」这一步，推荐用 python -m tabnanny -q 加目标目录（tabnanny 原生支持传目录并递归找 .py 文件，非 .py 文件如文本说明文件会被跳过）。它的 stdout 每行给出一个需要处理的文件路径，干净文件不会产生任何输出。但要注意本篇 adv 实测出的一个细节：如果文件路径里含有空格，tabnanny 在 print 前会把路径用双引号包起来，所以 -q 的 stdout 那一行会自带一对英文双引号字符，下游脚本解析清单时要把这层包裹引号剥掉再当文件路径用，或者干脆直接调 Python 进程内 API 自己收集路径避免屏幕文本解析。

针对「CI 硬门禁一票否决」这一步，直接用 python -tt -m py_compile 加待检查文件列表最干脆：本篇实测干净文件 rc=0 且 stderr 为空，Tab 混用样本 rc=1 且 stderr 明确包含 TabError 与 inconsistent use of tabs and spaces in indentation，连第几行（如 line 3）都指得清清楚楚。它利用的是 Python 编译器自身的严格缩进检查而不是 tabnanny 的警告打印逻辑，因此退出码语义完全符合 CI 预期。如果你确实需要在单个 Python 进程里批量调用 tabnanny.check 做自定义平台，请把标准输出、标准错误重定向到内存缓冲区，外层用 except BaseException 接住 SystemExit，并且不要直接调会修改模块全局状态的 tabnanny.main()，改用子进程隔离或自行维护计数，这样你的宿主服务才不会被一次缩进错误带走。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import inspect
import io
import subprocess
import sys
import tempfile
from pathlib import Path

import tabnanny

CLEAN_SRC = 'def add(a, b):\n    total = a + b\n    return total\n\nprint(add(1, 2))\n'
TAB = chr(9)
MIX_SRC = 'def f():\n' + TAB + 'x = 1\n        y = 2\n    return x + y\n'
BAD_SRC = 'def f():\n        x = 1\n    return x\n'
INDENT_MSG = "'F': Indentation Error: unindent does not match any outer indentation level (<string>, line 3)"


def run_api(path):
    bo, be = io.StringIO(), io.StringIO()
    err = None
    ret = 'UNSET'
    with contextlib.redirect_stdout(bo), contextlib.redirect_stderr(be):
        try:
            ret = tabnanny.check(str(path))
        except BaseException as e:
            err = e
    return ret, err, bo.getvalue(), be.getvalue()


def run_cli(td, *args):
    r = subprocess.run([sys.executable, '-m', 'tabnanny', *args], cwd=str(td), capture_output=True, text=True, encoding='utf-8', timeout=30)
    return r.returncode, r.stdout, r.stderr


results = []
pub = sorted(n for n in dir(tabnanny) if not n.startswith('_') and callable(getattr(tabnanny, n)))
exp_pub = ['NannyNag', 'Whitespace', 'check', 'errprint', 'format_witnesses', 'main', 'process_tokens']
ng_pub = sorted(n for n in dir(tabnanny.NannyNag) if not n.startswith('_'))
results.append(('public_api_surface_exact', pub == exp_pub and issubclass(tabnanny.NannyNag, Exception) and str(inspect.signature(tabnanny.NannyNag)) == '(lineno, msg, line)' and str(inspect.signature(tabnanny.Whitespace)) == '(ws)' and ng_pub == ['add_note', 'args', 'get_line', 'get_lineno', 'get_msg', 'with_traceback']))

line_txt = TAB + 'x = 1'
ng = tabnanny.NannyNag(4, 'sample nag message', line_txt)
results.append(('nannynag_getters_and_args_order', type(ng.get_lineno()) is int and ng.get_lineno() == 4 and ng.get_msg() == 'sample nag message' and ng.get_line() == line_txt and ng.args == (4, 'sample nag message', line_txt)))

w1, w2, w3 = tabnanny.Whitespace('    '), tabnanny.Whitespace(TAB), tabnanny.Whitespace('  ' + TAB)
ws_ok = w1.n == 4 and w1.nt == 0 and w1.raw == '    ' and w2.n == 1 and w2.nt == 1 and w2.raw == TAB and w3.n == 3 and w3.nt == 1 and w3.raw == '  ' + TAB
results.append(('whitespace_counters_char_not_columns', ws_ok and w1.S == ' ' and w1.T == TAB and tabnanny.Whitespace.S == ' ' and tabnanny.Whitespace.T == TAB))

with tempfile.TemporaryDirectory() as td:
    p_td = Path(td)
    pc = p_td / 'clean_sample.py'
    pt = p_td / 'mix_sample.py'
    pb = p_td / 'bad_sample.py'
    pc.write_text(CLEAN_SRC, encoding='utf-8', newline='\n')
    pt.write_text(MIX_SRC, encoding='utf-8', newline='\n')
    pb.write_text(BAD_SRC, encoding='utf-8', newline='\n')

    rc_ret, rc_err, rc_out, rc_se = run_api(pc)
    results.append(('api_clean_silent_none_return', rc_ret is None and rc_err is None and rc_out == '' and rc_se == ''))

    rt_ret, rt_err, rt_out, rt_se = run_api(pt)
    rt_norm = rt_out.replace(str(pt), 'F').strip()
    results.append(('api_tab_mix_reports_stdout_no_raise', rt_ret is None and rt_err is None and rt_se == '' and rt_norm == "F 3 '        y = 2'" and 'x = 1' not in rt_out and TAB not in rt_out))

    rb_ret, rb_err, rb_out, rb_se = run_api(pb)
    rb_se_norm = rb_se.strip().replace(repr(str(pb)), "'F'")
    rb_ok = type(rb_err) is SystemExit and rb_err.code == 1 and rb_ret == 'UNSET' and rb_out == ''
    results.append(('api_bad_unindent_systemexit_stderr', rb_ok and rb_se_norm == INDENT_MSG and INDENT_MSG.endswith('(<string>, line 3)')))

    caught_exc = False
    caught_sys = False
    bo, be = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(bo), contextlib.redirect_stderr(be):
        try:
            try:
                tabnanny.check(str(pb))
            except Exception:
                caught_exc = True
        except SystemExit as e:
            caught_sys = e.code == 1
    results.append(('except_exception_does_not_catch_systemexit', (not caught_exc) and caught_sys and bo.getvalue() == '' and 'Indentation Error' in be.getvalue()))

    bo2, be2 = io.StringIO(), io.StringIO()
    ep_err, ep_ret = None, 'EP_UNSET'
    with contextlib.redirect_stdout(bo2), contextlib.redirect_stderr(be2):
        try:
            ep_ret = tabnanny.errprint('hello dt nag')
        except BaseException as e:
            ep_err = e
    results.append(('errprint_writes_stderr_and_exits_one', type(ep_err) is SystemExit and ep_err.code == 1 and ep_ret == 'EP_UNSET' and bo2.getvalue() == '' and be2.getvalue() == 'hello dt nag\n'))

    c_rc, c_out, c_se = run_cli(p_td, str(pc))
    t_rc, t_out, t_se = run_cli(p_td, str(pt))
    b_rc, b_out, b_se = run_cli(p_td, str(pb))
    t_norm = t_out.replace(str(pt), 'F').strip()
    b_se_norm = b_se.strip().replace(repr(str(pb)), "'F'")
    results.append(('cli_default_exit_codes_split_streams', c_rc == 0 and c_out == '' and c_se == '' and t_rc == 0 and t_out != '' and t_se == '' and t_norm == "F 3 '        y = 2'" and b_rc == 1 and b_out == '' and b_se_norm == INDENT_MSG))

    v_rc, v_out, v_se = run_cli(p_td, '-v', str(pt))
    q_rc, q_out, q_se = run_cli(p_td, '-q', str(pt))
    v_lines = v_out.strip().replace(repr(str(pt)), "'F'").splitlines()
    exp_v = ["'F': *** Line 3: trouble in tab city! ***", "offending line: '        y = 2'", 'inconsistent use of tabs and spaces in indentation']
    q_norm = q_out.replace(str(pt), 'F').strip()
    results.append(('cli_v_and_q_output_modes_exact', v_rc == 0 and v_se == '' and v_lines == exp_v and q_rc == 0 and q_se == '' and q_norm == 'F' and q_out.count('\n') == 1))

assert len(results) == 10 and len({k for k, _ in results}) == 10
bad = [k for k, v in results if v is not True]
if bad:
    raise SystemExit('failed checks: ' + ','.join(bad))
for k, _ in results:
    print(k + '=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
public_api_surface_exact=true
nannynag_getters_and_args_order=true
whitespace_counters_char_not_columns=true
api_clean_silent_none_return=true
api_tab_mix_reports_stdout_no_raise=true
api_bad_unindent_systemexit_stderr=true
except_exception_does_not_catch_systemexit=true
errprint_writes_stderr_and_exits_one=true
cli_default_exit_codes_split_streams=true
cli_v_and_q_output_modes_exact=true
```

![tabnanny 缩进检查反直觉：混用返回码为 0 易漏报 终端实测输出截图](/images/python-tabnanny-check-nannynag-indentation-output.png)

前三条断言先把公开对象与异常类的长相固定下来。`public_api_surface_exact=true` 实测 tabnanny 非下划线公开可调用名精确是 ['NannyNag', 'Whitespace', 'check', 'errprint', 'format_witnesses', 'main', 'process_tokens'] 七个，NannyNag 是 Exception 的子类，其非下划线属性排序为 add_note、args、get_line、get_lineno、get_msg、with_traceback 六项（后三个加 args 来自 Python 3.11+ 基类），构造函数签名字符串精确为 (lineno, msg, line)，Whitespace 签名为 (ws)。`nannynag_getters_and_args_order=true` 用 NannyNag(4, 'sample nag message', 制表符加 x = 1) 验证参数顺序：get_lineno() 返回整数 4、get_msg() 返回消息、get_line() 返回带 Tab 的原始行、args 精确等于这三元组；如果把行文本和消息顺序颠倒，异常对象不会报错而是静悄悄存错字段。`whitespace_counters_char_not_columns=true` 则纠正一个常见误读：Whitespace('  ' 加一个 Tab) 的 n 等于 3 而不是 16 或 10，n 就是 len(ws) 原始字符数，nt 等于 ws.count(Tab) 即 1，raw 保存原串，类常量 S 是空格、T 是 chr(9)。

中间四条讲清编程接口 check 的三态分流与两个致命命名陷阱。`api_clean_silent_none_return=true` 表示干净文件检查完全安静：返回 None、无异常、stdout 与 stderr 都是空串。`api_tab_mix_reports_stdout_no_raise=true` 说明混用样本既没有抛出 NannyNag 给外部，返回的也是 None，stderr 为空，唯一产物是 stdout 那一行规范化后的 F 3 '        y = 2'；注意被点名的是第 3 行八个空格，不是第 2 行那个 Tab 行，且输出里不含真实 Tab 字符也不含 x = 1。原因是 check 内部用 try 包住 process_tokens，自己捕获了 NannyNag 分支并在里面直接 print 然后正常 return，同时 finally 块负责 f.close() 关闭文件句柄。

`api_bad_unindent_systemexit_stderr=true` 展示了完全不同的处理分支：结构回退错误触发底层 tokenize 抛 IndentationError，check 在 except IndentationError 分支里调用 errprint("%r: Indentation Error: %s" % (file, msg))，errprint 把字符串写进 sys.stderr 换行后立刻 sys.exit(1)，所以 check 抛出的是精确类型 SystemExit、code 为整数 1，返回变量根本没被赋值，stdout 为空，stderr 规范化后精确等于 "'F': Indentation Error: unindent does not match any outer indentation level (<string>, line 3)"——里面的 (<string>, line 3) 字面就是 <string>，因为 tokenize 流式词法分析没有文件名上下文，而真实文件路径已经通过 repr 放在了行首。`except_exception_does_not_catch_systemexit=true` 进一步实证了这点：内层 try 里写 except Exception 时 caught_exc 保持 False，外层的 except SystemExit 才接到 code 为 1 的退出信号。任何在宿主服务里直接调 check 的代码都必须写 except SystemExit 或 except BaseException，否则进程会被解释器按退出码 1 终止。

后面三条覆盖 errprint 与 CLI 的实测输出。`errprint_writes_stderr_and_exits_one=true` 直接调用 tabnanny.errprint('hello dt nag')：stdout 为空、stderr 精确为 hello dt nag 加一个换行符，随后抛出 code 为 1 的 SystemExit，赋值号左边的变量仍是哨兵未赋值状态——它的名字虽然叫 print，实质却是「打印致命错误并终止解释器」，外部脚本绝不要把它当普通日志函数用。`cli_default_exit_codes_split_streams=true` 把三种样本放到子进程里跑 python -m tabnanny，确认 clean 退出码 0 无输出、tab_mix 退出码也是 0 但 stdout 有一行规范化报告、bad_unindent 退出码 1 且 stderr 与 API 版本逐字符一致；退出码策略对两类问题不一致，只查 rc 或只查 stderr 都会漏掉混用警告。`cli_v_and_q_output_modes_exact=true` 验证 -v 输出精确三行，首行是 CPython 流传多年的彩蛋文案 'F': *** Line 3: trouble in tab city! ***，第二行 offending line 带行 repr，第三行是 NannyNag 的 get_msg()；而 -q 只输出文件名本身一行（规范化后就是 F），没有任何行号与原因。

## 常见报错与排查对照

下面这张表专门面向把 tabnanny 接入自动化脚本或 CI 流水线的开发者，汇总了「看起来应该报错却没报错」「看起来接住了异常结果进程没了」以及参数组合误解等典型现象。定位时建议先分清你面对的是 NannyNag 警告通道（stdout、可恢复、默认 rc=0）还是 errprint 致命通道（stderr、SystemExit(1)、CLI rc=1），两者在源码里就是完全不同的分支。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| CI 步骤 python -m tabnanny 显示通过但代码含 Tab | tabnanny 把 Tab 与空格混用归为 NannyNag 警告，打印到 stdout 后以退出码 0 正常返回 | 改用 python -tt -m py_compile 做硬门禁，或同时断言 python -m tabnanny -q 的 stdout 为空 |
| except Exception 没拦住导致主程序直接退出 | 结构性缩进错误经 errprint 调 sys.exit(1) 抛 SystemExit，它继承 BaseException 而非 Exception | 编程接口外层捕获 SystemExit 或 BaseException 并读取 e.code，不要在核心服务里裸调 check |
| 检查报告写到了 stdout 而不是 stderr | NannyNag 警告分支在 check 内部用普通 print 打印违规位置，不走 stderr | 子进程检查时不要只看 stderr，把 stdout 纳入捕获与判空条件，用 -q 简化解析 |
| 返回值永远是 None 无法据此判断好坏 | check 干净、混用、递归目录结束都返回 None；只有致命错误以 SystemExit 中断而不返回值 | 用「是否抛 SystemExit + stdout 是否为空」两个维度共同判断，而不是检查返回值 |
| NannyNag 的 get_msg 与 get_line 内容对调 | 构造签名是 (lineno, msg, line)，把行文本当第二参、消息当第三参传入 | 严格按行号、消息、原始行的顺序构造，或者直接使用 check 抛出的实例读取 getter |
| 传 -h 或 --help 想看帮助却退出码 1 报错 | main 只用 getopt.getopt(sys.argv[1:], "qv") 解析，不注册任何帮助长选项或 -h | 脚本里不要调 -h 探测可用性；需要说明直接查文档，选项只用 -q 与 -v |
| 解析 -q 清单遇到带空格路径打不开文件 | 源码在打印前判断若 file 含空格就用英文双引号包起来，-q 分支同样继承这对引号 | 消费 -q stdout 每行时若首尾成对出现双引号先剥掉，或改在进程内收集原始路径字符串 |

## 进阶：严格编译门禁、选项叠加优先级与目录递归细节

进阶脚本围绕工程落地的边角机制展开：先补测 python -tt -m py_compile 对三类样本的真实退出码与 stderr 关键词，再检查 -q 在结构错误和干净文件上的表现，随后用源码行为对照 -h、--help、空参数以及 -v 与 -q 叠加时的优先级和计数效应；后半部分实测 -v 检查干净文件的收尾文案、目录递归是否只挑 .py 文件、不存在文件的 I/O Error 分支、路径含空格时的引号包裹，以及 BOM 和 PEP 263 编码声明对 tokenize.open 的影响。所有 CLI 调用都通过子进程 capture_output 完成，保证外层脚本 stdout 只出十行布尔结果且 stderr 为空。

```python
import contextlib
import io
import subprocess
import sys
import tempfile
from pathlib import Path

import tabnanny

CLEAN_SRC = 'def add(a, b):\n    total = a + b\n    return total\n\nprint(add(1, 2))\n'
TAB = chr(9)
MIX_SRC = 'def f():\n' + TAB + 'x = 1\n        y = 2\n    return x + y\n'
BAD_SRC = 'def f():\n        x = 1\n    return x\n'
INDENT_MSG = "'F': Indentation Error: unindent does not match any outer indentation level (<string>, line 3)"


def run_api(path):
    bo, be = io.StringIO(), io.StringIO()
    err = None
    ret = 'UNSET'
    with contextlib.redirect_stdout(bo), contextlib.redirect_stderr(be):
        try:
            ret = tabnanny.check(str(path))
        except BaseException as e:
            err = e
    return ret, err, bo.getvalue(), be.getvalue()


def run_cli(td, *args):
    r = subprocess.run([sys.executable, '-m', 'tabnanny', *args], cwd=str(td), capture_output=True, text=True, encoding='utf-8', timeout=30)
    return r.returncode, r.stdout, r.stderr


def disp(path):
    s = str(path)
    return '"' + s + '"' if ' ' in s else s


results = []
with tempfile.TemporaryDirectory() as td:
    p_td = Path(td)
    pc = p_td / 'clean_sample.py'
    pt = p_td / 'mix_sample.py'
    pb = p_td / 'bad_sample.py'
    pc.write_text(CLEAN_SRC, encoding='utf-8', newline='\n')
    pt.write_text(MIX_SRC, encoding='utf-8', newline='\n')
    pb.write_text(BAD_SRC, encoding='utf-8', newline='\n')

    def pytt(p):
        return subprocess.run([sys.executable, '-tt', '-m', 'py_compile', str(p)], cwd=str(p_td), capture_output=True, text=True, encoding='utf-8', timeout=30)

    tc, tm, tb = pytt(pc), pytt(pt), pytt(pb)
    tt_ok = tc.returncode == 0 and tc.stdout == '' and tc.stderr == ''
    tt_ok = tt_ok and tm.returncode == 1 and tm.stdout == '' and 'TabError' in tm.stderr and 'inconsistent use of tabs and spaces' in tm.stderr
    tt_ok = tt_ok and tb.returncode == 1 and tb.stdout == '' and 'IndentationError' in tb.stderr and 'TabError' not in tb.stderr
    results.append(('strict_py_compile_tt_taberror_rc1', tt_ok))

    qbad = run_cli(p_td, '-q', str(pb))
    qclean = run_cli(p_td, '-q', str(pc))
    qbad_se_norm = qbad[2].strip().replace(repr(str(pb)), "'F'")
    results.append(('cli_q_bad_unindent_keeps_rc1_stderr', qbad[0] == 1 and qbad[1] == '' and qbad_se_norm == INDENT_MSG and qclean == (0, '', '')))

    h1 = run_cli(p_td, '-h')
    h2 = run_cli(p_td, '--help')
    h0 = run_cli(p_td)
    h0_ok = h0[0] == 1 and h0[1] == '' and h0[2].startswith('Usage: ') and h0[2].endswith(' [-v] file_or_directory ...\n')
    results.append(('cli_h_help_and_empty_args_exit_one', h1 == (1, '', 'option -h not recognized\n') and h2 == (1, '', 'option --help not recognized\n') and h0_ok))

    exp_v = ["'F': *** Line 3: trouble in tab city! ***", "offending line: '        y = 2'", 'inconsistent use of tabs and spaces in indentation']
    combos_ok = True
    for flags in (['-v', '-q'], ['-q', '-v'], ['-qv']):
        rc, out, se = run_cli(p_td, *flags, str(pt))
        lines = out.strip().replace(repr(str(pt)), "'F'").splitlines()
        combos_ok = combos_ok and rc == 0 and se == '' and lines == exp_v
    results.append(('verbose_beats_quiet_both_orderings', combos_ok))

    rc_vv, out_vv, se_vv = run_cli(p_td, '-v', '-v', str(pt))
    lines_vv = out_vv.strip().replace(repr(str(pt)), "'F'").splitlines()
    rc_qq, out_qq, se_qq = run_cli(p_td, '-q', '-q', str(pt))
    exp_vv = ["checking 'F' ..."] + exp_v
    results.append(('double_verbose_adds_checking_banner', rc_vv == 0 and se_vv == '' and lines_vv == exp_vv and rc_qq == 0 and se_qq == '' and out_qq == str(pt) + '\n'))

    rc_vc, out_vc, se_vc = run_cli(p_td, '-v', str(pc))
    vc_norm = out_vc.strip().replace(repr(str(pc)), "'F'")
    results.append(('clean_file_verbose_bill_of_health', rc_vc == 0 and se_vc == '' and vc_norm == "'F': Clean bill of health." and tabnanny.verbose == 0 and tabnanny.filename_only == 0))

    sub = p_td / 'pkg_sub'
    sub.mkdir()
    pa = sub / 'a_mix.py'
    pclean = sub / 'b_clean.py'
    ptxt = sub / 'c_ignore.txt'
    pa.write_text(MIX_SRC, encoding='utf-8', newline='\n')
    pclean.write_text(CLEAN_SRC, encoding='utf-8', newline='\n')
    ptxt.write_text(MIX_SRC, encoding='utf-8', newline='\n')
    ret_d, err_d, out_d, se_d = run_api(sub)
    exp_d_line = disp(pa) + " 3 '        y = 2'"
    cli_d = run_cli(p_td, str(sub))
    results.append(('directory_recursion_checks_py_only', ret_d is None and err_d is None and se_d == '' and out_d.strip() == exp_d_line and len(out_d.strip().splitlines()) == 1 and cli_d[0] == 0 and cli_d[2] == '' and 'c_ignore.txt' not in cli_d[1] and 'b_clean.py' not in cli_d[1] and cli_d[1].strip() == exp_d_line))

    missing = p_td / 'missing_xyz_123.py'
    rm_ret, rm_err, rm_out, rm_se = run_api(missing)
    rc_m, out_m, se_m = run_cli(p_td, str(missing))
    m_api_ok = type(rm_err) is SystemExit and rm_err.code == 1 and rm_ret == 'UNSET' and rm_out == '' and rm_se.startswith(repr(str(missing)) + ': I/O Error: ')
    m_cli_ok = rc_m == 1 and out_m == '' and ': I/O Error: ' in se_m and 'Traceback' not in se_m
    results.append(('missing_file_io_error_exits_one', m_api_ok and m_cli_ok))

    psp = p_td / 'mix space.py'
    psp.write_text(MIX_SRC, encoding='utf-8', newline='\n')
    _, _, osp, ssp = run_api(psp)
    qsp = run_cli(p_td, '-q', str(psp))
    exp_sp = '"' + str(psp) + '" 3 ' + "'        y = 2'"
    results.append(('space_in_path_quoted_in_default_output', ssp == '' and osp.strip() == exp_sp and qsp[0] == 0 and qsp[2] == '' and qsp[1].strip() == '"' + str(psp) + '"'))

    pbom = p_td / 'bom_clean.py'
    pbom.write_bytes(b'\xef\xbb\xbf' + CLEAN_SRC.encode('utf-8'))
    plat = p_td / 'latin_sample.py'
    lat_src = '# coding: latin-1\nname = "' + chr(0xE9) + '"\n'
    plat.write_bytes(lat_src.encode('latin-1'))
    rbom = run_api(pbom)
    rlat = run_api(plat)
    ok_enc = all(r[0] is None and r[1] is None and r[2] == '' and r[3] == '' for r in (rbom, rlat))
    results.append(('tokenize_encoding_cookie_respected', ok_enc))

assert len(results) == 10 and len({k for k, _ in results}) == 10
bad = [k for k, v in results if v is not True]
if bad:
    raise SystemExit('failed checks: ' + ','.join(bad))
for k, _ in results:
    print(k + '=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
strict_py_compile_tt_taberror_rc1=true
cli_q_bad_unindent_keeps_rc1_stderr=true
cli_h_help_and_empty_args_exit_one=true
verbose_beats_quiet_both_orderings=true
double_verbose_adds_checking_banner=true
clean_file_verbose_bill_of_health=true
directory_recursion_checks_py_only=true
missing_file_io_error_exits_one=true
space_in_path_quoted_in_default_output=true
tokenize_encoding_cookie_respected=true
```

先看最实用的硬门禁组合与 -q 的边界。`strict_py_compile_tt_taberror_rc1=true` 实测 [sys.executable, '-tt', '-m', 'py_compile', 文件] 三跑：干净样本 rc 为 0、stdout 与 stderr 全空；混用样本 rc 为 1、stdout 为空、stderr 含 TabError 和 inconsistent use of tabs and spaces（实测整行形如 Sorry: TabError: inconsistent use of tabs and spaces in indentation 加文件名与 line 3，且分类是 TabError 而非普通 IndentationError 消息前缀）；结构回退错误样本同样 rc 为 1、stderr 含 IndentationError 而不含 TabError。-tt 把不一致缩进直接升级为编译期硬错误，这正是 CI 想要的行为。`cli_q_bad_unindent_keeps_rc1_stderr=true` 说明 -q 只管 NannyNag 警告怎么打印，管不到 errprint：对 bad_unindent 传 -q 依然 rc 为 1、stdout 为空、stderr 与默认模式逐字相同；对 clean 传 -q 则是标准的 (0, 空, 空)。

第二组三条把 tabnanny 命令行「没有帮助选项、-v 压过 -q」的源码逻辑变成了可复现的断言。`cli_h_help_and_empty_args_exit_one=true` 测出 -h 精确返回 (1, 空 stdout, "option -h not recognized\n")，--help 同样 rc 为 1 且 stderr 为 option --help not recognized 加换行，而不带任何文件参数运行返回 rc 1、stdout 空、stderr 以 Usage: 开头并以 [-v] file_or_directory ... 加换行结尾（中间是可执行模块路径所以不断言整串）。源码里 main 用的是 getopt.getopt(sys.argv[1:], "qv")，只声明了 q 和 v 两个短选项字母，一旦 getopt 抛错或解析完发现 args 为空就调 errprint，自然都是退出码 1 写 stderr。

`verbose_beats_quiet_both_orderings=true` 和 `double_verbose_adds_checking_banner=true` 源于 main 对 -q 与 -v 的处理是整数计数累加（verbose = verbose + 1、filename_only = filename_only + 1），而不是互斥布尔开关，而 check 内部先判断 if verbose: 再进 else 分支看 filename_only。实测 ['-v', '-q']、['-q', '-v'] 以及合并短选项 ['-qv'] 三种写法对 tab_mix 全部 rc 为 0、stderr 为空，输出完全相同的三行 verbose 文本——只要 verbose 非零，-q 就完全不生效。当 -v 连续出现两次时 verbose 变成 2，触发 check 里的 if verbose > 1: print("checking %r ..." % file)，于是输出变成四行，第一行精确是 checking 'F' ...（规范化后），后三行才是 tab city 详情；相反 -q -q 只是计数变 2，输出仍然只是原路径字符串加一个换行，没有任何额外内容。

`clean_file_verbose_bill_of_health=true` 验证了干净文件在 -v 下也并非全空：stdout 规范化后是 'F': Clean bill of health.，与源码末尾 if verbose: print("%r: Clean bill of health." % (file,)) 对应。这一条同时断言了父进程里 tabnanny.verbose == 0 且 tabnanny.filename_only == 0，因为我们的脚本始终把 CLI 放在子进程里跑，模块级全局变量保持初始 0 值。这里要特别提醒：main() 内部用的是 global verbose, filename_only 直接改写模块全局状态，如果在自己的 Python 进程里手动调 tabnanny.main()，之后再用 check() 就会继承被改写的 verbose 或 filename_only，行为跑偏。这也是本篇推荐跨进程调用 CLI 或手动清理全局状态的原因。

后半部分的四条覆盖了目录递归、文件打开失败、含空格路径与源文件编码。`directory_recursion_checks_py_only=true` 在临时子目录放了 a_mix.py（混用）、b_clean.py（干净）和 c_ignore.txt（内容与混用文件完全相同但后缀是 .txt）：无论调 tabnanny.check(目录) 还是子进程 python -m tabnanny 目录，输出都只有 a_mix.py 的第 3 行报告那一行，干净文件和 .txt 文件都没被报告，CLI 退出码仍为 0。源码对目录递归的条件是 os.path.isdir(file) 且非符号链接，遍历 os.listdir 时递归非符号链接子目录或 os.path.normcase(name[-3:]) == '.py' 的文件——注意它检查的是名字末三位，非 .py 的普通数据文件会被直接略过，且只有唯一一个违规 .py 文件所以单行输出顺序完全确定。

`missing_file_io_error_exits_one=true` 与 `space_in_path_quoted_in_default_output=true` 展示了错误前缀与路径格式化的精确规则。对不存在的文件调 check，tokenize.open 抛 OSError 被捕获后走 errprint("%r: I/O Error: %s" % (file, msg))，因此 API 抛出 code 为 1 的 SystemExit、stdout 为空、stderr 以 repr(路径) 加 ': I/O Error: ' 开头，CLI 也是 rc 1、stdout 空、stderr 含 ': I/O Error: ' 且没有 Python Traceback（因为被 sys.exit 干净退出而不是未捕获异常）；断言只锁定这个纯 ASCII 前缀而不锁定后面的操作系统错误描述，避免 Windows 本地化消息带来不稳定。对文件名 'mix space.py'，源码在 NannyNag 分支里执行 if ' ' in file: file = '"' + file + '"'，所以默认输出和 -q 输出里的路径都带一对真实双引号字符，本脚本精确断言了两种输出形态全部命中。

最后 `tokenize_encoding_cookie_respected=true` 验证了文件打开方式：check 用的是 tokenize.open(file) 而不是硬编码 utf-8 的 open，因此带 UTF-8 BOM 的干净源码文件和首行声明 # coding: latin-1、正文用 latin-1 单字节编码保存的非 ASCII 字符文件都能被按各自声明正确解码并顺利通过缩进检查（返回值 None、stdout 与 stderr 全空）。这意味着 tabnanny 在 PEP 263 编码声明文件上不会先因为解码失败而误报，唯一例外是编码声明本身无法被 Python 识别或文件不存在等情况会落到 OSError 的 I/O Error 分支。

## 注意事项与适用边界

- tabnanny 对 Tab/空格混用警告默认返回退出码 0 并把报告写到 stdout；CI 若只判断 returncode 或 stderr 必然漏报混用问题。
- 进程内调 tabnanny.check 遇结构性缩进错误会抛 SystemExit(1)，它继承 BaseException；宿主程序务必捕获 BaseException 或隔离到子进程运行。
- tabnanny.main() 会通过 global 累加修改模块级 verbose 与 filename_only 计数，同进程重复调用前须重置这两个全局变量，推荐改用子进程隔离。
- python -tt -m py_compile 适合硬门禁，但它编译的是整批文件且会把字节码缓存写入 __pycache__；只想要待修文件清单时优先用 tabnanny -q。

