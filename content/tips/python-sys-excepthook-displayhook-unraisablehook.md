---
title: Python 三钩子实测：下划线覆盖、SystemExit 绕过与不可抛出异常
slug: python-sys-excepthook-displayhook-unraisablehook
summary: 实测 sys 三钩子契约：displayhook 覆盖下划线变量，SystemExit 不触发 excepthook。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-14'
publishedAt: '2026-08-14'
tags:
- python
- sys
- excepthook
- cpython
- gc
---

本文用 Python 3.13.10 本机实测拆解 sys.excepthook、sys.displayhook 与 sys.unraisablehook 三个解释器级回调的真实调用契约、参数结构和触发边界。

很多关于 Python 钩子与调试排障的教程停留在「替换函数就能拦截所有异常」的层面，一旦落到 CLI 工具、交互式 REPL 封装或资源析构场景就会连续踩坑：明明替换了 sys.excepthook，调用 sys.exit 的进程却一声不吭地退出；明明 hook 里记录了异常，默认的 Traceback 却彻底消失；在普通脚本里读取 sys.last_exc 直接抛出 AttributeError，到了交互式解释器里它却又神奇地存在。更隐蔽的是 unraisablehook 收到的参数既不是普通异常元组，也不是能随手实例化的数据类，它的 object 字段在我们实测的两类典型来源里甚至都不是出问题的对象实例。

本篇所有数字、字节文本与报错消息都来自 Windows 本机 Python 3.13.10 的独立子进程、管道驱动的真交互 REPL 以及当前进程的硬断言，没有用「文档大意」代替实测值。我们会把三个钩子对应的 sys.__excepthook__、sys.__displayhook__、sys.__unraisablehook__ 原始备份的作用一并讲清：它们是测试后恢复现场、自定义上报后继续打印人类可读堆栈的锚点，而不是仅供查看的只读副本。基础脚本与进阶脚本都把钩子替换放在受保护的恢复逻辑里，并在最后断言三个钩子与初始备份逐一同一、测试期间写入的 builtins._ 已清理。

为了让边界清晰，线程库自己的 threading.excepthook 只在这里一句话划界：它处理线程函数未捕获异常，不替代主解释器的 sys.excepthook；sys.settrace 以及 bdb、pdb 的逐行追踪属于调试器体系，也不属于本文讨论范围。全文聚焦的是解释器主循环、顶层未捕获异常分发、交互表达式结果打印和 GC 收尾边界这四条真实路径上的回调行为，以及如何在生产代码里设计既不吞错误、也不把正常退出码误判成崩溃的钩子逻辑。

## 操作与核心参数

下面这段 coreCode 可以在任意空目录用 Python 3.13 直接运行，所有测试输出都先被捕获或转成断言，运行结束时只在标准输出留下 6 行固定英文标签结果，标准错误保持完全干净。前两部分演示 displayhook 对 repr 与 builtins._ 的处理，以及手动调用 excepthook 时传入的三元组；中间两部分在临时目录中启动带 -X utf8 的子进程，对照 sys.exit(7) 与普通 RuntimeError 在自定义 hook 下的退出码和 stderr；最后一部分用 __del__ 抛错触发 unraisablehook 并检查收到的记录类型。

阅读输出时重点看两个对照：systemexit_rc=7 hook_bypassed=True 说明主动退出完全不进自定义 hook，而 uncaught_rc=1 custom_hook_only=True 说明普通异常只留下了自定义文本、没有默认 Traceback。unraisable_args 打印的元组三元组里第一个元素是类型名 UnraisableHookArgs，第三个布尔值对应 err_msg 为 None 的判断。代码最外层 finally 会无条件把三个钩子写回 sys.__ 开头的原始备份并清理 builtins._，所以即使你在里面追加自己的实验也不怕污染后续代码。

```python
import builtins, contextlib, gc, io, subprocess, sys, tempfile

try:
    lines = []
    with contextlib.redirect_stdout(io.StringIO()) as b1:
        sys.displayhook('hi')
    assert b1.getvalue() == "'hi'\n" and builtins._ == 'hi'
    lines.append('displayhook_str=' + repr(b1.getvalue()))
    builtins._ = 'kept'
    with contextlib.redirect_stdout(io.StringIO()) as b2:
        sys.displayhook(None)
    assert builtins._ == 'kept' and b2.getvalue() == ''
    del builtins._
    lines.append('displayhook_none_keeps_under=True')
    seen, old_ex = [], sys.excepthook
    sys.excepthook = lambda et, ev, tb: seen.append(et.__name__ + ':' + str(ev))
    try:
        raise ValueError('boom')
    except ValueError as e:
        sys.excepthook(type(e), e, e.__traceback__)
    sys.excepthook = old_ex
    assert seen == ['ValueError:boom'] and sys.excepthook is sys.__excepthook__
    lines.append('manual_excepthook=' + seen[0])
    c_se = "import sys\nsys.excepthook=lambda *a: sys.stderr.write('H\\n')\nsys.exit(7)\n"
    c_un = "import sys\nsys.excepthook=lambda et,ev,tb: sys.stderr.write('C:'+et.__name__+'\\n')\nraise RuntimeError()\n"
    with tempfile.TemporaryDirectory() as td:
        r_se = subprocess.run([sys.executable, '-X', 'utf8', '-c', c_se], cwd=td, capture_output=True, text=True, timeout=30)
        r_un = subprocess.run([sys.executable, '-X', 'utf8', '-c', c_un], cwd=td, capture_output=True, text=True, timeout=30)
    assert r_se.returncode == 7 and r_se.stderr == ''
    assert r_un.returncode == 1 and r_un.stderr == 'C:RuntimeError\n'
    lines.append('systemexit_rc=7 hook_bypassed=True')
    lines.append('uncaught_rc=1 custom_hook_only=True')
    unr = []
    class Box:
        def __del__(self): raise RuntimeError('drop_err')
    sys.unraisablehook = lambda a: unr.append((type(a).__name__, a.exc_type.__name__, a.err_msg is None))
    b = Box()
    del b
    gc.collect()
    sys.unraisablehook = sys.__unraisablehook__
    assert unr == [('UnraisableHookArgs', 'RuntimeError', True)]
    lines.append('unraisable_args=' + repr(unr[0]))
    print('\n'.join(lines))
finally:
    sys.excepthook = sys.__excepthook__
    sys.displayhook = sys.__displayhook__
    sys.unraisablehook = sys.__unraisablehook__
    if '_' in builtins.__dict__:
        del builtins._
```

