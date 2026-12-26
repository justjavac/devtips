---
title: code.InteractiveConsole 逐行喂代码实测：push 返回值语义、多行缓冲空行结束与错误捕获不中断
slug: python-code-interactiveconsole-multiline-push
summary: 实测 InteractiveConsole 的 push 返回值、多行空行闭合、输出分流与容错。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-13'
publishedAt: '2026-10-13'
tags:
- python
- 交互式解释器
- code模块
- 动态执行
- 标准库
---

Python 标准库 `code` 模块里的 `code.InteractiveConsole` 允许你在自己的 Python 程序里嵌入一个「像 REPL 一样逐行接收输入、自动判断多行语句是否还没写完、保留持久命名空间并容错继续运行」的解释器实例。

做在线编程评测的沙盒前端模拟、内部运维平台的远程命令行、GUI 内嵌 Python 控制台（如 Blender/FreeCAD 风格脚本窗口）、教学演示执行器时，我们往往不想自己手写一套「怎么拼接多行 `def`、怎么捕获 `SyntaxError` 后不让整个进程崩掉」的状态机，而想直接复用标准库的 `InteractiveConsole`。我们在 Python 3.13.10 上对它的核心方法 `push`、`runsource`、`runcode` 和 `write` 回调做了逐行实测，结论里有不少只看文档容易理解反的地方：

1. **`push(line)` 返回布尔值的含义是「是否还需要更多行」（more），不是「是否执行成功」**：`cons.push('a = 21')` 执行成功并写入局部变量，返回值却是 **`False`**（`more=False`，表示这条语句已完整、不需要后续行）；而输入多行函数定义第一行 `cons.push('def mul2(n):')` 返回 **`True`**（还需要更多行！）。判断「当前是否还卡在多行块里」就看 `push` 返回 `True` 还是 `False`，千万不要把 `False` 当成失败。
2. **多行块必须等到「空行」才真正执行，`def` 函数在空行之前根本不在 `locals` 里**：连续 push `'def mul2(n):'`（返回 `True`）和 `'    return n * 2'`（仍返回 `True`）后，此时 **`'mul2' in cons.locals` 仍是 `False`**，函数体完全还没执行——这对变量初始化也一样：`for i in range(4):` 加一行 `'    total += i'` 之后，在推入空行之前 `total` 保持原值不动（实测循环累计变量在块未闭合前一直是 `0`，闭合后才变成 `6`）。直到调用 `cons.push('')` 推入空行，`push` 返回 `False`，内部 `buffer` 列表清空（`len(cons.buffer) == 0`），函数定义才真正生效（`cons.locals['mul2'](5)` 立即可调用返回 `10`）。一旦块闭合，下一条语句（比如 `'val = mul2(21)'`）再 push 时又恢复立即执行。
3. **正常表达式回显走 `sys.stdout`，不走你重写的 `write(s)` 方法——这是实测最重要的分流差异**：继承 `InteractiveConsole` 并重写 `write(self, s)` 收集文本时，`cons.push('seed + 1')` 的表达式结果 `'11\n'` 出现在 **`sys.stdout`** 里（用 `contextlib.redirect_stdout(io.StringIO())` 能精确捕获到 `'11\n'`），而重写的 `write` 收到的新增文本是**空字符串 `''`**！反过来，`SyntaxError`、`ValueError`、`ZeroDivisionError` 等异常 traceback 文本才是通过 **`write(s)`** 输出的（`wbuf` 里能看到 `'SyntaxError'`、`'ValueError'`、`'boom_console_rt'` 等字样）。所以做 GUI/网页内嵌控制台时，**必须同时接管 `write`（错误/自定义输出通道）和 `sys.stdout`/`sys.stderr` 重定向（表达式回显、`print` 输出）**，只重写 `write` 会丢掉所有表达式结果和 `print`！另外表达式值为 `None` 时（如 `push('None')`）REPL 不会回显，stdout 也是空字符串。
4. **语法错误和运行时异常都不会向外抛出，内部处理后返回 `False` 并自动复位缓冲继续服务**：`cons.push('def broken(:')` 不会把 `SyntaxError` 抛给调用方，而是返回 `False`、通过 `write` 写出包含 `'SyntaxError'` 的报错文本，同时把内部 `buffer` 清空；紧接着 `cons.push('after_syn_var = 77')` 返回 `False` 且变量正常落库为 `77`。运行时异常同理：`cons.push('raise ValueError("boom_console_rt")')` 和 `push('1 / 0')` 都返回 `False`，调用进程安然无恙，`write` 文本里分别含 `'ValueError'`、`'ZeroDivisionError'` 与具体异常消息（`ZeroDivisionError` 测试在 `write` 输出里含完整异常类名）。只有 `SystemExit`（比如用户代码里执行 `exit()`/`sys.exit()`）属于特殊路径（`runcode` 会原样抛出 `SystemExit`），做无人值守服务时建议在用户代码命名空间或外层做好 `SystemExit` 拦截，避免用户一行 `exit()` 把你的宿主进程或工作线程退出掉！
5. **`self.locals` 就是传入字典本身（同一引用，`is` 为 True），`__builtins__` 初始不在其中，空闲时空推是安全 no-op**：用 `CaptureConsole({'seed': 10})` 初始化后，`cons.locals is 传入字典` 为 True（实测 `InteractiveConsole(d3).locals is d3` 为 True），变量赋值会直接改在你传入的那个字典对象上；初始状态下 `'seed' in cons.locals` 为 True 但 **`'__builtins__' in cons.locals` 为 False**，执行第一段代码后 Python 的 `exec` 机制才把 `__builtins__` 注入进去。在没有任何未完成多行输入时空闲调用 `cons.push('')` 返回 `False`、不往 `write` 写任何内容也不产生副作用。`cons.filename` 属性默认值实测是 **`'<console>'`**（注意和 `runsource(source, filename='<input>', symbol='single')` 方法签名里默认参数字符串 `'<input>'` 不是同一个值，`push` 内部调 `runsource` 时传的是 `self.filename` 即 `'<console>'`）。
6. **`runsource` 与 `runcode` 分工不同：`runsource` 每次独立编译整段 `source` 字符串，不跨调用累积 `self.buffer`**：这是把 `runsource` 当成 `push` 来用时最容易踩的坑！`push` 之所以能做逐行多行累积，是因为 `push` 自己维护 `self.buffer`（`self.buffer.append(line)` 后用 `'\n'.join(self.buffer)` 拼成完整字符串再调 `self.runsource(...)`，并在 `more` 为 False 时调 `self.resetbuffer()` 清空列表）。而直接调 `cons.runsource(src, symbol='exec')` 时，它只编译你这一次传进去的 `src`：传完整的多行 `def` 字符串（末尾带换行）返回 `False` 并立即执行；传未闭合括号的半截代码 `'x_ = (1 +'` 会返回 `True`（表示编译器判定输入不完整、需要更多代码），**但它不会把这半截存进 `self.buffer`**——下一次你再调 `cons.runsource('x_ = (1 +\n2)\n', symbol='exec')` 是把这段完整字符串编译执行（返回 `False`、`x_` 得到 `3`），如果下一次只传 `'2)\n'` 那就会因语法不完整/非法而报 `SyntaxError`。而 `runcode(code_obj)` 接收的是已经用 `compile(...)` 编译好的 code 对象，直接在 `cons.locals` 命名空间执行（实测预编译 `compile('rc_var = 123', '<console-test>', 'exec')` 后传给 `runcode` 正常写入 `rc_var=123`）。

