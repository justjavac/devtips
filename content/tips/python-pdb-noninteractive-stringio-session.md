---
title: pdb 非交互调试：StringIO 会话与 post_mortem 实测
slug: python-pdb-noninteractive-stringio-session
summary: 用 StringIO 驱动 pdb.Pdb 脚本化调试，区分真假 EOF 与 post_mortem 调用层级。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-11'
publishedAt: '2026-09-11'
tags:
- python
- pdb
- debugging
- testing
- stdlib
---

想把 pdb 调试器塞进 CI 脚本自动跑断点、打印局部变量，或者对一次已发生的异常做事后复盘，最常见的问题是会话去抢真实终端 stdin/stdout、字符串流耗尽后目标代码到底有没有跑完说不清、以及把事后分析函数当成调试器实例方法调用报 AttributeError；本文基于 Python 3.13.10 实测 pdb.Pdb 配合内存流的标准做法与边界陷阱。

当构造 Pdb 时显式传入 stdout，构造器会把 use_rawinput 设为 0，底层 cmd.Cmd 命令循环于是直接往 self.stdout 写 (Pdb) 提示符并从 self.stdin 读命令行，完全不调用内建 input 函数，也就不会触碰进程真实终端。同时建议传入 nosigint=True 避免调试器替换进程 SIGINT 处理器，以及 readrc=False 跳过读取用户目录和当前目录下的 .pdbrc 初始化脚本，防止本机私有别名悄悄改变脚本会话行为。

用内存 StringIO 驱动会话时有两个极易误读的现象。其一，Pdb.run 最初停在 <string> 模块代码的第一行，此时函数体里的参数和局部变量还不存在，立刻执行 p 打印只会得到写进调试缓冲的 NameError，要先发 continue 或先设断点再 continue 进入目标帧。其二，list 命令末尾看到的 [EOF] 其实是列到了被调试源文件的末尾（do_list 源码里的提示），并不是调试器读到了 StringIO 输入流的末尾，两者千万别混为一谈。

真正当 stdin.readline 读到空字符串触发 EOF 时，do_EOF 会执行 set_quit 走退出流程，内部 BdbQuit 被 Bdb.run 吞掉，于是 run 返回 None、退出码为 0、stderr 为空，但被调试语句在那一行被中止了。实测空 StringIO 下目标函数根本没执行，给一个 continue 后才全部跑完。因此不能把退出码 0 当成目标逻辑跑完的证据，必须校验业务副作用或显式喂够 continue，并在子进程外加超时保护。

## 操作与核心参数

下面这段代码在临时目录写入一个五行求和函数，先用 io.StringIO 分别充当调试器标准输入与输出，驱动一次完整断点会话并捕获全部调试文本，再用子进程标准输入管道实测模块级 pdb.post_mortem 的事后变量检查。所有打印都是固定布尔结论，不含随机路径或端口，直接运行即可复现。

```python
import io
import pdb
import re
import subprocess
import sys
import tempfile
from pathlib import Path

src = (
    'def calc(n):\n'
    '    x = 0\n'
    '    for i in range(n):\n'
    '        x = x + i\n'
    '    return x\n'
)

with tempfile.TemporaryDirectory() as td:
    path = str(Path(td) / 'calc_demo.py')
    Path(path).write_text(src, encoding='utf-8')
    g = {'__file__': path}
    exec(compile(src, path, 'exec'), g)

    cmds = 'break calc\ncontinue\np n\nnext\np x\ncontinue\n'
    d = pdb.Pdb(stdin=io.StringIO(cmds), stdout=io.StringIO(), nosigint=True, readrc=False)
    ret = d.run('calc(5)', g, g)
    out = d.stdout.getvalue().replace(path.lower(), '<F>')
    print('run returned None:', ret is None)
    print('stopped at x=0:', '-> x = 0' in out)
    print('saw n=5 and x=0:', '(Pdb) 5' in out and '(Pdb) 0' in out)
    d.clear_all_breaks()

    pm_file = Path(td) / 'pm_demo.py'
    pm_src = 'def crash(n):\n    z = n * 2\n    raise RuntimeError("PM_BOOM")\n'
    pm_file.write_text(pm_src, encoding='utf-8')
    child = (
        'import pdb, sys\n'
        f'g = {{}}\n'
        f'exec(compile({pm_src!r}, {str(pm_file)!r}, "exec"), g)\n'
        'try:\n'
        '    g["crash"](7)\n'
        'except RuntimeError:\n'
        '    pdb.post_mortem(sys.exc_info()[2])\n'
    )
    r = subprocess.run(
        [sys.executable, '-X', 'utf8', '-c', child],
        input='p z\ncontinue\n', capture_output=True, text=True, timeout=10,
    )
    print('pm child rc and stderr clean:', r.returncode == 0 and r.stderr == '')
    print('pm local z is 14:', '(Pdb) 14' in r.stdout)
```

| 实测行为与返回值边界 | 作用与默认值 | 实测行为与返回值边界 |
|---|---|---|
| `Pdb` 类构造器的四个关键参数完整说明 | 传入自定义流后关闭原始输入，nosigint 防改信号，readrc 默认读取 .pdbrc 文件 | 脚本化建议传 `nosigint=True` 与 `readrc=False`，避免信号替换与本机启动脚本干扰 |
| `Pdb.run(cmd, globals, locals)` 方法 | 在追踪钩子下用 exec 执行字符串语句，开头先停在模块首行等待命令 | 返回值恒为 None；只吞 BdbQuit 不吞业务异常；调试结束时恢复原 sys.gettrace |
| `Pdb.runcall` 与 `runeval` 方法 | runcall 直接调用函数对象并首停函数入口，runeval 在追踪下计算表达式 | 只要不被中途 EOF 中止，两者都能把函数或表达式的真实返回值交还调用方 |
| `Pdb.set_break` 编程式断点 | 参数为 filename、lineno，可选 temporary、cond、funcname，规范化文件路径 | 有效行返回 None；行不存在返回以 Line 开头的英文错误字符串而不抛异常 |
| 调试命令 `next` 与 `step` | next 越过当前行中的函数调用，step 进入被调用的函数内部逐行追踪 | 实测 next 直接到下一行 return，step 打印 `--Call--` 并停在函数定义行与箭头提示 |
| 模块级函数 `pdb.post_mortem(t)` | 唯一形参名是 t，可传 traceback、异常实例，或省略 t 取当前处理中的异常 | Pdb 实例上没有 post_mortem 方法；它内部新建 Pdb 并调用 reset 与 interaction |
| 实例方法 `reset` 与 `interaction` | reset 初始化 botframe 等追踪状态，interaction 在指定帧或 traceback 上开命令循环 | 手工组合替代子进程时必须先 reset，否则执行 continue 会因缺 botframe 属性抛错 |