| 本机实测行为与边界 | 调用方与传入契约 | 本机实测行为与边界 |
|---|---|---|
| sys.displayhook(value) | 交互式 single 模式表达式求值出非赋值结果时由解释器调用，也可手动调用 | 非 None 打印 repr 加换行并无条件覆盖 builtins._；None 不输出也不改动下划线变量 |
| builtins._ | 默认 displayhook 写入的内建命名空间变量 | 用户手动改过后仍会被下一次非 None 显示无条件覆盖，不执行第三方 REPL 的保护策略 |
| sys.excepthook(exc_type, exc_value, exc_traceback) | 顶层未捕获普通异常由解释器调用；也可在捕获后手动传入三参数 | 首参是异常类本身而非实例；自定义 hook 完全接管默认回溯打印，退出码仍为 1 |
| sys.__excepthook__ | 默认未捕获异常钩子，也是恢复现场与转发堆栈用的原始引用 | 把格式化回溯写到 stderr 而非 stdout；在非交互脚本中调用它也不会创建 last_exc |
| sys.unraisablehook(args) | 析构或 weakref 回调等无法向调用帧抛异常的边界由解释器调用 | 收到不可外部实例化的 UnraisableHookArgs；自定义 hook 不转发时默认 stderr 诊断不再出现 |
| sys.last_exc 与 last_type 等 | 仅由交互式解释器循环在调用 excepthook 之前写入 | 普通脚本与非交互子进程恒不存在；last_value 指向异常实例本身而非消息字符串 |
| sys.__displayhook__ 等三个备份 | 解释器启动时保存的初始内建钩子引用 | 初始时与对应工作钩子 is 同一；恢复后 is 判断重新为 True，类型为内建方法 |

## 为命令行服务与交互控制台分别设计异常兜底上报钩子

假设你在维护一个同时提供命令行入口和内嵌交互控制台的 Python 工具：线上运维希望未捕获异常进入统一告警通道，但又不能在终端里丢掉可读的调用栈；平台团队还想在交互控制台里给输入了表达式的用户返回结构化值，并在后台悄悄捕获对象销毁阶段的析构错误。最直觉的做法是在程序入口写几个全局赋值把三个钩子一起替换掉，然后靠 sys.last_exc 找最近一次异常、靠 except 包住 sys.exit 或者把退出码也当成未捕获异常统计。按本文实测结果，这套写法会在三处关键地方失灵。

正确的落地步骤应当按入口类型拆开设计。第一步是在 CLI 入口区分「主动状态码退出」与「未捕获崩溃」：因为 sys.exit 抛出的 SystemExit 由解释器顶层运行循环按退出控制流处理，自定义 sys.excepthook 一次都不会收到，所以 CLI 业务层应该显式捕获自己业务定义的退出异常或让 main 函数返回整数状态码再交给 sys.exit，而不是指望 excepthook 收集退出原因；反过来，真正未捕获的 RuntimeError 会带着退出码 1 进入 excepthook，此时 hook 内先用 exc_type.__name__ 和 exc_value.args 生成结构化日志字段，再显式调用 sys.__excepthook__(exc_type, exc_value, tb) 保留完整人类可读回溯。KeyboardInterrupt 同样会进入 excepthook 且返回非零退出码，若希望 Ctrl+C 不打堆栈，可以在 hook 里按 exc_type 判断后只写一行简短提示而不调用默认钩子。

第二步是区分交互与非交互环境的最近异常读取方式：不要在普通脚本里假定 sys.last_exc 存在，需要把异常交给后续逻辑处理时直接在 except 块里保存局部变量或业务上下文；只有在确认运行真交互 REPL 时才依赖 sys.last_*，而且要记住它们由交互循环在调用你的 hook 之前就更新完毕，因此在自定义 excepthook 内部读到的已经是当前这次异常。第三步是处理 displayhook 与 unraisablehook 的副作用：如果你的交互环境还要允许用户使用第三方增强 REPL 习惯的 `_`，自定义 displayhook 就应当自己决定是否以及何时写 builtins._，因为原生 __displayhook__ 是无条件覆盖；而挂接 unraisablehook 用于收集 __del__ 或 weakref 回调错误时，上报代码本身必须极简、不抛新异常，并考虑是否调用 __unraisablehook__ 保留 stderr 痕迹——只收集不转发会让原本印在终端上的「Exception ignored」彻底消失，变成只有监控系统才看得见的静默错误。