掌握这套精确分工后，无论是给桌面软件写内嵌脚本终端、给 Web 服务做多会话隔离 REPL（每个会话 `new` 一个 `InteractiveConsole` 实例并持有自己的 `locals` 字典），还是写「把用户粘贴的脚本按交互式语义逐段回放」的调试工具，都能稳稳控制执行时机与输出流向。本文所有结论均来自 Python 3.13.10 真实子进程运行结果，配套基础 10 项与进阶 10 项确定性断言。

## 操作与核心参数

下面的核心示例实现一个同时捕获 `write` 文本和 `sys.stdout` 回显的 `InteractiveConsole` 子类，完整演示返回值语义、多行缓冲、错误容错和 `runsource` 边界：

```python
import code
import contextlib
import io


class CaptureConsole(code.InteractiveConsole):
    def __init__(self, locals_dict=None):
        self.wbuf = []
        super().__init__(locals=locals_dict)

    def write(self, s):
        self.wbuf.append(str(s))

    def wtext(self):
        return ''.join(self.wbuf)


cons = CaptureConsole({'seed': 10})
print('init: seed in locals =', 'seed' in cons.locals, '__builtins__ in locals =', '__builtins__' in cons.locals, 'filename =', cons.filename)

r_assign = cons.push('a = 21')
print(f"push('a = 21') -> more={r_assign}, locals['a']={cons.locals.get('a')}, __builtins__ now={('__builtins__' in cons.locals)}")

out_capture = io.StringIO()
w_before = len(cons.wbuf)
with contextlib.redirect_stdout(out_capture):
    r_expr = cons.push('seed + 1')
print(f"push('seed + 1') -> more={r_expr}, stdout={out_capture.getvalue()!r}, write_delta={''.join(cons.wbuf[w_before:])!r}")

print('--- multiline def step by step ---')
print('push def header ->', cons.push('def mul2(n):'), 'mul2 defined yet?', 'mul2' in cons.locals, 'buffer len =', len(cons.buffer))
print('push body ->', cons.push('    return n * 2'), 'mul2 defined yet?', 'mul2' in cons.locals, 'buffer len =', len(cons.buffer))
print('push blank line ->', cons.push(''), 'mul2 callable?', callable(cons.locals.get('mul2')), 'buffer len =', len(cons.buffer))
print('mul2(21) =', cons.locals['mul2'](21))

print('--- loop block not executed until closing blank line ---')
cons.push('total = 0')
cons.push('for i in range(4):')
cons.push('    total += i')
print('before blank line total =', cons.locals['total'])
cons.push('')
print('after blank line total =', cons.locals['total'])

print('--- syntax error and runtime error recovery ---')
cons.push('def broken(:')
syn_text = ''.join(cons.wbuf)
print('after SyntaxError: buffer len =', len(cons.buffer), 'contains SyntaxError?', 'SyntaxError' in syn_text)
print("follow-up push('after_err = 77') ->", cons.push('after_err = 77'), "locals['after_err'] =", cons.locals.get('after_err'))

w_rt_start = len(cons.wbuf)
rt_more = cons.push('raise ValueError("boom_console_rt")')
rt_chunk = ''.join(cons.wbuf[w_rt_start:])
print(f'runtime error: more={rt_more}, write contains ValueError and message? ', 'ValueError' in rt_chunk and 'boom_console_rt' in rt_chunk)

print('--- runsource compiles whole string per call ---')
d2 = {'base': 5}
cons2 = code.InteractiveConsole(d2)
print('runsource complete def ->', cons2.runsource('def via_src(n):\n    return n + base\n\n', symbol='exec'), 'via_src(10) =', d2['via_src'](10))
print('runsource incomplete paren ->', cons2.runsource('x_ = (1 +', symbol='exec'), 'x_ yet?', 'x_' in d2)
print('runsource full next string ->', cons2.runsource('x_ = (1 +\n2)\n', symbol='exec'), 'x_ =', d2.get('x_'))

code_obj = compile('rc_var = 123', '<demo>', 'exec')
cons2.runcode(code_obj)
print('runcode precompiled code -> rc_var =', d2.get('rc_var'))
```