## CI 沙盒中的非交互断点调试与崩溃复盘

设想你在维护一个批处理计算库，测试环境里偶发数值偏差，你想写一个在 CI 中定时运行的诊断脚本：对给定函数在指定循环变量值处自动停下来，打印当时的局部变量并验证中间累加结果，同时把每次会话的调试输出保存为可审计文本，而不能弹出交互式提示符把 CI 作业挂死。直接把 pdb.set_trace() 写进业务代码显然做不到这一点，因为它绑定当前进程的 stdin/stdout 且交互不受控。改用 pdb.Pdb(stdin=io.StringIO(cmd_script), stdout=io.StringIO(), nosigint=True, readrc=False) 创建独立实例，再调用 run 或 runcall，就能把调试会话变成一次纯内存中的函数调用。

构造测试素材时，把目标函数源码写到 tempfile.TemporaryDirectory 里的真实 .py 文件，再用 compile(src, path, 'exec') 编译并 exec 进独立的 globals 字典。一定要写真实文件而不是只用字符串编译了事，因为调试器的 list 命令要通过 linecache 按 code 对象的 co_filename 去磁盘读源码；如果只编译成虚构文件名，list 拿不到源文件行，只会输出一个孤零零的 [EOF]。另外，gdb 风格的 break 命令或 set_break 路径在 Windows 上会经 os.path.normcase 规范化，盘符和目录名都会被转成小写，断言时不要直接比对包含随机临时目录名的原始整行。

写命令字符串时最容易踩的坑是「少算了一次初始停顿」。d.run 启动后先停在 <string> 文件第 1 行，d.runcall 启动后先停在函数入口行，这两次停顿都发生在你设的断点命中之前。如果你调用了 set_break 指定第 8 行，然后往 StringIO 里只写 p 命令，那么第一条 p 会在入口首行执行而不是断点行执行。稳妥写法是：凡用 set_break 预设断点，就在命令流开头先放一行 continue，让它先越过初始入口停顿直达目标断点行，再发 p 变量名读取局部值，最后再以 continue 或 quit 收尾。命令条件断点 cond 参数也很实用，例如 set_break(path, 7, cond='i == 3') 只在循环变量等于 3 时停下，前面几次循环直接跑过。

当异常已经抛出、你只想事后查看崩溃现场的局部变量时，请用模块级函数 pdb.post_mortem(sys.exc_info()[2])，不要写成实例方法。由于模块级 post_mortem 内部新建一个默认 Pdb 实例并直接使用进程的 stdin 和 stdout，推荐把它放进独立子进程执行，通过 subprocess.run 的 input 参数管道喂入 p z、p n、continue 等命令，同时指定 text=True、capture_output=True、timeout=10。这样子进程崩溃或死循环不会拖垮主进程，stdout 管道文本可以按固定行断言（例如局部变量 z 已算出值 14、参数 n 为 7），stderr 则严格断言为空字符串。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import inspect
import io
import os
import pdb
import re
import signal
import subprocess
import sys
import tempfile
import bdb
from pathlib import Path

CALC_SRC = (
    'def helper(v):\n'
    '    return v * 2\n'
    '\n'
    'def calc(n):\n'
    '    x = 0\n'
    '    for i in range(n):\n'
    '        x = x + i\n'
    '    y = helper(x)\n'
    '    return y\n'
)
CRASH_SRC = (
    'def crash_calc(n):\n'
    '    a = n + 0\n'
    '    z = a * 2\n'
    "    raise RuntimeError('PM_BOOM')\n"
)
LONG_SRC = 'def long_fn(n):\n' + ''.join(f'    a{i} = n + {i}\n' for i in range(18)) + '    return a0\n'

results = []


def check(name, fn):
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((name, ok))


def norm(text, path):
    return text.replace(os.path.normcase(str(path)), '<F>').replace(str(path), '<F>')


def run_session(path, src, stdin_text, stmt='calc(5)', mode='run', arg=None):
    d = pdb.Pdb(stdin=io.StringIO(stdin_text), stdout=io.StringIO(), nosigint=True, readrc=False)
    g = {'__file__': str(path), '__name__': 'calc_target'}
    exec(compile(src, str(path), 'exec'), g)
    ret = None
    err = None
    try:
        if mode == 'run':
            ret = d.run(stmt, g, g)
        elif mode == 'runeval':
            ret = d.runeval(stmt, g, g)
        elif mode == 'runcall':
            ret = d.runcall(g[stmt], arg)
        else:
            raise ValueError('bad mode')
    except Exception as exc:
        err = exc
    finally:
        out = d.stdout.getvalue()
        d.clear_all_breaks()
    return ret, err, norm(out, path), g

def c1():
    sig_before = signal.getsignal(signal.SIGINT)
    ret, err, txt, g = run_session(P_CALC, CALC_SRC, 'break calc\ncontinue\np n\nnext\np x\ncontinue\n')
    lines = [ln.strip() for ln in txt.splitlines()]
    sig_after = signal.getsignal(signal.SIGINT)
    return (
        ret is None and err is None and sig_before == sig_after
        and '-> x = 0' in txt and '(Pdb) 5' in lines and '(Pdb) 0' in lines
        and 'Breakpoint ' in txt
    )