把这三步组合起来，预期的结果是：sys.exit(7) 以退出码 7 静默结束且不会触发崩溃告警；未捕获 ValueError 以退出码 1 结束，告警系统收到结构化事件，终端仍能看到标准 Traceback；Ctrl+C 走独立分支且退出码非零；交互 REPL 中自定义 displayhook 收到每个非赋值表达式的值，__del__ 里的错误进入你的缓冲队列并带有准确的异常类型与回溯对象。整套流程不需要任何第三方依赖，所有关键假设都可以用本文 basic 与 adv 脚本里的子进程断言在发布前自动复核。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import builtins
import contextlib
import dis
import io
import subprocess
import sys
import tempfile

results = {}
errors = {}


def record(key, fn):
    try:
        ok = bool(fn())
        if not ok:
            errors[key] = 'condition returned False'
    except Exception as exc:
        ok = False
        errors[key] = type(exc).__name__ + ': ' + str(exc)
    results[key] = ok


def t_init():
    return (
        sys.excepthook is sys.__excepthook__
        and sys.displayhook is sys.__displayhook__
        and sys.unraisablehook is sys.__unraisablehook__
        and type(sys.excepthook).__name__ == 'builtin_function_or_method'
        and type(sys.displayhook).__name__ == 'builtin_function_or_method'
        and type(sys.unraisablehook).__name__ == 'builtin_function_or_method'
    )


def t_disp_none():
    try:
        if '_' in builtins.__dict__:
            del builtins._
        with contextlib.redirect_stdout(io.StringIO()) as b1:
            sys.displayhook(None)
        first = b1.getvalue() == '' and '_' not in builtins.__dict__
        builtins._ = 'keep_me'
        with contextlib.redirect_stdout(io.StringIO()) as b2:
            sys.displayhook(None)
        second = b2.getvalue() == '' and builtins._ == 'keep_me'
        return first and second
    finally:
        if '_' in builtins.__dict__:
            del builtins._


def t_disp_repr():
    try:
        builtins._ = 'user_set'
        with contextlib.redirect_stdout(io.StringIO()) as b1:
            sys.displayhook(42)
        c1 = b1.getvalue() == '42\n' and builtins._ == 42
        with contextlib.redirect_stdout(io.StringIO()) as b2:
            sys.displayhook('hi')
        c2 = b2.getvalue() == "'hi'\n" and builtins._ == 'hi'
        builtins._ = 'user_set_again'
        with contextlib.redirect_stdout(io.StringIO()) as b3:
            sys.displayhook([1, 2])
        c3 = b3.getvalue() == '[1, 2]\n' and builtins._ == [1, 2]
        return c1 and c2 and c3
    finally:
        if '_' in builtins.__dict__:
            del builtins._


def t_single_calls():
    calls = []
    old = sys.displayhook
    try:
        sys.displayhook = lambda v: calls.append(v)
        g1 = {}
        exec(compile('6 * 7', '<core>', 'single'), g1)
        exec(compile('assigned_only = 5', '<core>', 'single'), g1)
        return calls == [42] and g1.get('assigned_only') == 5 and '_' not in g1
    finally:
        sys.displayhook = old


def t_single_bc():
    ops = [i.opname for i in dis.get_instructions(compile('6 * 7', '<core>', 'single'))]
    intr = any('PRINT' in str(x) for x in getattr(dis, '_intrinsic_1_descs', []))
    return 'CALL_INTRINSIC_1' in ops and 'PRINT_EXPR' not in ops and intr


def t_ex_args():
    seen = []
    old = sys.excepthook
    try:
        sys.excepthook = lambda et, ev, tb: seen.append((et, ev, tb))
        try:
            raise ValueError('boom')
        except ValueError as e:
            tb = e.__traceback__
            sys.excepthook(type(e), e, tb)
            et, ev, got_tb = seen[0]
            return (
                len(seen) == 1
                and et is ValueError
                and type(et) is type
                and ev is e
                and ev.args == ('boom',)
                and got_tb is tb
                and got_tb.tb_lineno > 0
            )
    finally:
        sys.excepthook = old


def t_default_ex():
    with contextlib.redirect_stderr(io.StringIO()) as eb:
        try:
            raise ValueError('def_boom')
        except ValueError as e:
            sys.__excepthook__(type(e), e, e.__traceback__)
    txt = eb.getvalue()
    with contextlib.redirect_stdout(io.StringIO()) as ob:
        with contextlib.redirect_stderr(io.StringIO()) as eb2:
            try:
                raise KeyError('k2')
            except KeyError as e:
                sys.excepthook(type(e), e, e.__traceback__)
        second = "'KeyError'" in eb2.getvalue() or 'KeyError' in eb2.getvalue()
    return (
        txt.startswith('Traceback (most recent call last):\n')
        and txt.endswith('ValueError: def_boom\n')
        and ob.getvalue() == ''
        and second
    )