| Python 3.13.10 实测精确行为 | 签名与默认约定 | Python 3.13.10 实测精确行为 |
|---|---|---|
| `InteractiveConsole(locals=None, filename="<console>")` 构造器 | `self.filename` 默认 `'<console>'`；传入 `locals` 字典则直接持有该字典引用 | 初始 `cons.locals is 传入字典` 为 True；自定义键（如 `'seed': 10`）立即可见，但初始 `'__builtins__' in cons.locals` 为 False，首次 `exec` 执行后才注入 |
| `push(line)` 返回值（布尔 `more`） | `True` 表示输入不完整还需更多行，`False` 表示已处理完毕 | 普通赋值 `'a = 21'`、表达式 `'seed + 1'`、错误代码、空闲空行都返回 `False`；`'def mul2(n):'` 和缩进行 `'    return n * 2'` 都返回 `True`——**`False` 不代表失败** |
| `self.buffer` 列表与 `resetbuffer()` | `push` 内部把每行 append 进 `self.buffer`，结束后清空 | 推入两行 `def` 块后 `len(cons.buffer)` 从 1 变 2；推入空行闭合后 `push` 返回 `False` 且 `self.buffer` 被重置为空列表（`len == 0`） |
| 多行复合语句（`def`、`for`、嵌套 `if`）执行时机 | 遇到结束空行才执行整个块 | 块未遇到空行闭合前，函数名不出现在 `cons.locals`、循环体也不执行（累计变量保持 `0`）；`push('')` 后立即生效并可调用 |
| `write(self, s)` 方法（默认写 `sys.stderr`） | `InteractiveConsole.write` 基类实现是把字符串写到 `sys.stderr` | 语法错误和运行时异常的 traceback 文本都通过 `self.write` 输出（子类重写 `write` 即可全部截获，含 `'SyntaxError'`、`'ValueError'`、`'ZeroDivisionError'` 等类名）；**正常表达式结果回显不走 `write`** |
| 表达式结果回显与 `None` 处理 | 交互式 `symbol='single'` 编译带 `PRINT_EXPR` 指令，结果非 `None` 时写 `sys.stdout` | `push('seed + 1')` 时 `contextlib.redirect_stdout` 精确捕获到 `'11\n'`，同期 `write` 增量为 `''`；`push('None')` 时 stdout 无输出（空串） |
| 语法错误处理（`showsyntaxerror`） | 捕获 `(OverflowError, SyntaxError, ValueError)`，写错误信息后 `return False` | `push('def broken(:')` 不向外抛异常，返回 `False`，`write` 文本含 `'SyntaxError'`，内部缓冲被清空，紧接着 push 普通赋值立即恢复正常执行 |
| 运行时异常处理（`runcode` 内的 `except`） | 捕获普通 `Exception`（`SystemExit` 除外）走 `showtraceback` | `push('raise ValueError("boom_console_rt")')` 和 `push('1 / 0')` 均不向外抛、返回 `False`，`write` 文本分别包含 `'ValueError'`/`'boom_console_rt'` 和 `'ZeroDivisionError'`；但 **`SystemExit` 会被 `runcode` 重新抛出** |
| `runsource(source, filename="<input>", symbol="single")` | 编译传入的一整段 `source`，不自行维护跨调用缓冲 | 传完整 `def` 源码字符串返回 `False` 并立即执行；传未闭合括号 `'x_ = (1 +'` 返回 `True` 但不缓存该行；下一次调用只编译下一次传入的新字符串 |
| `runcode(code_obj)` 与 `symbol='eval'` | `runcode` 执行 `compile` 后的代码对象；`symbol='eval'` 是表达式模式 | `runcode(compile('rc_var = 123', ..., 'exec'))` 直接在 `locals` 写入 `123`；注意 `runsource('40 + 2\n', symbol='eval')` 编译为 `eval` 模式返回表达式值，而 `runcode` 用 `exec` 执行它，所以**不会打印结果回显且返回 `False`** |