def c2():
    ret, err, txt, _ = run_session(P_CALC, CALC_SRC, 'break calc\ncontinue\nnext\nlist\ncontinue\n')
    lines = txt.splitlines()
    bp_lines = [ln for ln in lines if 'Breakpoint ' in ln and 'at <F>:5' in ln]
    return (
        ret is None and err is None and len(bp_lines) == 1
        and '  5 B\t    x = 0' in lines and '  6  ->\t    for i in range(n):' in lines
        and '-> for i in range(n):' in lines
    )


def c3():
    ret, err, txt, _ = run_session(P_CALC, CALC_SRC, 'break calc\ncontinue\nwhatis n\nargs\np n * 2\ncontinue\n', stmt='calc(3)')
    lines = [ln.strip() for ln in txt.splitlines()]
    return ret is None and err is None and "(Pdb) <class 'int'>" in lines and '(Pdb) n = 3' in lines and '(Pdb) 6' in lines


def c4():
    ret1, err1, txt1, _ = run_session(P_CALC, CALC_SRC, 'break calc\ncontinue\nlist\ncontinue\n')
    with tempfile.TemporaryDirectory() as td:
        pl = Path(td) / 'long_target.py'
        pl.write_text(LONG_SRC, encoding='utf-8')
        ret2, err2, txt2, _ = run_session(pl, LONG_SRC, 'list\ncontinue\n', stmt='long_fn', mode='runcall', arg=1)
    lines1 = txt1.splitlines()
    lines2 = txt2.splitlines()
    eof_lines = [ln for ln in lines1 if ln == '[EOF]']
    n1 = len(lines1)
    return (
        ret1 is None and err1 is None and r2_check(ret2) and err2 is None
        and len(eof_lines) == 1 and n1 >= 3 and lines1[n1 - 2] == '[EOF]'
        and lines1[n1 - 3].endswith('    return y') and '[EOF]' not in lines2
        and '  5 B->\t    x = 0' in lines1 and 'def long_fn(n):' in txt2 and 'return a0' not in txt2
    )


def r2_check(v):
    return v == 1


def c5():
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 'child_calc.py'
        p.write_text(CALC_SRC, encoding='utf-8')
        child = (
            'import io, pdb\n'
            f'src = {CALC_SRC!r}\n'
            f'path = {str(p)!r}\n'
            'log = []\n'
            'g = {"__file__": path, "log": log}\n'
            'exec(compile(src, path, "exec"), g)\n'
            'g["probe_target"] = lambda: log.append("ran")\n'
            'd = pdb.Pdb(stdin=io.StringIO(""), stdout=io.StringIO(), nosigint=True, readrc=False)\n'
            'ret = d.run("probe_target()", g, g)\n'
            'out = d.stdout.getvalue()\n'
            'print("LOG_LEN=" + str(len(log)))\n'
            'print("RET_NONE=" + str(ret is None))\n'
            'print("OUT_ENDS_PROMPT_EOF=" + str(out.endswith("(Pdb) \\n")))\n'
            'print("HAS_EOF_LITERAL=" + str("[EOF]" in out))\n'
        )
        r = subprocess.run([sys.executable, '-X', 'utf8', '-c', child], capture_output=True, text=True, timeout=10)
        exp = ['LOG_LEN=0', 'RET_NONE=True', 'OUT_ENDS_PROMPT_EOF=True', 'HAS_EOF_LITERAL=False']
        return r.returncode == 0 and r.stderr == '' and r.stdout.splitlines() == exp


def c6():
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 't.py'
        p.write_text(CALC_SRC, encoding='utf-8')
        g = {'__file__': str(p), 'log': []}
        exec(compile(CALC_SRC, str(p), 'exec'), g)
        d = pdb.Pdb(stdin=io.StringIO('quit\n'), stdout=io.StringIO(), nosigint=True, readrc=False)
        trace_before = sys.gettrace()
        err = None
        try:
            ret = d.run('calc(5); log.append("done")', g, g)
        except Exception as exc:
            err = exc
            ret = 'err'
        finally:
            d.clear_all_breaks()
        return ret is None and err is None and g['log'] == [] and sys.gettrace() == trace_before


def c7():
    ret, err, txt, _ = run_session(P_CALC, CALC_SRC, 'break calc\ncontinue\nnext\np x\ncontinue\n')
    lines = [ln.strip() for ln in txt.splitlines()]
    idx = txt.find('-> for i in range(n):')
    after = txt[idx:] if idx >= 0 else ''
    return ret is None and err is None and '-> for i in range(n):' in lines and '(Pdb) 0' in lines and '(Pdb) 0' in after


def c8():
    d1 = pdb.Pdb(stdin=io.StringIO('continue\nnext\ncontinue\n'), stdout=io.StringIO(), nosigint=True, readrc=False)
    d2 = pdb.Pdb(stdin=io.StringIO('continue\nstep\ncontinue\n'), stdout=io.StringIO(), nosigint=True, readrc=False)
    try:
        g = {'__file__': str(P_CALC), '__name__': 'calc_target'}
        exec(compile(CALC_SRC, str(P_CALC), 'exec'), g)
        d1.set_break(str(P_CALC), 8)
        d1.runcall(g['calc'], 5)
        t1 = norm(d1.stdout.getvalue(), P_CALC)
        d2.set_break(str(P_CALC), 8)
        d2.runcall(g['calc'], 5)
        t2 = norm(d2.stdout.getvalue(), P_CALC)
        ok1 = '-> y = helper(x)' in t1 and '-> return y' in t1 and '--Call--' not in t1 and '-> def helper(v):' not in t1
        ok2 = '-> y = helper(x)' in t2 and '--Call--' in t2 and '-> def helper(v):' in t2 and '-> return y' not in t2
        return ok1 and ok2
    finally:
        d1.clear_all_breaks()
        d2.clear_all_breaks()


def c9():
    r1, e1, _, _ = run_session(P_CALC, CALC_SRC, 'continue\n', stmt='calc', mode='runcall', arg=4)
    r2, e2, _, _ = run_session(P_CALC, CALC_SRC, 'continue\n', stmt='calc(4)', mode='runeval')
    r3, e3, _, _ = run_session(P_CALC, CALC_SRC, 'continue\n', stmt='calc(4)', mode='run')
    return r1 == 12 and e1 is None and r2 == 12 and e2 is None and r3 is None and e3 is None