def t_subproc():
    with tempfile.TemporaryDirectory() as td:
        se_code = "import sys\nsys.excepthook = lambda *a: sys.stderr.write('HOOK_FIRED\\n')\nsys.exit(7)\n"
        r_se = subprocess.run([sys.executable, '-X', 'utf8', '-c', se_code], cwd=td, capture_output=True, text=True, timeout=30)
        run_code = "import sys\nsys.excepthook = lambda et, ev, tb: sys.stderr.write('CAUGHT:' + et.__name__ + '\\n')\nraise RuntimeError('r1')\n"
        r_run = subprocess.run([sys.executable, '-X', 'utf8', '-c', run_code], cwd=td, capture_output=True, text=True, timeout=30)
        ki_code = "import sys\nsys.excepthook = lambda et, ev, tb: sys.stderr.write('KI:' + et.__name__ + '\\n')\nraise KeyboardInterrupt()\n"
        r_ki = subprocess.run([sys.executable, '-X', 'utf8', '-c', ki_code], cwd=td, capture_output=True, text=True, timeout=30)
        return (
            r_se.returncode == 7 and r_se.stderr == '' and r_se.stdout == ''
            and r_run.returncode == 1 and r_run.stderr == 'CAUGHT:RuntimeError\n' and r_run.stdout == ''
            and r_ki.returncode != 0 and r_ki.stderr == 'KI:KeyboardInterrupt\n' and r_ki.stdout == ''
        )


def t_no_last():
    keys = ('last_exc', 'last_type', 'last_value', 'last_traceback')
    before = [hasattr(sys, k) for k in keys]
    with contextlib.redirect_stderr(io.StringIO()):
        try:
            raise ValueError('manual')
        except ValueError as e:
            sys.__excepthook__(type(e), e, e.__traceback__)
    after = [hasattr(sys, k) for k in keys]
    with tempfile.TemporaryDirectory() as td:
        code = "import sys\nprint([hasattr(sys, k) for k in ('last_exc', 'last_type', 'last_value', 'last_traceback')])\n"
        r = subprocess.run([sys.executable, '-X', 'utf8', '-c', code], cwd=td, capture_output=True, text=True, timeout=30)
        child_ok = r.returncode == 0 and r.stdout.strip() == '[False, False, False, False]' and r.stderr == ''
    return before == [False, False, False, False] and after == [False, False, False, False] and child_ok


def t_restored():
    return (
        sys.excepthook is sys.__excepthook__
        and sys.displayhook is sys.__displayhook__
        and sys.unraisablehook is sys.__unraisablehook__
        and '_' not in builtins.__dict__
    )


try:
    record('init_hooks_default', t_init)
    record('displayhook_none_rules', t_disp_none)
    record('displayhook_repr_overwrites_under', t_disp_repr)
    record('single_mode_displayhook_calls', t_single_calls)
    record('single_mode_intrinsic_bytecode', t_single_bc)
    record('excepthook_three_args', t_ex_args)
    record('default_excepthook_stderr', t_default_ex)
    record('subprocess_exit_exception_ki', t_subproc)
    record('noninteractive_last_attrs_absent', t_no_last)
    record('hooks_restored_no_under', t_restored)
finally:
    sys.excepthook = sys.__excepthook__
    sys.displayhook = sys.__displayhook__
    sys.unraisablehook = sys.__unraisablehook__
    if '_' in builtins.__dict__:
        del builtins._

bad = [(k, errors.get(k, results[k])) for k in results if results[k] is not True]
if bad or len(results) != 10:
    for item in bad:
        print('FAILED ' + item[0] + ' ' + str(item[1]), file=sys.stderr)
    sys.exit(1)