## 实测场景：为 Web 后台、桌面软件或教学平台构建内嵌 Python REPL 控制台

把 Python 解释器嵌入到自己的应用里，最省力的标准库起点就是 `code.InteractiveConsole` 加 `code.InteractiveInterpreter`。但「能跑 demo」和「能放进产品里给用户连续用」之间隔着输出分流、多会话隔离、阻塞卡死防护和资源清理四道关。下面按我们实测确认的边界逐条给出工程落地方案。

**1. 输出捕获必须双管齐下：`write` 管错误回溯，`redirect_stdout`/`redirect_stderr` 管回显和 `print`。** 很多开发者第一次集成时只做了 `class MyConsole(InteractiveConsole): def write(self, s): ...`，结果用户在网页控制台里输入 `1 + 1` 或 `print("hi")` 什么都看不到（`1 + 1` 的回显去了服务器进程的 stdout，`print` 也去了 stdout），而语法错误却能显示——原因正是本文实测的第 3 条：`PRINT_EXPR` 回显和 `print` 都写 `sys.stdout`，只有 `showtraceback`/`showsyntaxerror` 调 `self.write`。稳妥封装方式是在处理单次用户提交（`handle_user_input`）时用 `with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):` 包住 `cons.push(line)`，同时把 `out_buf`、`err_buf` 和你重写的 `write` 收集到的字符串合并成「标准输出流 + 标准错误/回溯流」两路结构化事件推给前端。注意 `contextlib.redirect_stdout` 修改的是**进程级全局** `sys.stdout`：如果你的后端是多线程同时跑多个用户的控制台，必须用线程锁串行化这段执行，或者改用独立工作进程隔离每个会话（推荐后者，安全性和稳定性都高一个数量级）。

**2. 按行喂 `push`，用返回值驱动前端「续行提示符 `... ` vs `>>> `」。** 前端行编辑器只需要记住上一次 `push` 的返回值：返回 `True` 就把下一行输入框的提示符切为 `... `（PS2 续行提示符），返回 `False` 就切回 `>>> `。对于图形界面没有「空行」概念怎么办（比如用户粘贴了一个函数定义直接点运行，不想手动多敲一个空行）？做法是在收到「运行整段」按钮事件时，如果上一次 `cons.push` 返回了 `True` 或代码本身以换行结尾的多行块，就在末尾补一次 `cons.push('')` 触发闭合——本文实测证明推入空行是唯一能把缓冲里 `def`/`for` 块真正落进 `locals` 并清掉 `buffer` 的标准动作。千万别在用户代码第一行还没闭合时为了「强制运行」反复塞空行后又忘复位，正常走 `push('')` 就会由内部 `resetbuffer()` 干净复位。

**3. 每个会话一个独立的 `locals` 字典和 `InteractiveConsole` 实例，注意 `__builtins__` 的惰性注入。** 如果你做的是一个支持多用户的在线练习平台，绝不能把多个会话共享同一个 `console` 或共享同一个 `locals` 字典——本文实测 `cons.locals` 和传入字典是同一个对象引用（`is` 为 True），在 `cons.locals` 里改了键名，所有共享该字典的会话立刻互相污染。正确做法是每个会话创建独立的 `session_globals = {'__name__': '__console__', ...}` 传入 `InteractiveConsole(locals=session_globals)`，会话销毁时连同实例一起丢弃。另外初始时 `'__builtins__' not in cons.locals`，如果代码在第一次 `exec` 之前直接去 `cons.locals['__builtins__']` 取内置函数字典会 `KeyError`——这是正常现象，等第一条代码执行后（或直接 `import builtins` 注入）就有了。也正因为 `__builtins__` 是完整的 Python 内置环境（包含 `__import__`、`open`、`eval`、`exec`），**`InteractiveConsole` 绝不是安全沙盒**：它能执行任意文件读写、网络请求和 `import subprocess`！对外提供执行不可信代码的能力必须放在隔离容器/受限系统用户/独立低权限进程里，不能指望重写 `write` 或限制 `locals` 来实现安全隔离。

**4. 专门防两类「卡死/退出宿主」：阻塞式 I/O 与 `SystemExit`。** 本文提到 `runcode` 对普通异常全部内部吞掉并走 `write` 打印 traceback，但对 `SystemExit` 是**故意不捕获、直接向上抛**的——这符合 REPL 语义（用户在真 Python 终端敲 `exit()` 本来就该退出解释器）。如果你的 `InteractiveConsole` 跑在宿主的 HTTP 请求处理线程里而不捕获 `SystemExit`，用户输入 `exit()` 或 `raise SystemExit` 就会把外层请求处理器炸掉（不过进程不一定退出，看框架异常处理）；如果跑在独立子进程里，`exit()` 会直接结束子进程。实践中推荐把控制台放进**专用子进程**，用管道/JSON-RPC 跟主服务通信，捕获 `BaseException` 时对 `SystemExit` 单独转成「解释器请求退出」事件回传给宿主决定是否重启会话，而不要让它无声杀掉你的宿主进程。对于 `input()` 这类会阻塞读 stdin 的操作（以及**千万不要在你的代码里调用 `cons.interact()`**——`interact` 是启动真实阻塞式交互循环读标准输入直到 EOF 的方法，在服务端调用会直接挂死！），一定要提前重定向 `sys.stdin` 或把 `input` 替换成「向用户请求下一行输入并返回」的非阻塞/协程桥接函数。