def c10():
    d = pdb.Pdb(stdin=io.StringIO('continue\np x\ncontinue\n'), stdout=io.StringIO(), nosigint=True, readrc=False)
    try:
        g = {'__file__': str(P_CALC), '__name__': 'calc_target'}
        exec(compile(CALC_SRC, str(P_CALC), 'exec'), g)
        sb = d.set_break(str(P_CALC), 9)
        ret = d.run('calc(5)', g, g)
        txt = norm(d.stdout.getvalue(), P_CALC)
        lines = [ln.strip() for ln in txt.splitlines()]
        sb_bad = d.set_break(str(P_CALC), 999)
        bad_norm = norm(sb_bad if isinstance(sb_bad, str) else '', P_CALC)
        return (
            sb is None and ret is None and '-> return y' in lines and '(Pdb) 10' in lines
            and bad_norm == 'Line <F>:999 does not exist' and not d.get_break(str(P_CALC), 999)
        )
    finally:
        d.clear_all_breaks()


with tempfile.TemporaryDirectory() as TD:
    P_CALC = Path(TD) / 'calc_target.py'
    P_CALC.write_text(CALC_SRC, encoding='utf-8')

    check('session_run_returns_none_captured', c1)
    check('breakpoint_and_arrow_markers_in_list', c2)
    check('whatis_args_and_expr_print', c3)
    check('list_eof_marker_depends_on_file_length', c4)
    check('empty_stringio_eof_aborts_before_exec', c5)
    check('quit_command_aborts_debuggee_cleanly', c6)
    check('next_from_entry_reaches_for_line', c7)
    check('next_over_step_into_helper', c8)
    check('runcall_runeval_return_values', c9)
    check('set_break_programmatic_and_bad_line', c10)

assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
session_run_returns_none_captured=true
breakpoint_and_arrow_markers_in_list=true
whatis_args_and_expr_print=true
list_eof_marker_depends_on_file_length=true
empty_stringio_eof_aborts_before_exec=true
quit_command_aborts_debuggee_cleanly=true
next_from_entry_reaches_for_line=true
next_over_step_into_helper=true
runcall_runeval_return_values=true
set_break_programmatic_and_bad_line=true
```

![pdb 非交互调试：StringIO 会话与 post_mortem 实测 终端实测输出截图](/images/python-pdb-noninteractive-stringio-session-output.png)

第一组输出 `session_run_returns_none_captured=true` 与 `next_from_entry_reaches_for_line=true` 验证了最基本的会话闭环。测试目标文件里 calc 函数体首行 x = 0 在第 5 行（前面定义了 helper 函数和空行），命令串是 break calc、continue、p n、next、p x、continue。Pdb.run 返回 None 且不向外抛异常，进程信号处理器在 nosigint=True 下前后完全一致；调试器输出里能看到指向第 5 行的 Breakpoint 提示和 `-> x = 0` 箭头源码行，p n 打印出 `(Pdb) 5`，而 next 越过 x = 0 后停在 `-> for i in range(n):` 第 6 行，此时循环体一次都没跑，所以紧接着的 p x 打印出 `(Pdb) 0`。注意输出文本里提示符 `(Pdb) ` 不带换行，后一条命令的输出直接接在提示符后面构成一行，因此按 splitlines 拆分后看到 `(Pdb) 5` 这样的行是完全正常的格式。

第二组解释源码列表标记与 [EOF] 的真实来源。`breakpoint_and_arrow_markers_in_list=true` 在 next 之后（当前执行行已推进到第 6 行 for 循环，而断点仍在第 5 行）执行 list，输出中第 5 行左侧标记为 B 并带制表符（整行精确为 `'  5 B\t    x = 0'`），第 6 行左侧标记为箭头（`'  6  ->\t    for i in range(n):'`）；而当断点行与当前执行行重合时（比如刚停在断点行还没 next 就执行 list），标记会合并成 B-> 形式，后续 `list_eof_marker_depends_on_file_length` 的输出里第 5 行精确为 `'  5 B->\t    x = 0'`。同一项还对比了 9 行短文件与 20 行长文件的 list 结果：短文件默认窗口要列到第 11 行但实际只有 9 行，do_list 在 `len(lines) < last` 时打印 `[EOF]`，所以 `[EOF]` 紧跟在最后一行源码 `    return y` 后面；长文件 20 行超过窗口末尾 11，因此输出里没有 `[EOF]`，也没有窗口之外的 return 语句——这铁证般说明该 `[EOF]` 属于源码列表结束标记。

第三组验证交互信息命令与内存流捕获。`whatis_args_and_expr_print=true` 在 calc(3) 断点帧上依次执行 whatis n、args、p n * 2：whatis 输出 `(Pdb) <class 'int'>`，args 以 `名称 = 值` 格式输出 `(Pdb) n = 3`，p 表达式求值输出 `(Pdb) 6`，全部落在传入的 StringIO stdout 里，说明类型查询、实参列表与任意表达式求值都能在非交互模式下稳定取值。

第四组聚焦 EOF 与 quit 的中止语义。`empty_stringio_eof_aborts_before_exec=true` 在子进程里用完全空的 `io.StringIO('')` 调用 d.run 执行一个会往 log 列表追加 ran 的函数：子进程退出码是 0、stderr 是空字符串，d.run 返回 None，调试输出以 `(Pdb) \n` 结尾且不含 `[EOF]` 字面量（因为根本没执行到 list 命令），最关键的是输出里的 `LOG_LEN` 值等于 0，证明被调试语句一次都没执行就被 EOF 中止了。`quit_command_aborts_debuggee_cleanly=true` 在父进程里用 `quit\n` 验证同样结论：do_quit 与 do_EOF 走同一套 set_quit 路径，内部 BdbQuit 被 Bdb.run 捕获，log 依然为空，sys.gettrace() 在 finally 里被恢复成调试前的值，绝不会向外逃逸 BdbQuit 或留下全局追踪钩子。

## 常见报错与排查对照

下表汇总脚本化驱动 pdb 时最容易误判的七类典型现象，覆盖接口层级混淆、参数关键字拼错、EOF 静默中止、list 输出误读、初始停顿顺序与全局断点污染，便于在 CI 排错时对照定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| pdb.Pdb 实例上调用 post_mortem 报 AttributeError | post_mortem 是 pdb 模块级函数，Pdb 类与实例上都没有该方法 | 改用 pdb.post_mortem(sys.exc_info()[2])，或用实例先 reset 再调公开 interaction 方法 |
| 调用 pdb.post_mortem(tb=...) 报 TypeError | 该函数唯一位置形参名是 t 不是 tb，传 tb 关键字不被接受 | 位置传参 pdb.post_mortem(tb_obj)，或写关键字 t=tb_obj，或传异常对象本身 |
| 空 StringIO 下会话 rc=0 但业务代码没跑 | stdin EOF 触发 do_EOF 与 set_quit，内部 BdbQuit 被 Bdb.run 吞掉并中止目标 | 不要把退出码当执行成功证据；显式给足 continue 命令并断言业务副作用或完成标记 |
| 会话输出出现 [EOF] 但 StringIO 还有命令 | list 命令列到被调试源文件末尾时会打印 [EOF]，与输入流 EOF 无关 | 检查前后行是否是源码列表；若想看更长窗口可分段指定行号范围执行 list |
| list 只打印一个 [EOF] 没有源码行 | 当前停在 run 初始 <string> 虚拟文件帧，linecache 在磁盘找不到对应文件 | 先用 continue 进入磁盘上真实 .py 文件的函数帧再执行 list，确保源码文件已落盘 |
| set_break 后第一条 p 命令打印 NameError | d.run 开头先停在 <string> 首行，d.runcall 先停在函数入口行，还没到断点行 | 在 StringIO 命令串开头先写一行 continue 越过初始停顿，再发变量打印命令 |
| 同一进程后建的 Pdb 会话意外在旧行停下 | Bdb 构造时通过 _load_breaks 继承类级 Breakpoint.bplist 中的历史断点 | 每个独立会话结束调用 clear_all_breaks 清理，或避免同进程混用多个共享断点的实例 |

## 断点全局共享、流隔离与事后调试生命周期

进阶脚本针对标准库 pdb、bdb、cmd 三层协作中最容易踩坑的深层机制做断言：post_mortem 的精确函数签名与模块级层级、子进程管道下的事后分析完整输出、不走子进程时实例 reset 与 interaction 的生命周期约束、Bdb 断点在实例间的全局共享与交叉清理后果、未捕获异常是否穿透 run、被调试代码 print 的输出流向，以及条件断点和临时断点的精确行为。

```python
import contextlib
import inspect
import io
import os
import pdb
import re
import signal
import subprocess
import sys
import tempfile
import bdb
from pathlib import Path