for k in results:
    print(k + '=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
init_hooks_default=true
displayhook_none_rules=true
displayhook_repr_overwrites_under=true
single_mode_displayhook_calls=true
single_mode_intrinsic_bytecode=true
excepthook_three_args=true
default_excepthook_stderr=true
subprocess_exit_exception_ki=true
noninteractive_last_attrs_absent=true
hooks_restored_no_under=true
```

![Python 三钩子实测：下划线覆盖、SystemExit 绕过与不可抛出异常 终端实测输出截图](/images/python-sys-excepthook-displayhook-unraisablehook-output.png)

基础脚本首先核对现场起点：`init_hooks_default=true` 断言三个工作钩子分别与 sys.__excepthook__、sys.__displayhook__、sys.__unraisablehook__ 满足 is 同一，且三者的 type 名称都是 builtin_function_or_method。这说明在未经修改的 Python 进程里它们就是解释器内建函数对象，备份属性保存的是同一批原始引用，因此运行期替换工作属性并不会篡改 sys.__ 开头的备份。最后的 `hooks_restored_no_under=true` 再次确认所有测试结束后三个钩子恢复备份同一性、且 builtins 字典里不残留测试用的下划线键，保证脚本输出只含十行断言结果。

displayhook 的两组反直觉细节分别由 `displayhook_none_rules=true` 和 `displayhook_repr_overwrites_under=true` 锁定。调用 sys.displayhook(None) 时既没有任何 stdout 输出，也不会在 builtins._ 不存在时创建它；当预先放入 builtins._ 为字符串 keep_me 时再调用，变量原样保留、输出仍为空。但只要参数非 None，默认实现打印的是 repr(value) 加换行而不是 str(value)：传整数 42 得到字符序列 42 加换行，传字符串 hi 得到带单引号的 `'hi'` 形式再加换行，传列表 [1, 2] 得到方括号表示。更重要的是覆盖语义：我们先手动把 builtins._ 写成 user_set，再调用 displayhook 处理列表，下划线变量立刻变成该列表。CPython 标准库原生钩子每次非 None 调用都会无条件赋值 builtins._，不会像某些第三方增强 REPL 那样先判断「用户是否手动改过 _」。

displayhook 由谁触发也在解释器字节码层面做了双重验证。`single_mode_displayhook_calls=true` 表明把源码以 compile 的 single 模式编译后执行，表达式 6 * 7 会让替换成列表收集器的自定义 displayhook 恰好收到一次参数 42，而同一 globals 字典里执行赋值语句 assigned_only = 5 不会触发任何显示回调。`single_mode_intrinsic_bytecode=true` 进一步检查了该代码对象的指令名序列：其中包含 CALL_INTRINSIC_1 而不再包含老教程常写的 PRINT_EXPR，并且 dis._intrinsic_1_descs 里确实存在名字带 PRINT 的内建 intrinsic。也就是说在 Python 3.13 中，打印交互表达式结果的动作已经由编译器生成内建 intrinsic 调用指令完成，再按旧资料去字节码里过滤 PRINT_EXPR 会一无所获。

excepthook 的调用契约由 `excepthook_three_args=true` 与 `default_excepthook_stderr=true` 对照说明。手动捕获 ValueError 后把 type(e)、e 和 e.__traceback__ 传给自定义 hook，回调内部确认第一个参数本身就是类 ValueError（对首参再套 type 只会得到 type，这是新手最常写错的一点），第二个参数的 args 精确等于只含 boom 的单元素元组，第三个参数是非空且行号大于零的 traceback 对象。默认 __excepthook__ 在 redirect_stderr 捕获下以固定抬头 Traceback (most recent call last): 加换行开头、以 ValueError: def_boom 加换行结尾，同时 stdout 捕获完全为空，证实默认回溯只写标准错误流。

最后两条边界靠真实子进程和非交互状态确认。`subprocess_exit_exception_ki=true` 在同一个检查里跑了三个隔离子进程：设置自定义 excepthook 后调用 sys.exit(7)，子进程返回码为 7 且 stderr 完全为空，说明 SystemExit 被顶层运行循环当成退出控制流直接处理，完全绕过 excepthook；抛未捕获 RuntimeError 的子进程返回码为 1，stderr 精确等于自定义写入的单行 CAUGHT:RuntimeError 文本，默认 Traceback 没有出现，证明自定义 hook 是完全替换而非包装默认逻辑；抛 KeyboardInterrupt 的子进程同样进入了自定义 hook，返回码非零（我们没有硬编码 Windows 特有的负数/大整数中断码，而是断言非零不变量）。`noninteractive_last_attrs_absent=true` 则验证了在非交互当前进程手动调用 __excepthook__ 前后、以及独立的 python -c 子进程里，last_exc、last_type、last_value、last_traceback 四个属性的 hasattr 结果全部保持 False。

## 常见报错与排查对照

下面这张排查表汇总了接管 sys 三钩子时最容易误判的十类现场现象。它们多数不是因为 API 本身有缺陷，而是把「替换回调」误解成「拦截所有进程结局」或把交互式循环维护的隐式状态当成了全局保证；对照左侧现象先确认进程退出方式与运行模式，再按右侧步骤修正代码通常就能一次定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 自定义 excepthook 没收到 sys.exit 调用 | SystemExit 由解释器顶层按退出控制流处理，不派发未捕获异常钩子 | 在业务入口显式处理退出状态码，不要靠 excepthook 收集正常或主动退出原因 |
| 替换 excepthook 后终端没有 Traceback | 自定义回调完全替换默认打印逻辑，只有显式委托才会调用默认实现 | 在上报完成后显式调用 sys.__excepthook__ 传入收到的三个参数 |
| 把异常类型名打印成 type 的名字 | 误把首参当异常实例再调用 type，拿到的是元类 type | 首参 exc_type 本身就是类对象，直接取 exc_type.__name__ |
| 脚本里读取 sys.last_exc 抛 AttributeError | last 系列四个属性只由交互式循环写入，普通脚本从不自动设置 | 在 except 块内直接保存异常实例引用，或用 getattr 加默认值并先确认交互模式 |
| 手动设置的 builtins._ 被重置或清空 | 原生 displayhook 无条件覆盖下划线变量，而 None 值又完全不写它 | 自定义 displayhook 自行管理赋值策略；清理由调用方显式删除该键 |
| 按 PRINT_EXPR 过滤表达式字节码失败 | Python 3.13 single 模式改用 CALL_INTRINSIC_1 调用打印 intrinsic | 检查 CALL_INTRINSIC_1 指令或直接实测替换 sys.displayhook 的调用记录 |
| 删除对象后没看到预期析构报错文本 | 自定义 unraisablehook 只收集未转发，默认 stderr 诊断已被替换 | 在自定义 hook 中接入日志系统或显式调用 sys.__unraisablehook__ |
| 解析 unraisable 参数时类型判断报错 | sys 与 builtins 均未导出 UnraisableHookArgs 类型名，object 字段又是上下文对象 | 从收到实例的 type 取类型或直接读属性，上报只依赖异常三元组字段 |

## 真交互 REPL 状态顺序与不可抛出参数深测

进阶脚本把验证推向普通进程内测试覆盖不到的两处解释器内部边界：一是用 -q -i 启动真正的交互式解释器并通过纯内存管道喂入多行代码（函数定义块后特意补空行让交互解析器结束 def 块），观察 sys.last_* 的写入时机；二是实际制造 __del__ 析构异常与 weakref 回调异常，逐字段拆解 UnraisableHookArgs 的类型、继承结构、字段对应关系和构造限制。除此之外还用子进程对照了自定义 unraisablehook 对 stderr 的静默效应，以及「先自定义上报、再委托 __excepthook__」的标准堆栈保留范式。

```python
import builtins
import contextlib
import gc
import io
import subprocess
import sys
import tempfile
import weakref

results = {}
errors = {}
captured_types = []


def record(key, fn):
    try:
        ok = bool(fn())
        if not ok:
            errors[key] = 'condition returned False'
    except Exception as exc:
        ok = False
        errors[key] = type(exc).__name__ + ': ' + str(exc)
    results[key] = ok


class DelBoom:
    def __del__(self):
        raise ValueError('del_boom')


class WT:
    pass


def wcb(r):
    raise TypeError('wcb_boom')


unr_records = []


def collect_unraisable():
    global unr_records
    unr_records = []
    old = sys.unraisablehook
    try:
        sys.unraisablehook = lambda a: unr_records.append(a)
        o = DelBoom()
        del o
        gc.collect()
        target = WT()
        wref = weakref.ref(target, wcb)
        del target
        gc.collect()
        del wref
        gc.collect()
    finally:
        sys.unraisablehook = old


def pick(exc_t):
    return [a for a in unr_records if a.exc_type is exc_t][0]


def t_repl():
    child_lines = [
        'import sys',
        'def hk(et, ev, tb):',
        "    sys.stderr.write('HK_MARK is_same=' + str(getattr(sys, 'last_exc', None) is ev) + ' type_is=' + str(sys.last_type is et) + ' val_is=' + str(sys.last_value is ev) + '\\n')",
        '',
        '1/0',
        "print('REPL_M1', [hasattr(sys, k) for k in ('last_exc', 'last_type', 'last_value', 'last_traceback')])",
        "print('REPL_M2 type=' + type(sys.last_exc).__name__, 'same=' + str(sys.last_value is sys.last_exc), 'tb=' + str(sys.last_traceback is not None))",
        "print('REPL_M4', sys.last_exc.args)",
        'sys.excepthook = hk',
        "raise ValueError('v_repl')",
        "print('REPL_M3', type(sys.last_exc).__name__, sys.last_exc.args)",
        '',
    ]
    with tempfile.TemporaryDirectory() as td:
        r = subprocess.run(
            [sys.executable, '-q', '-i'],
            cwd=td,
            input='\n'.join(child_lines),
            capture_output=True,
            text=True,
            timeout=30,
            encoding='utf-8',
            errors='replace',
        )
    repl_lines = sorted(ln for ln in r.stdout.splitlines() if ln.startswith('REPL_M'))
    hk_found = [ln for ln in r.stderr.replace('>>> ', '').splitlines() if ln.startswith('HK_MARK ')]
    expected_m = [
        'REPL_M1 [True, True, True, True]',
        'REPL_M2 type=ZeroDivisionError same=True tb=True',
        "REPL_M3 ValueError ('v_repl',)",
        "REPL_M4 ('division by zero',)",
    ]
    return repl_lines == expected_m and hk_found == ['HK_MARK is_same=True type_is=True val_is=True']


def t_del_fields():
    a = pick(ValueError)
    return (
        type(a).__name__ == 'UnraisableHookArgs'
        and type(a).__module__ == 'builtins'
        and a.exc_type is ValueError
        and str(a.exc_value) == 'del_boom'
        and a.exc_traceback is not None
        and a.err_msg is None
        and type(a.err_msg).__name__ == 'NoneType'
    )


def t_wcb_fields():
    a = pick(TypeError)
    return (
        a.exc_type is TypeError
        and str(a.exc_value) == 'wcb_boom'
        and a.exc_traceback is not None
        and a.err_msg is None
    )


def t_structseq():
    checks = []
    for a in (pick(ValueError), pick(TypeError)):
        T = type(a)
        checks.append(
            isinstance(a, tuple)
            and len(a) == 5
            and a.n_fields == 5
            and T.n_fields == 5
            and callable(T)
            and a[0] is a.exc_type
            and a[1] is a.exc_value
            and a[2] is a.exc_traceback
            and a[3] is a.err_msg
            and a[4] is a.object
        )
    return len(checks) == 2 and all(checks)


def t_object_ctx():
    a1 = pick(ValueError)
    a2 = pick(TypeError)
    return type(a1.object).__name__ == 'function' and type(a2.object).__name__ == 'function'


def t_type_hidden_ctor():
    global captured_types
    captured_types = []
    old = sys.unraisablehook
    try:
        sys.unraisablehook = lambda a: captured_types.append(type(a))
        o2 = DelBoom()
        del o2
        gc.collect()
    finally:
        sys.unraisablehook = old
    T = captured_types[0]
    pos_err = kw_err = 'NO_ERR'
    try:
        T(ValueError, ValueError('m'), None, None, None)
    except Exception as e:
        pos_err = type(e).__name__
    try:
        T(exc_type=ValueError, exc_value=ValueError('m'), exc_traceback=None, err_msg=None, object=None)
    except Exception as e:
        kw_err = type(e).__name__
    return (
        not hasattr(sys, 'UnraisableHookArgs')
        and not hasattr(builtins, 'UnraisableHookArgs')
        and T.__name__ == 'UnraisableHookArgs'
        and pos_err == 'TypeError'
        and kw_err == 'TypeError'
    )


def t_custom_silence():
    code = (
        "import sys, gc\n"
        "out = []\n"
        "sys.unraisablehook = lambda a: out.append(a.exc_value.args[0])\n"
        "class D:\n"
        "    def __del__(self):\n"
        "        raise ValueError('silent_boom')\n"
        "d = D()\n"
        "del d\n"
        "gc.collect()\n"
        "print('CAP', out)\n"
    )
    with tempfile.TemporaryDirectory() as td:
        r = subprocess.run([sys.executable, '-X', 'utf8', '-c', code], cwd=td, capture_output=True, text=True, timeout=30)
    return r.returncode == 0 and r.stdout == "CAP ['silent_boom']\n" and r.stderr == ''


def t_default_diag():
    code = "class D:\n    def __del__(self):\n        raise ValueError('u_diag')\nd = D()\ndel d\nimport gc; gc.collect()\nprint('DONE')\n"
    with tempfile.TemporaryDirectory() as td:
        r = subprocess.run([sys.executable, '-X', 'utf8', '-c', code], cwd=td, capture_output=True, text=True, timeout=30)
    return (
        r.returncode == 0
        and r.stdout == 'DONE\n'
        and 'Exception ignored in:' in r.stderr
        and r.stderr.endswith('ValueError: u_diag\n')
    )


def t_chain():
    code = (
        "import sys\n"
        "def hk(et, ev, tb):\n"
        "    sys.stderr.write('CUSTOM\\n')\n"
        "    sys.__excepthook__(et, ev, tb)\n"
        "sys.excepthook = hk\n"
        "raise RuntimeError('chained')\n"
    )
    with tempfile.TemporaryDirectory() as td:
        r = subprocess.run([sys.executable, '-X', 'utf8', '-c', code], cwd=td, capture_output=True, text=True, timeout=30)
    return (
        r.returncode == 1
        and r.stdout == ''
        and r.stderr.startswith('CUSTOM\nTraceback (most recent call last):\n')
        and r.stderr.endswith('RuntimeError: chained\n')
    )


def t_restored():
    return (
        sys.excepthook is sys.__excepthook__
        and sys.displayhook is sys.__displayhook__
        and sys.unraisablehook is sys.__unraisablehook__
        and '_' not in builtins.__dict__
    )


try:
    collect_unraisable()
    record('repl_last_attrs_and_hook_order', t_repl)
    record('unraisable_del_record_fields', t_del_fields)
    record('unraisable_weakref_record_fields', t_wcb_fields)
    record('unraisable_structseq_positions', t_structseq)
    record('unraisable_object_function_context', t_object_ctx)
    record('unraisable_type_hidden_and_ctor', t_type_hidden_ctor)
    record('custom_unraisable_silences_stderr', t_custom_silence)
    record('default_unraisable_stderr_diag', t_default_diag)
    record('excepthook_delegate_keeps_traceback', t_chain)
    record('adv_hooks_restored_clean', t_restored)
finally:
    sys.excepthook = sys.__excepthook__
    sys.displayhook = sys.__displayhook__
    sys.unraisablehook = sys.__unraisablehook__
    if '_' in builtins.__dict__:
        del builtins._

bad = [(k, errors.get(k, results[k])) for k in results if results[k] is not True]
if bad or len(results) != 10:
    for item in bad:
        print('FAILED ' + item[0] + ' ' + str(item[1]), file=sys.stderr)
    sys.exit(1)
for k in results:
    print(k + '=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
repl_last_attrs_and_hook_order=true
unraisable_del_record_fields=true
unraisable_weakref_record_fields=true
unraisable_structseq_positions=true
unraisable_object_function_context=true
unraisable_type_hidden_and_ctor=true
custom_unraisable_silences_stderr=true
default_unraisable_stderr_diag=true
excepthook_delegate_keeps_traceback=true
adv_hooks_restored_clean=true
```

`repl_last_attrs_and_hook_order=true` 一次性验证了交互循环的完整时序。子解释器里先执行 1/0 触发默认未捕获处理，随后检查四个 last 属性的存在性全部为 True；接着读取类型与引用关系，确认 sys.last_exc 是 ZeroDivisionError 实例、sys.last_value is sys.last_exc 为 True、回溯对象非空，并且 last_exc.args 精确等于只含 division by zero 的元组。这里值得强调：last_value 这个历史命名容易让人以为它存的是字符串消息或 args，实测它和 last_exc 指向同一个异常实例。随后脚本把 excepthook 换成自定义 hk 再抛出 ValueError('v_repl')，hk 写出的标记行显示在它被调用的瞬间，sys.last_exc is ev、sys.last_type is et、sys.last_value is ev 三者已经全部成立，最后打印 REPL_M3 还能看到 last_exc 已更新为新的 ValueError。也就是说交互循环先更新四个状态字段再调用钩子；解析 stderr 时把粘连在行首的 >>> 提示符剥掉再筛选标记前缀，得到了稳定唯一的一条 HK_MARK 记录。

`unraisable_del_record_fields=true` 和 `unraisable_weakref_record_fields=true` 分别对应两类最稳定的不可抛出异常来源。前者让 __del__ 抛出消息为 del_boom 的 ValueError 并显式 gc.collect 触发回收边界；后者创建带回调函数的 weakref.ref 后删除目标对象，让回调抛出消息为 wcb_boom 的 TypeError。两条记录都确认 type(args).__name__ 是 UnraisableHookArgs、其 __module__ 是 builtins，exc_type 与预期异常类是同一对象，str(exc_value) 精确还原抛出时的消息，exc_traceback 非空，而在这两种来源下 err_msg 都是 None（类型为 NoneType）。注意正文对 err_msg 的表述必须留有余地：它是可选诊断说明字段，这两类 CPython 路径实测给 None，不代表所有解释器内部路径都恒为 None，也可能是说明字符串。

`unraisable_structseq_positions=true`、`unraisable_object_function_context=true` 与 `unraisable_type_hidden_and_ctor=true` 合起来说明了这个参数对象的工程使用规则。它是 structseq 风格的只读结构序列：isinstance(args, tuple) 为 True、len(args) 等于 5、实例与类型上的 n_fields 都是 5，而且位置索引 0 到 4 与 exc_type、exc_value、exc_traceback、err_msg、object 五个属性逐一 is 相同，所以既可以解包五个变量也可以用属性名阅读，属性名可读性更好。最容易照文档字面写错的是 args.object：在我们实测的 __del__ 与 weakref 回调两类来源里，type(args.object).__name__ 都是 function，即与出错点关联的可调用对象上下文，而不是被销毁的那个实例对象本身。它的类型随上下文变化，因此稳健上报应当只把 exc_type、exc_value、exc_traceback 作为分类与聚合键，把 object 当诊断线索而非固定业务主键。

同一组类型检查还解释了为什么网上流传的 isinstance(a, sys.UnraisableHookArgs) 会直接报 AttributeError：sys 模块和 builtins 模块里都没有这个属性名。正确获取类型引用只能从回调实际收到的实例上取 type(args)，或者用结构化属性判断。虽然这个类型本身 callable 为 True，但无论是五个位置参数构造还是把五个属性名作为关键字参数传入，实测抛出的都是 TypeError——它是由解释器内部填充后交给钩子的只读记录，不允许业务代码自行 new 一个传给别人。

最后三项验证的是生产接管的后果与推荐写法。`custom_unraisable_silences_stderr=true` 在子进程里把 unraisablehook 换成只往列表追加消息文本的函数，__del__ 抛出 silent_boom 后进程退出码为 0、stderr 严格为空，stdout 只有收集器汇总出的 CAP 列表——默认 __unraisablehook__ 本来会打印的诊断内容被完全替代了。对照之下 `default_unraisable_stderr_diag=true` 在保留默认钩子的子进程里观察到 stderr 含 Exception ignored in: 抬头并以 ValueError: u_diag 加换行收尾，而子进程自身照常打印 DONE、返回码仍为 0，可见默认行为是「报告但不再改变进程成功结局」。`excepthook_delegate_keeps_traceback=true` 则演示了兼顾告警与可读性的范式：自定义 excepthook 先往 stderr 写 CUSTOM 标记，再调用 sys.__excepthook__(et, ev, tb)，结果 stderr 以 CUSTOM 行紧接标准 Traceback 抬头开头、以 RuntimeError: chained 结尾，退出码保持 1。`adv_hooks_restored_clean=true` 最终确认所有钩子与下划线状态恢复如初。

## 注意事项与适用边界

- 自定义 sys.excepthook 里若只做网络上报或写日志而不再调用 sys.__excepthook__，默认回溯打印就会彻底消失；上报代码自身必须防抛异常，避免错误处理路径再抛出二次异常。
- 不要把 sys.exit 包装成「必然能被 excepthook 审计」的入口：SystemExit 在顶层循环按退出控制流处理，实测退出码原样保留且钩子零触发；需要审计业务退出请在 main 返回值处显式记录。
- 测试期间修改三个钩子与 builtins._ 必须放在 try/finally 中恢复为 sys.__ 开头的备份属性并清理下划线键；否则同进程后续测试或交互调用会被前一个用例的闭包劫持。
- unraisablehook 是解释器收尾与弱引用回调的最后防线，回调里执行阻塞等待或再触发对象析构都可能放大问题；分类字段优先用 exc_type 和 exc_value，别假定 args.object 是出错实例。