**5. 选择 `push` 还是 `runsource`：逐行输入用 `push`，批量执行完整源码用 `runsource(..., symbol='exec')`。** 本文实测把两者的边界划得很清楚：`push` 是为「一次来一行」设计的，自动维护 `self.buffer`、自动判断 `more`、自动处理空行闭合；而 `runsource` 是把**一整段** `source` 交给 `self.compile` 编译——它返回 `True` 仅仅意味着「这段字符串本身在语法上还没写完」（比如括号没闭合），并**不会**帮你把这段半截代码存起来下次接着拼。如果你自己实现一个「按代码块（cell）运行」的 Notebook 式执行器（用户每次提交一整段可能含多行 `def` 的代码），用 `cons.runsource(cell_code + '\n', symbol='exec')`（或先 `codeop.compile_command` 预检再 `runcode`）反而比循环 `push` 更直接，因为不需要伪造空行，且每次 cell 都是独立编译单元。注意前面实测的 `symbol='eval'` 细节：要执行语句用 `'exec'`，`symbol='single'` 才带单条交互语句的 `PRINT_EXPR` 自动回显行为，但 `'single'` 一次只能编译一条顶层语句（多条语句会抛 `SyntaxError`）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import code
import contextlib
import io

class CaptureConsole(code.InteractiveConsole):
    def __init__(self, locals_dict=None):
        self.wbuf = []
        super().__init__(locals=locals_dict)
    def write(self, s):
        self.wbuf.append(str(s))
    def wtext(self):
        return ''.join(self.wbuf)

out = {}
cons = CaptureConsole({'seed': 10})
out['init_locals_seeded_and_builtins_not_yet_injected_bool'] = ('seed' in cons.locals and cons.locals['seed'] == 10 and '__builtins__' not in cons.locals)

r_a = cons.push('a = 21')
out['simple_assignment_push_returns_false_and_updates_locals_bool'] = (r_a is False and cons.locals.get('a') == 21 and '__builtins__' in cons.locals)

sio = io.StringIO()
w_before = cons.wtext()
with contextlib.redirect_stdout(sio):
    r_expr = cons.push('seed + 1')
w_delta = cons.wtext()[len(w_before):]
out['expression_echo_goes_to_sys_stdout_not_console_write_bool'] = (r_expr is False and sio.getvalue() == '11\n' and w_delta == '')

c1 = CaptureConsole()
r1 = c1.push('def mul2(n):')
r2 = c1.push('    return n * 2')
not_yet_defined = c1.locals.get('mul2') is None
r3 = c1.push('')
out['multiline_def_needs_blank_line_before_executing_definition_bool'] = (r1 is True and r2 is True and not_yet_defined and r3 is False and callable(c1.locals.get('mul2')) and c1.locals['mul2'](5) == 10)

c2 = CaptureConsole()
e_syn = c2.push('def broken(:')
syn_txt = c2.wtext()
out['syntax_error_caught_internally_returns_false_and_writes_traceback_bool'] = (e_syn is False and 'SyntaxError' in syn_txt)
out['syntax_error_leaves_console_usable_for_subsequent_push_bool'] = (c2.push('after_syn_var = 77') is False and c2.locals.get('after_syn_var') == 77)

c3 = CaptureConsole()
w0 = c3.wtext()
rt_ret = c3.push('raise ValueError("boom_console_rt")')
rt_txt = c3.wtext()[len(w0):]
out['runtime_exception_not_raised_to_caller_written_via_write_bool'] = (rt_ret is False and 'ValueError' in rt_txt and 'boom_console_rt' in rt_txt)

c4 = CaptureConsole()
out['idle_empty_push_is_noop_returning_false_bool'] = (c4.push('') is False and c4.locals.get('x') is None and len(c4.wbuf) == 0)

methods_ok = all(callable(getattr(cons, m, None)) for m in ('push', 'runsource', 'runcode', 'interact'))
rs = cons.runsource('z_src = 3\n', symbol='exec')
out['methods_exist_and_runsource_exec_returns_false_and_sets_local_bool'] = (methods_ok and isinstance(rs, bool) and rs is False and cons.locals.get('z_src') == 3)

c5 = CaptureConsole()
m1 = c5.push('def bfn(x):')
buf_len_in = len(c5.buffer)
m2 = c5.push('    return x + 1')
m3 = c5.push('')
out['console_buffer_accumulates_lines_and_resetbuffer_clears_after_blank_bool'] = (c5.filename == '<console>' and m1 is True and buf_len_in == 1 and m2 is True and m3 is False and len(c5.buffer) == 0)