CALC_SRC = (
    'def helper(v):\n'
    '    return v * 2\n'
    '\n'
    'def calc(n):\n'
    '    x = 0\n'
    '    for i in range(n):\n'
    '        x = x + i\n'
    '    y = helper(x)\n'
    '    return y\n'
)
CRASH_SRC = (
    'def crash_calc(n):\n'
    '    a = n + 0\n'
    '    z = a * 2\n'
    "    raise RuntimeError('PM_BOOM')\n"
)
LONG_SRC = 'def long_fn(n):\n' + ''.join(f'    a{i} = n + {i}\n' for i in range(18)) + '    return a0\n'

results = []


def check(name, fn):
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((name, ok))


def norm(text, path):
    return text.replace(os.path.normcase(str(path)), '<F>').replace(str(path), '<F>')


def run_session(path, src, stdin_text, stmt='calc(5)', mode='run', arg=None):
    d = pdb.Pdb(stdin=io.StringIO(stdin_text), stdout=io.StringIO(), nosigint=True, readrc=False)
    g = {'__file__': str(path), '__name__': 'calc_target'}
    exec(compile(src, str(path), 'exec'), g)
    ret = None
    err = None
    try:
        if mode == 'run':
            ret = d.run(stmt, g, g)
        elif mode == 'runeval':
            ret = d.runeval(stmt, g, g)
        elif mode == 'runcall':
            ret = d.runcall(g[stmt], arg)
        else:
            raise ValueError('bad mode')
    except Exception as exc:
        err = exc
    finally:
        out = d.stdout.getvalue()
        d.clear_all_breaks()
    return ret, err, norm(out, path), g

def a1():
    d = pdb.Pdb(stdin=io.StringIO(''), stdout=io.StringIO(), nosigint=True, readrc=False)
    params = list(inspect.signature(pdb.post_mortem).parameters)
    e_kw = None
    try:
        pdb.post_mortem(tb=None)
    except Exception as exc:
        e_kw = exc
    e_val = None
    try:
        pdb.post_mortem()
    except Exception as exc:
        e_val = exc
    return (
        not hasattr(d, 'post_mortem') and not hasattr(pdb.Pdb, 'post_mortem')
        and hasattr(d, 'set_break') and hasattr(d, 'set_continue') and hasattr(d, 'interaction')
        and params == ['t']
        and isinstance(e_kw, TypeError) and 'unexpected keyword argument' in str(e_kw)
        and isinstance(e_val, ValueError) and str(e_val) == 'A valid traceback must be passed if no exception is being handled'
    )


def a2():
    with tempfile.TemporaryDirectory() as td:
        p2 = Path(td) / 'crash_target.py'
        p2.write_text(CRASH_SRC, encoding='utf-8')
        child = (
            'import pdb, sys\n'
            f'src = {CRASH_SRC!r}\n'
            f'path = {str(p2)!r}\n'
            'g = {}\n'
            'exec(compile(src, path, "exec"), g)\n'
            'try:\n'
            '    g["crash_calc"](7)\n'
            'except RuntimeError:\n'
            '    pdb.post_mortem(sys.exc_info()[2])\n'
            'print("AFTER_PM_OK")\n'
        )
        r = subprocess.run([sys.executable, '-X', 'utf8', '-c', child], input='p z\np n\ncontinue\n', capture_output=True, text=True, timeout=10)
        lines = norm(r.stdout, p2).splitlines()
        exp = ['> <F>(4)crash_calc()', "-> raise RuntimeError('PM_BOOM')", '(Pdb) 14', '(Pdb) 7', '(Pdb) AFTER_PM_OK']
        return r.returncode == 0 and r.stderr == '' and lines == exp


def a3():
    with tempfile.TemporaryDirectory() as td:
        p2 = Path(td) / 'crash_target.py'
        p2.write_text(CRASH_SRC, encoding='utf-8')
        base_child = (
            'import pdb, sys\n'
            f'src = {CRASH_SRC!r}\n'
            f'path = {str(p2)!r}\n'
            'g = {}\n'
            'exec(compile(src, path, "exec"), g)\n'
            'try:\n'
            '    g["crash_calc"](7)\n'
            'except RuntimeError as e:\n'
            '    CALL\n'
            'print("AFTER_PM_OK")\n'
        )
        r1 = subprocess.run(
            [sys.executable, '-X', 'utf8', '-c', base_child.replace('CALL', 'pdb.post_mortem()')],
            input='p z\nquit\n', capture_output=True, text=True, timeout=10,
        )
        r2 = subprocess.run(
            [sys.executable, '-X', 'utf8', '-c', base_child.replace('CALL', 'pdb.post_mortem(e)')],
            input='p z\ncontinue\n', capture_output=True, text=True, timeout=10,
        )
        ok1 = r1.returncode == 0 and r1.stderr == '' and '(Pdb) 14' in r1.stdout.splitlines() and 'AFTER_PM_OK' in r1.stdout
        ok2 = r2.returncode == 0 and r2.stderr == '' and '(Pdb) 14' in r2.stdout.splitlines() and 'AFTER_PM_EXC' not in r2.stdout and 'AFTER_PM_OK' in r2.stdout
        return ok1 and ok2


def a4():
    with tempfile.TemporaryDirectory() as td:
        p2 = Path(td) / 'crash_target.py'
        p2.write_text(CRASH_SRC, encoding='utf-8')
        g = {}
        exec(compile(CRASH_SRC, str(p2), 'exec'), g)
        tb = None
        try:
            g['crash_calc'](7)
        except RuntimeError as exc:
            tb = exc.__traceback__
        d1 = pdb.Pdb(stdin=io.StringIO('p z\np n\ncontinue\n'), stdout=io.StringIO(), nosigint=True, readrc=False)
        d1.reset()
        ret1 = d1.interaction(None, tb)
        lines1 = norm(d1.stdout.getvalue(), p2).splitlines()
        exp = ['> <F>(4)crash_calc()', "-> raise RuntimeError('PM_BOOM')", '(Pdb) 14', '(Pdb) 7', '(Pdb) ']
        d2 = pdb.Pdb(stdin=io.StringIO('continue\n'), stdout=io.StringIO(), nosigint=True, readrc=False)
        e2 = None
        try:
            d2.interaction(None, tb)
        except Exception as exc:
            e2 = exc
        finally:
            d2.clear_all_breaks()
        return (
            ret1 is None and lines1 == exp and d1.curframe is None
            and isinstance(e2, AttributeError) and 'botframe' in str(e2)
        )


def a5():
    d0 = pdb.Pdb(stdin=io.StringIO(''), stdout=io.StringIO(), nosigint=True, readrc=False)
    d0.clear_all_breaks()
    d1 = pdb.Pdb(stdin=io.StringIO(''), stdout=io.StringIO(), nosigint=True, readrc=False)
    sb = d1.set_break(str(P_CALC), 5)
    d2 = pdb.Pdb(stdin=io.StringIO(''), stdout=io.StringIO(), nosigint=True, readrc=False)
    try:
        inherited = d2.get_break(str(P_CALC), 5)
        in_all_breaks = os.path.normcase(str(P_CALC)) in d2.get_all_breaks()
        clr = d2.clear_all_breaks()
        stale_local = d1.get_break(str(P_CALC), 5) and d1.get_file_breaks(str(P_CALC)) == [5]
        e_gb = None
        try:
            d1.get_breaks(str(P_CALC), 5)
        except Exception as exc:
            e_gb = exc
        bplist_empty = len(bdb.Breakpoint.bplist) == 0
        return sb is None and inherited and in_all_breaks and clr is None and stale_local and type(e_gb) is KeyError and bplist_empty
    finally:
        d1.clear_all_breaks()
        d2.clear_all_breaks()


def a6():
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 'child_eof.py'
        p.write_text(CALC_SRC, encoding='utf-8')
        child = (
            'import io, pdb\n'
            f'src = {CALC_SRC!r}\n'
            f'path = {str(p)!r}\n'
            'import sys\n'
            'cmd = sys.argv[1]\n'
            'log = []\n'
            'g = {"__file__": path, "log": log}\n'
            'exec(compile(src, path, "exec"), g)\n'
            'g["probe_target"] = lambda: log.append("done")\n'
            'd = pdb.Pdb(stdin=io.StringIO(cmd), stdout=io.StringIO(), nosigint=True, readrc=False)\n'
            'ret = d.run("probe_target()", g, g)\n'
            'print("LOG=" + ",".join(log))\n'
            'print("RET_NONE=" + str(ret is None))\n'
        )
        r_empty = subprocess.run([sys.executable, '-X', 'utf8', '-c', child, ''], capture_output=True, text=True, timeout=10)
        r_cont = subprocess.run([sys.executable, '-X', 'utf8', '-c', child, 'continue\n'], capture_output=True, text=True, timeout=10)
        return (
            r_empty.returncode == 0 and r_empty.stderr == '' and r_empty.stdout.splitlines() == ['LOG=', 'RET_NONE=True']
            and r_cont.returncode == 0 and r_cont.stderr == '' and r_cont.stdout.splitlines() == ['LOG=done', 'RET_NONE=True']
        )