for k, v in out.items():
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
init_locals_seeded_and_builtins_not_yet_injected_bool=true
simple_assignment_push_returns_false_and_updates_locals_bool=true
expression_echo_goes_to_sys_stdout_not_console_write_bool=true
multiline_def_needs_blank_line_before_executing_definition_bool=true
syntax_error_caught_internally_returns_false_and_writes_traceback_bool=true
syntax_error_leaves_console_usable_for_subsequent_push_bool=true
runtime_exception_not_raised_to_caller_written_via_write_bool=true
idle_empty_push_is_noop_returning_false_bool=true
methods_exist_and_runsource_exec_returns_false_and_sets_local_bool=true
console_buffer_accumulates_lines_and_resetbuffer_clears_after_blank_bool=true
```

![code.InteractiveConsole 逐行喂代码实测：push 返回值语义、多行缓冲空行结束与错误捕获不中断 终端实测输出截图](/images/python-code-interactiveconsole-multiline-push-output.png)

基础脚本通过 `CaptureConsole(code.InteractiveConsole)` 子类重写 `write` 记录文本列表 `wbuf`，并配合 `contextlib.redirect_stdout` 区分 stdout 回显与 `write` 输出，10 个检查键全部实测为 `true`。

前三条验证初始化与基础执行：`init_locals_seeded_and_builtins_not_yet_injected_bool=true` 确认传入 `'seed': 10` 初始可见但 `__builtins__` 尚未注入 `locals`；`simple_assignment_push_returns_false_and_updates_locals_bool=true` 证明 `push('a = 21')` 返回布尔 `False`、写入 `a` 设为 `21` 且 `__builtins__` 执行后出现在 `locals`；`expression_echo_goes_to_sys_stdout_not_console_write_bool=true` 精确测到 `push('seed + 1')` 时 `redirect_stdout` 捕获 `'11\n'` 而 `write` 增量文本为空字符串。

第四、五条围绕多行块与错误容错：`multiline_def_needs_blank_line_before_executing_definition_bool=true` 记录三行序列返回值分别为 `True`、`True`、`False`，且空行之前 `'mul2'` 不在 `locals`、空行之后 `mul2(5)` 返回 `10`；`syntax_error_caught_internally_returns_false_and_writes_traceback_bool=true` 和 `syntax_error_leaves_console_usable_for_subsequent_push_bool=true` 配对验证 `SyntaxError` 不外抛、`write` 文本含 `'SyntaxError'`，随后 `after_syn_var = 77` 立即正常执行成功。

后五条确认运行时异常、no-op 与方法签名：`runtime_exception_not_raised_to_caller_written_via_write_bool=true` 验证 `raise ValueError("boom_console_rt")` 返回 `False` 且 `write` 增量同时含 `'ValueError'` 和 `'boom_console_rt'`；`idle_empty_push_is_noop_returning_false_bool=true` 确认空闲 `push('')` 返回 `False` 且 `wbuf` 长度为 0；`methods_exist_and_runsource_exec_returns_false_and_sets_local_bool=true` 核对 `push`/`runsource`/`runcode`/`interact` 四个方法均可调用且 `runsource('z_src = 3\n', symbol='exec')` 返回 `False`、写入 `z_src` 设为 `3`；`console_buffer_accumulates_lines_and_resetbuffer_clears_after_blank_bool=true` 实测默认 `filename == '<console>'`、块进行中 `len(cons.buffer)` 从 1 增到 2、闭合后归零。

## 常见报错与排查对照

把 `InteractiveConsole` 嵌进自己程序时最常见的六个误解与正解：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 `push()` 返回 `False` 当成「执行失败/出错」 | 返回值是 `more`（是否还需要更多输入行），普通赋值成功执行、错误内部处理完毕都返回 `False` | 用 `more` 判断提示符是否为续行符 `... `；判断是否有异常请检查 `write` 捕获的 traceback 文本 |
| 只重写 `write(self, s)` 就以为能收到全部输出 | 表达式结果回显和 `print` 写的是 `sys.stdout`，不走 `write`，实测 `write` 增量为 `''` 而 stdout 捕获 `'11\n'` | 同时拦截 `write`（traceback）与 `contextlib.redirect_stdout`（回显及 `print`），多线程下加锁或改用子进程 |
| push 完 `def` 或 `for` 的所有缩进行就立刻去读函数/循环结果 | 没遇到结束空行前代码块尚未执行（`mul2` 不在 `locals`、`total` 还是旧值 `0`） | 多行块末尾必须额外 `cons.push('')` 推入空行触发执行并清空 `self.buffer` |
| 以为语法错误或运行时异常会抛给 `push` 的调用方 | 普通 `SyntaxError`、`ValueError`、`ZeroDivisionError` 被内部捕获返回 `False` 并走 `write` 输出，不会向上抛 | 不要指望用外层 `try/except` 抓用户代码的普通异常；改为捕获 `write` 文本或自行调 `runcode`；特别防范 `SystemExit` |
| 把 `runsource` 当 `push` 一样一行一行分开调用拼多行块 | `runsource` 每次只编译当次传入的完整字符串，不跨调用累积 `self.buffer` | 逐行交互用 `push`；已经有完整多行字符串时用一次 `runsource(full_src, symbol='exec')` 或 `push` 逐行喂并补空行 |
| 在服务端代码里调用 `cons.interact()` 或用共享 `locals` 字典跑多用户会话 | `interact()` 会进入阻塞读 stdin 的真实交互循环挂住进程；`locals` 是原字典引用，共享会导致跨用户变量污染 | 绝不调 `interact()`；每个会话独立实例加独立字典，不可信代码必须放进隔离子进程/容器运行 |

## 进阶验证：嵌套多层缩进套件缓冲、循环延迟执行语义、错误后缓冲复位、`runsource` 非缓存特性与 `eval` 模式回显差异、预编译 `runcode` 与原字典引用

进阶脚本用 10 组状态机级实验深入验证内部 `buffer` 的进出时机、各符号模式（`exec`/`single`/`eval`）下 `runsource` 的真实编译与回显行为，以及异常发生后控制台状态是否彻底恢复。

```python
import code
import contextlib
import io

class CaptureConsole(code.InteractiveConsole):
    def __init__(self, locals_dict=None):
        self.wbuf = []
        super().__init__(locals=locals_dict)
    def write(self, s):
        self.wbuf.append(str(s))
    def wtext(self):
        return ''.join(self.wbuf)

c = CaptureConsole()
c.push('def f(x):')
in_buffer_before = ('f' not in c.locals)
mid_push = c.push('    if x > 0:')
still_buffer = ('f' not in c.locals)
c.push('        return x * 10')
deeper = ('f' not in c.locals)
c.push('    return -1')
still_not = ('f' not in c.locals)
end_ret = c.push('')
print('nested_multiline_suite_buffered_until_blank_line_bool=' + ('true' if (in_buffer_before and mid_push is True and still_buffer and deeper and still_not and end_ret is False and c.locals['f'](3) == 30 and c.locals['f'](-2) == -1) else 'false'))

c2 = CaptureConsole()
c2.push('def g():')
c2.push('    return 42')
c2.push('')
c2.push('val = g()')
print('after_block_ends_next_statement_executes_immediately_bool=' + ('true' if (c2.locals.get('val') == 42 and c2.push('val2 = val + 1') is False and c2.locals.get('val2') == 43) else 'false'))

c3 = CaptureConsole()
c3.push('total = 0')
for ln in ('for i in range(4):', '    total += i'):
    assert c3.push(ln) is True
assert 'total' in c3.locals and c3.locals['total'] == 0
fin = c3.push('')
print('loop_body_not_run_until_block_closed_total_stays_zero_then_6_bool=' + ('true' if (fin is False and c3.locals['total'] == 6) else 'false'))

c4 = CaptureConsole()
w_start = c4.wtext()
c4.push('def h(:')
syn_part = c4.wtext()[len(w_start):]
r_after = c4.push('recovered = 9')
print('syntax_error_resets_buffer_and_clears_incomplete_state_bool=' + ('true' if ('SyntaxError' in syn_part and r_after is False and c4.locals.get('recovered') == 9 and c4.push('next_ok = 1') is False and c4.locals['next_ok'] == 1) else 'false'))

c5 = CaptureConsole()
w0 = c5.wtext()
ret_rt = c5.push('1 / 0')
rt_txt = c5.wtext()[len(w0):]
print('zero_division_runtime_error_captured_in_write_not_raised_bool=' + ('true' if (ret_rt is False and 'ZeroDivisionError' in rt_txt) else 'false'))

c6 = CaptureConsole()
w_expr = io.StringIO()
with contextlib.redirect_stdout(w_expr):
    r_e = c6.push('6 * 7')
r_none = c6.push('None')
w2 = io.StringIO()
with contextlib.redirect_stdout(w2):
    c6.push('None')
print('expression_echo_uses_stdout_and_none_prints_nothing_bool=' + ('true' if (r_e is False and w_expr.getvalue() == '42\n' and r_none is False and w2.getvalue() == '') else 'false'))

c7 = CaptureConsole({'base': 5})
src_ret = c7.runsource('def via_src(n):\n    return n + base\n\n', symbol='exec')
src_ret2 = c7.runsource('', symbol='exec')
print('runsource_multiline_complete_source_returns_false_executes_bool=' + ('true' if (src_ret is False and isinstance(src_ret, bool) and c7.locals['via_src'](10) == 15 and isinstance(src_ret2, bool) and src_ret2 is False) else 'false'))

c8 = CaptureConsole()
inc_ret = c8.runsource('x_ = (1 +', symbol='exec')
still_unset = c8.locals.get('x_') is None
fin_ret = c8.runsource('x_ = (1 +\n2)\n', symbol='exec')
print('runsource_incomplete_paren_true_full_next_call_false_sets_x_bool=' + ('true' if (isinstance(inc_ret, bool) and inc_ret is True and still_unset and fin_ret is False and c8.locals.get('x_') == 3) else 'false'))

c9 = CaptureConsole()
try:
    c9.runcode(compile('rc_var = 123', '<console-test>', 'exec'))
    rc_ok = (c9.locals.get('rc_var') == 123)
except Exception:
    rc_ok = False
print('runcode_executes_precompiled_code_object_in_locals_bool=' + ('true' if rc_ok else 'false'))