def a7():
    g = {'__file__': str(P_CALC)}
    exec(compile(CALC_SRC, str(P_CALC), 'exec'), g)
    def boom():
        raise ValueError('TARGET_ERR')
    g['boom'] = boom
    d = pdb.Pdb(stdin=io.StringIO('continue\n'), stdout=io.StringIO(), nosigint=True, readrc=False)
    trace_before = sys.gettrace()
    e = None
    try:
        d.run('boom()', g, g)
    except Exception as exc:
        e = exc
    finally:
        d.clear_all_breaks()
    txt = d.stdout.getvalue()
    return (
        type(e) is ValueError and str(e) == 'TARGET_ERR'
        and 'Traceback' not in txt and 'ValueError' not in txt
        and sys.gettrace() == trace_before
    )


def a8():
    def target_print():
        print('TARGET_PRINT')
        return 7
    g = {'__file__': str(P_CALC), 'target_print': target_print}
    d = pdb.Pdb(stdin=io.StringIO('continue\n'), stdout=io.StringIO(), nosigint=True, readrc=False)
    cap = io.StringIO()
    try:
        with contextlib.redirect_stdout(cap):
            ret = d.runcall(target_print)
    finally:
        d.clear_all_breaks()
    pdb_txt = d.stdout.getvalue()
    bare_lines = [ln for ln in pdb_txt.splitlines() if ln == 'TARGET_PRINT']
    return ret == 7 and cap.getvalue() == 'TARGET_PRINT\n' and len(bare_lines) == 0 and pdb_txt.endswith('(Pdb) ')


def a9():
    d = pdb.Pdb(stdin=io.StringIO('continue\np i\np x\ncontinue\n'), stdout=io.StringIO(), nosigint=True, readrc=False)
    try:
        g = {'__file__': str(P_CALC), '__name__': 'calc_target'}
        exec(compile(CALC_SRC, str(P_CALC), 'exec'), g)
        sb = d.set_break(str(P_CALC), 7, cond='i == 3')
        ret = d.runcall(g['calc'], 5)
        lines = norm(d.stdout.getvalue(), P_CALC).splitlines()
        stripped = [ln.strip() for ln in lines]
        p3_idx = [i for i, ln in enumerate(stripped) if ln == '(Pdb) 3']
        arrow_idx = [i for i, ln in enumerate(lines) if ln == '-> x = x + i']
        ok_order = len(arrow_idx) == 1 and len(p3_idx) == 2 and arrow_idx[0] < p3_idx[0] < p3_idx[1]
        return sb is None and ret == 20 and ok_order
    finally:
        d.clear_all_breaks()


def a10():
    d = pdb.Pdb(stdin=io.StringIO('continue\ncontinue\n'), stdout=io.StringIO(), nosigint=True, readrc=False)
    try:
        g = {'__file__': str(P_CALC), '__name__': 'calc_target'}
        exec(compile(CALC_SRC, str(P_CALC), 'exec'), g)
        sb = d.set_break(str(P_CALC), 9, temporary=True)
        has_before = d.get_break(str(P_CALC), 9)
        ret = d.runcall(g['calc'], 5)
        has_after = d.get_break(str(P_CALC), 9)
        txt = norm(d.stdout.getvalue(), P_CALC)
        lines = txt.splitlines()
        del_lines = [ln for ln in lines if 'Deleted breakpoint ' in ln and 'at <F>:9' in ln]
        return (
            sb is None and has_before and not has_after and ret == 20
            and len(del_lines) == 1 and '-> return y' in lines
        )
    finally:
        d.clear_all_breaks()


with tempfile.TemporaryDirectory() as TD:
    P_CALC = Path(TD) / 'calc_target.py'
    P_CALC.write_text(CALC_SRC, encoding='utf-8')

    check('api_layer_post_mortem_module_level', a1)
    check('subprocess_post_mortem_pipe_exact', a2)
    check('post_mortem_default_and_exc_arg', a3)
    check('inprocess_pm_reset_interaction_lifecycle', a4)
    check('breakpoints_shared_across_instances', a5)
    check('empty_eof_vs_continue_child_exit_both_zero', a6)
    check('target_exception_escapes_run_trace_restored', a7)
    check('target_print_bypasses_pdb_stdout', a8)
    check('conditional_break_cond_i_eq_3', a9)
    check('temporary_break_auto_deleted', a10)

assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
api_layer_post_mortem_module_level=true
subprocess_post_mortem_pipe_exact=true
post_mortem_default_and_exc_arg=true
inprocess_pm_reset_interaction_lifecycle=true
breakpoints_shared_across_instances=true
empty_eof_vs_continue_child_exit_both_zero=true
target_exception_escapes_run_trace_restored=true
target_print_bypasses_pdb_stdout=true
conditional_break_cond_i_eq_3=true
temporary_break_auto_deleted=true
```

第一组梳理 post_mortem 的接口层级与传参细节。`api_layer_post_mortem_module_level=true` 断言实例 d 与类 Pdb 上都不存在 post_mortem 属性，而实例上具备 set_break、set_continue、interaction 方法；用 inspect 读取 `pdb.post_mortem` 签名，形参列表精确等于 `['t']`。因此传关键字 tb 会触发 TypeError 并提示 Did you mean t（断言只检查固定的 unexpected keyword argument 子串），而在不在任何 except 块里调用无参 `pdb.post_mortem()` 则因 `sys.exception()` 为空抛出 ValueError，消息精确为 A valid traceback must be passed if no exception is being handled。

`subprocess_post_mortem_pipe_exact=true` 在子进程里定义五行崩溃函数 crash_calc（n 为 7 时第 3 行先算出 z = 14，第 4 行 raise RuntimeError），用 `pdb.post_mortem(sys.exc_info()[2])` 进入事后调试并管道喂入 p z、p n、continue。子进程退出码为 0、stderr 为空，把路径段统一替换成 `<F>` 后的五行输出精确等于 `['> <F>(4)crash_calc()', "-> raise RuntimeError('PM_BOOM')", '(Pdb) 14', '(Pdb) 7', '(Pdb) AFTER_PM_OK']`：既能看到崩溃时抛异常的箭头行，又证实崩溃发生在 z 赋值之后，所以局部变量 z 保留了计算结果 14，且 continue 让 post_mortem 干净返回、后续 AFTER_PM_OK 正常执行。`post_mortem_default_and_exc_arg=true` 补充验证：在 except 块里直接写省略参数的 `pdb.post_mortem()` 会自动取当前异常，Python 3.13 的 post_mortem 也支持直接传异常对象 `pdb.post_mortem(e)`，两种方式都以 rc=0 跑完并正常执行到后面的收尾语句。

`inprocess_pm_reset_interaction_lifecycle=true` 给出不开子进程也能用 StringIO 做事后分析的公开接口路径。阅读标准库可知 post_mortem 内部核心只有两句：`pdb_instance.reset()` 和 `pdb_instance.interaction(None, t)`。我们在实例上手动先调 reset 再调 interaction(None, tb)，返回 None，输出五行与上面完全同构（末行停在干净的 `(Pdb) ` 提示符），会话结束后 `d.curframe` 已被 forget 清理回 None。作为对照，如果在新 Pdb 实例上跳过 reset 直接调 interaction 并在里面发 continue，set_continue 访问 self.botframe 时会抛 AttributeError（消息含 botframe 属性名），因为 botframe 只在 reset 或追踪启动时才初始化——这正是官方私有辅助函数先调 reset 的原因。

第二组揭示 `Bdb` 断点全局表带来的隐蔽耦合，这是多会话脚本最值得警惕的反直觉点。`breakpoints_shared_across_instances=true` 先清空全局断点，在 d1 上对第 5 行 set_break（返回 None），随后新建的 d2 实例一构造出来 `get_break` 就已经为 True，因为 `Bdb.__init__` 会调 `_load_breaks()` 把类级 `Breakpoint.bplist` 里的所有断点行号复制进新实例的 `self.breaks`。接着在 d2 上调用 `clear_all_breaks()`（返回 None），它删除了全局 bpbynumber 里的断点对象并清空类级 bplist（长度归 0），却只重置了 d2 自己的 breaks 字典；结果 d1 本地缓存还没清，`d1.get_break` 仍返回 True、`get_file_breaks` 仍是 `[5]`，可调用 `d1.get_breaks(path, 5)` 时因为先去查本地 self.breaks 通过后去索引已删除的全局 `Breakpoint.bplist` 而抛出 KeyError！所以在同一进程跑多个 Pdb 会话时，切忌依赖各自独立的断点视图互不干扰，最好在独立子进程里隔离会话，或统一用一个实例并及时清理。

第三组验证调试器对外围异常与输出流的边界隔离。`empty_eof_vs_continue_child_exit_both_zero=true` 用两个子进程分别喂空字符串和 `continue\n` 跑同一个带副作用 lambda 的 d.run，两次子进程都是 rc=0、stderr 为空、d.run 返回 None，但第一行输出的 `LOG` 值分别为空字符串和 done，把「rc=0 不代表被调试代码执行完成」用可复现对照摆在了明面上。`target_exception_escapes_run_trace_restored=true` 证明被调试代码抛出的 ValueError 会直接穿透 d.run 抛给调用者（Bdb.run 只捕获 BdbQuit），调试器 stdout 缓冲里不会出现 Traceback 文本，同时原 sys.gettrace 状态已在 finally 中恢复。`target_print_bypasses_pdb_stdout=true` 则纠正「传了 stdout 就能捕获被调试代码全部 print」的误解：target 函数内部的 print 原样写进了外层 contextlib.redirect_stdout 捕获的真实标准输出，d.stdout 里只有函数帧提示与命令提示符，没有任何独立的 TARGET_PRINT 输出行。因此如果业务函数自己会打印日志，外层也要用 contextlib.redirect_stdout 或子进程管道一并接管，否则这些输出会混进沙盒脚本自己的标准输出里。

第四组验证编程式断点的条件与临时模式。`conditional_break_cond_i_eq_3=true` 用 set_break 在第 7 行循环体传入 `cond` 条件表达式（仅当 i 等于 3 时为真），配合 runcall 与前置 continue 越过入口停顿：runcall 最终返回计算值 20（x 累加到 10 后经 helper 翻倍），调试输出里只在 i=3 那一轮停在 `-> x = x + i` 箭头行一次，随后两次 `(Pdb) 3` 分别是 p i 和 p x——x 为 3 是因为第 3 轮尚未执行本轮的加法，前面只累加了 0、1、2。`temporary_break_auto_deleted=true` 把第 9 行断点的 `temporary` 参数置真：设置后 get_break 为真，run 命中一次后自动删除并打印带 Deleted breakpoint 字样的提示行，跑完 runcall 后 get_break 变为假，而函数本身完整执行并返回 20。

## 注意事项与适用边界

- 在 Windows 上做路径断言要注意 Pdb 的 canonic 会把文件路径规范化并转成小写盘符与目录名，而临时目录名每次运行都随机变化；正文脚本一律把规范化路径替换为占位符再比对固定行，或只断言箭头源码行与局部变量值等固定子串。
- 构造 Pdb 传入自定义 stdout 后会从内存缓冲逐行读命令，请同时加上 nosigint 为 True 与 readrc 为 False：前者不改宿主进程中断信号，后者阻止本机 pdbrc 脚本注入额外命令。
- 任何非受控或长循环的调试会话都建议在子进程里用 subprocess.run 加 timeout 参数执行，不要直接在主流程里裸调；StringIO 内若触发死循环命令（例如反复 list 或条件断点密集命中）也会不断消耗命令串并占用内存。
- Pdb 实例结束会话后要及时调用 clear_all_breaks 清理断点，并注意该方法清理的是全局断点表而非仅当前实例缓存；最稳妥的工程隔离方式是每次自动化调试都在独立子进程中创建并使用一个 Pdb 实例，跑完随进程退出彻底释放。