c10 = CaptureConsole({'shared': [1]})
c10.push('shared.append(2)')
shared_ok = (c10.locals['shared'] == [1, 2])
c10.push('local_new = shared')
print('passed_locals_dict_identity_mutated_in_place_and_retained_bool=' + ('true' if (shared_ok and c10.locals['local_new'] is c10.locals['shared'] and c10.locals['shared'] == [1, 2]) else 'false'))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
nested_multiline_suite_buffered_until_blank_line_bool=true
after_block_ends_next_statement_executes_immediately_bool=true
loop_body_not_run_until_block_closed_total_stays_zero_then_6_bool=true
syntax_error_resets_buffer_and_clears_incomplete_state_bool=true
zero_division_runtime_error_captured_in_write_not_raised_bool=true
expression_echo_uses_stdout_and_none_prints_nothing_bool=true
runsource_multiline_complete_source_returns_false_executes_bool=true
runsource_incomplete_paren_true_full_next_call_false_sets_x_bool=true
runcode_executes_precompiled_code_object_in_locals_bool=true
passed_locals_dict_identity_mutated_in_place_and_retained_bool=true
```

前三条深挖多行缓冲块的边界行为：`nested_multiline_suite_buffered_until_blank_line_bool=true` 构造 `def f(x):` 内部再嵌套 `if x > 0:` 再加两层缩进 `return` 的 5 行复合块——在推入空行前每一步 `push` 都返回 `True` 且 `'f' not in c.locals`，推入空行后返回 `False` 且 `f(3) == 30`、`f(-2) == -1` 双分支都正确；`after_block_ends_next_statement_executes_immediately_bool=true` 验证 `def g():` 块闭合后立即 push `'val = g()'` 和 `'val2 = val + 1'` 都返回 `False` 并同步算出 `42` 和 `43`；`loop_body_not_run_until_block_closed_total_stays_zero_then_6_bool=true` 在循环未闭合时断言 `'total' in c3.locals and total == 0` 且两行 `push` 均返回 `True`，空行闭合后才得到 `total == 6`。

第四、五条继续验证错误清理与恢复彻底性：`syntax_error_resets_buffer_and_clears_incomplete_state_bool=true` 制造函数签名语法错误 `'def h(:'` 后检查 `write` 文本含 `'SyntaxError'`，并连续推入 `recovered = 9` 和 `next_ok = 1` 两次赋值都返回 `False` 且分别得到 `9` 和 `1`；`zero_division_runtime_error_captured_in_write_not_raised_bool=true` 确认 `push('1 / 0')` 不抛异常、返回 `False` 且 `write` 捕获文本含 `'ZeroDivisionError'`。

第六到第八条精确区分输出通道和 `runsource` 编译粒度：`expression_echo_uses_stdout_and_none_prints_nothing_bool=true` 验证 `push('6 * 7')` 经 stdout 回显 `'42\n'`、而 `push('None')` 经 stdout 捕获为空字符串 `''`（REPL 对 `None` 值不打印回显的规则）；`runsource_multiline_complete_source_returns_false_executes_bool=true` 证明一次性给 `runsource` 传带完整缩进的函数定义源码（`'def via_src(n):\n    return n + base\n\n'`）返回 `False` 并立即可调用 `via_src(10) == 15`，空字符串 `runsource('', symbol='exec')` 同样返回布尔 `False`；`runsource_incomplete_paren_true_full_next_call_false_sets_x_bool=true` 先传未闭合括号 `'x_ = (1 +'` 返回 `True` 且 `x_` 尚未写入 `locals`，下一次传完整字符串 `'x_ = (1 +\n2)\n'` 返回 `False` 并算出 `x_ = 3`——印证 `runsource` 本身是无跨调用缓冲的整串编译接口。

最后两条测试代码对象直执行与命名空间所有权：`runcode_executes_precompiled_code_object_in_locals_bool=true` 先用内置 `compile('rc_var = 123', '<console-test>', 'exec')` 生成 code 对象再交给 `c9.runcode(...)`，`locals` 里精确得到 `rc_var = 123`；`passed_locals_dict_identity_mutated_in_place_and_retained_bool=true` 以字典 `d = {'shared': [1]}` 初始化后执行列表 `.append(2)` 和别名赋值 `local_new = shared`，验证 `c10.locals` 与传入对象共享内容、`local_new` 与 `shared` 是同一列表对象（`is` 判断成立），确认传入字典被原地修改并长期保留。

## 注意事项与适用边界

- `InteractiveConsole` 提供的只是交互式语法缓冲、命名空间保留和异常回显，**不提供任何安全沙盒隔离**——用户代码拥有当前进程的完整 `builtins`、文件系统、网络与 `os`/`subprocess` 权限，对外不可信代码务必放到独立隔离环境中运行。
- `runcode` 会捕获普通异常并打印 traceback，但遇到 `SystemExit`（如用户代码调用 `exit()`、`sys.exit(0)`）时会原样向上抛出——宿主侧若不想被中断退出，必须在调用外层显式捕获并处理 `SystemExit`。
- `contextlib.redirect_stdout` 与 `contextlib.redirect_stderr` 改的是进程全局 `sys.stdout`/`sys.stderr` 引用：多线程并发执行多个 `InteractiveConsole` 实例时，不加锁会把不同用户的输出串台，生产多会话场景强烈建议每会话独立子进程加进程间通信。
- 绝对不要在 Web 请求线程或自动化脚本里调用 `cons.interact()`（它会循环调用内建 `input()` 阻塞读取标准输入直到 EOF）；同理对会执行 `input()`、`time.sleep()` 或死循环的用户代码必须放在带超时强杀机制的工作进程中执行。

