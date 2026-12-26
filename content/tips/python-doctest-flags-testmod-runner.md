---
title: Python doctest 实测：testmod 标志位、`report=False` 静默误区与 Runner 进阶控制
slug: python-doctest-flags-testmod-runner
summary: 实测 doctest 标志位、report=False 输出真相与 Runner 控制。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-07'
publishedAt: '2026-10-07'
tags:
- python
- doctest
- 单元测试
- 文档测试
- 测试工具
---

把函数用法示例写进 docstring 并让它们自动变成可执行的测试——这就是 Python 标准库 **`doctest`** 模块的核心价值：文档永远和代码行为同步，示例跑不通 CI 就红；除了入门教程里一句 `doctest.testmod()`，标准库还提供了一整套细粒度控制面：十余个 `optionflags` 行为开关、`globs` 与 `extraglobs` 注入、行内 `# doctest:` 指令、`raise_on_error` 异常中断、模块级 `__test__` 字典，以及底层的 `DocTestFinder`、`DocTestParser`、`OutputChecker` 和 `DocTestRunner` 四个可独立组合的类。

我们在 Python 3.13.10（Windows）上对这套 API 做了逐项实机验证，发现了不少「按名字想当然」就会踩中的坑：最典型的是 **`testmod(report=False)` 根本不会把失败详情静默掉——失败例子照样打印到 stdout，它只是少打末尾的汇总行**；还有布尔返回值判断 `True` 默认居然能通过预期输出 `1`（必须显式开 `DONT_ACCEPT_TRUE_FOR_1` 才严格区分）；`globs` 参数是**整体替换**被测模块全局字典而不是往上面合并（传错会把模块自己的全局变量弄丢导致 `NameError`）；模块里的 `__test__` 字典也不是 pytest/nose 风格的「`False` 表示跳过」开关（填 `False` 直接抛 `ValueError`）。下面把实测精确结论与底层组件用法系统列出。

### 1. 返回值结构与 `report` / `verbose` 的真实输出行为

`doctest.testmod(...)` 返回一个 **`doctest.TestResults` 命名元组（namedtuple）**，字段固定为 **`('failed', 'attempted')`**——可以直接 `r.failed`、`r.attempted` 访问，也可以 `failed, attempted = doctest.testmod(...)` 解包成整数。我们实测传入 2 个通过示例的函数，`report=False` 时返回 `(0, 2)`，且捕获到的 stdout 长度为 `0`（全部通过时默认不输出任何内容）。

重点看失败场景与 `report` 参数的真实作用（本机精确字符数对比）：
- 模块里 1 个通过示例 + 1 个失败示例，调用 `testmod(mod, report=False)`：返回 `(1, 2)`（`failed=1, attempted=2`），但 **stdout 里照样写出了失败详情**（在本例测试模块名下实测写出 159 个字符（字符数随文件名和函数名长度变化，非固定常数），以 `******...` 分隔线和 `File "...", line ..., in ...` 加 `Failed example:` 开头）！
- 同样内容改成 `testmod(mod, report=True)`（也是默认值）：返回相同的 `(1, 2)`，stdout 字符数变成 **305**（同一测试模块下对比）——多出来的部分正是末尾汇总报告（失败统计摘要），前 159 字符失败详情一字不差。
结论：**`report` 参数只控制「是否打印末尾汇总摘要」，不控制「失败详情是否打印」**。所以 CI 里想捕获测试输出做结构化收集或完全静默，别指望 `report=False`——要么用 `contextlib.redirect_stdout(io.StringIO())` 包住调用，要么直接用底层的 `DocTestRunner.run(test, out=...)` 传自定义输出回调（本文已实测 `out=lambda s: None` 能彻底吞掉输出）。`testmod` 的 `verbose=True` 则会让每个示例的 `Trying:` 尝试过程也打印出来（即使 `report=False` 输出也非空，我们实测 3 个全失败的例子在 `FAIL_FAST` 与普通模式下的 `failed/attempted` 分别为 `(1,1)` 与 `(3,3)`）。

### 2. 常用 `optionflags` 标志位精确数值与行为实测

`optionflags` 是按位或（`|`，用 Python 位或运算符组合）叠加的整数掩码。实测常用常量的精确整数值（全部互不重叠的 2 的幂）：
- `DONT_ACCEPT_TRUE_FOR_1 = 1`
- `DONT_ACCEPT_BLANKLINE = 2`
- `NORMALIZE_WHITESPACE = 4`
- `ELLIPSIS = 8`
- `SKIP = 16`
- `IGNORE_EXCEPTION_DETAIL = 32`
- `REPORT_UDIFF = 64`
- `REPORT_CDIFF = 128`
- `REPORT_NDIFF = 256`
- `REPORT_ONLY_FIRST_FAILURE = 512`
- `FAIL_FAST = 1024`

（上面 11 个值总和恰为 `2047 = 2^11 - 1`，每个都是独立二进制位，可安全用 `|` 组合，例如 `doctest.ELLIPSIS | doctest.NORMALIZE_WHITESPACE`。）行为细节实测如下：

- **`ELLIPSIS`（8）**：开启后预期输出里的 `...` 匹配任意子串。实测示例返回 `[1, 2, 3, 4]`、预期写 `[1, ...]`：不开标志返回 `(1, 1)`（失败），加 `optionflags=doctest.ELLIPSIS` 返回 `(0, 1)`（通过）。`OutputChecker().check_output(want, got, flags)` 直接调用结果也完全一致（返回严格的 Python 布尔 `True`/`False`）。
- **`NORMALIZE_WHITESPACE`（4）**：把所有连续空白（多个空格、换行等）压缩成单个空格后再比对。实测返回 `[1, 2, 3]`、预期写带多个不规则空格的 `[1,  2,    3]`：不开标志 `(1, 1)` 失败，加标志后 `(0, 1)` 通过。`check_output('a b c\n', 'a  b  c\n', 0)` 为 `False`、加标志为 `True`。
- **`True` 与 `1` 的默认模糊等价（大坑）**：docstring 写 `>>> f()` 返回 `True`、预期输出写 `1`——**默认配置下测试是通过的**（`testmod` 返回 `(0, 1)`）！因为 doctest 默认把 `1` 视作 `True` 的可接受表示（`1` 和 `True` 数值相等的历史兼容）。只有加上 **`doctest.DONT_ACCEPT_TRUE_FOR_1`** 后才变成 `(1, 1)` 判失败。如果你的函数严格要求返回布尔 `True`/`False` 而不是整数 `1`/`0`，建议在测试命令统一加上这个标志，或断言输出 `True`/`False` 字面量。
- **`IGNORE_EXCEPTION_DETAIL`（32）**：忽略异常消息详情，只核对异常类型。实测示例抛出 `ValueError('real detail')`、预期 Traceback 末尾写 `ValueError: different detail`：不开标志失败 `(1, 1)`，只加 `IGNORE_EXCEPTION_DETAIL`（预期输出里**不需要写 `...`**）就通过 `(0, 1)`！这非常方便用来忽略带文件路径、内存地址或端口号的不稳定异常消息——只要异常类名（如 `ValueError`、`KeyError`）保持一致即可。注意 `Traceback (most recent call last):` 头行在预期输出中仍需保留（标准 doctest 异常块格式）。
- **`FAIL_FAST`（1024）**：遇到第一个失败立即停止跑后续示例。实测含 3 个全错示例的模块：默认模式返回 `(3, 3)`，加 `FAIL_FAST` 返回 **`(1, 1)`**（只尝试了第 1 个就中止）。
- **行内 `# doctest:` 指令覆盖全局标志**：即使 `testmod` 的 `optionflags=0`，在单行示例末尾写 `# doctest: +ELLIPSIS` 或 `# doctest: +SKIP` 依然生效。实测文档串里一行 `+ELLIPSIS` 匹配列表、另一行 `+SKIP` 跳过本应失败的 `True`/`False` 断言，全局 flags 为 `0` 时仍返回 `(0, 2)` 全部通过（`+SKIP` 的示例被跳过不计失败）。指令也支持逗号分隔多个标志与 `-FLAG` 关闭标志（如 `# doctest: +ELLIPSIS, -NORMALIZE_WHITESPACE`）。

### 3. `globs` vs `extraglobs`：一个替换，一个合并（极易用反）

模块里有一个全局变量 `GVAL = 42`，docstring 示例计算 `GVAL + EXTRA` 期望 `52`（`EXTRA = 10` 来自外部注入）。实测对比：
- 传 **`globs={'EXTRA': 10}`**：返回 **`(1, 1)`（失败！）**。因为 `globs` 参数是**整体替换** doctest 用来执行示例的全局字典——模块自己的 `GVAL = 42` 不在你给的字典里，示例执行时直接触发 `NameError: name 'GVAL' is not defined`，自然匹配不到 `52`。
- 传 **`extraglobs={'EXTRA': 10}`**：返回 **`(0, 1)`（通过）**。因为 `extraglobs` 是在**模块自身全局字典的副本之上再合并（update）**你传入的额外变量，`GVAL` 和 `EXTRA` 同时在场。
- **调用方字典不被污染**：跑完后检查我们传进去的原始 `g_user = {'EXTRA': 10}`，它的键仍然只有 `['EXTRA']`——testmod 内部用副本并在每个测试结束清理示例临时变量，没有把示例里赋值的变量写回你的字典。同理，示例里写 `>>> tmp_x_var = 99` 再给下一行用，同一测试内可以正常引用（返回 `(0, 2)`），但跑完后 `'tmp_x_var' not in mod.__dict__`（模块真实命名空间保持干净）。

### 4. `raise_on_error=True` 的异常类型：不是 `AssertionError`，而是 `DocTestFailure`

很多人以为 doctest 失败抛 `AssertionError` 或 `ValueError`——实测 `testmod(mod, report=False, raise_on_error=True)` 遇到失败示例抛出的是 **`doctest.DocTestFailure`**。它的 MRO（方法解析顺序类继承链）实测为 **`['DocTestFailure', 'Exception', 'BaseException', 'object']`**——**直接继承自 `Exception`**，既不是 `AssertionError` 也不是 `ValueError` 的子类！异常实例上带有 **`.example` 和 `.test`** 两个属性（`e.example` 是 `doctest.Example` 实例，可读取 `.source` 拿到出错的示例源码行）。所以写 `pytest.raises(...)` 或外层兜底捕获时要用 `doctest.DocTestFailure` 或 `Exception`，写 `except AssertionError` 会捕不到。

### 5. 模块 `__test__` 字典：是「额外测试入口」，不是「排除名单」

pytest 用户常以为 `__test__` 可以写 `{'test_x': False}` 来跳过某些对象——在 `doctest` 里**绝对不能这么写**：
- 实测 `mod.__test__ = {'bad': False}` 后调 `doctest.DocTestFinder().find(mod)` 立即抛 **`ValueError`**，报错消息精确包含 `'__test__ values must be strings, functions, methods, classes, or modules'`（并附上 `<class 'bool'>` 指出类型错误）。
- 而往 `__test__` 里放**字符串形式的文档测试代码**是合法且会被执行的：对没有任何示例函数的空模块设置 `mod.__test__ = {'extra_doc': '>>> 40 + 2\n42\n'}`，调用 `testmod(mod, report=False)` 实测返回 **`(0, 1)`**（`attempted` 为 1，证明这条额外的字符串示例被找到并执行通过了）。合法的值类型除字符串外还可以是函数、方法、类或模块对象——它的设计用途是「显式指定额外的测试对象或独立文本测试块」。

### 6. 底层四件套：`DocTestParser`、`DocTestFinder`、`OutputChecker`、`DocTestRunner`

当你需要自定义测试发现、生成 HTML/JUnit 报告或与 `pytest`/`unittest` 集成时，直接用这四个类比 `testmod` 黑盒灵活得多：

- **`DocTestParser().parse(text)`**：把一段文本解析成交替的字符串片段与 `Example` 对象列表。实测解析 `'intro text\n>>> 1+2\n3\n>>> x=10\n'` 返回**长度 5** 的列表，元素类型名依次为 **`['str', 'Example', 'str', 'Example', 'str']`**（开头文字、示例、两段示例间文本、示例、结尾文本），其中两个 `Example.source` 分别为 `'1+2\n'` 和 `'x=10\n'`、`want` 为 `'3\n'`。直接构造 `doctest.Example('1+1\n', '2\n', lineno=7)` 的属性实测：`.source == '1+1\n'`、`.want == '2\n'`、`.lineno == 7`、`.options == {}`（字典）、`.exc_msg is None`。
- **`DocTestFinder(exclude_empty=True)`**：从模块/类/函数对象中收集 `DocTest` 对象列表。`inspect.signature` 实测 `DocTestFinder.__init__` 签名是 `(self, verbose=False, parser=..., recurse=True, exclude_empty=True)`——**类构造器默认 `exclude_empty=True`**（注意 `testmod` 函数默认参数是 `exclude_empty=False`，两者默认值不一样！）。
  **`exclude_empty` 的真正过滤口径（重点实测澄清）**：它过滤的是「**docstring 本身为空（`None` 或空串）**」的对象，而**不是**「有文字说明但没有任何 `>>>` 示例的 docstring」！我们构造一个函数只有 `'Only prose, zero examples.'` 纯文字说明（解析出 `examples` 为 `0` 个）：在 `exclude_empty=True` 下它**依然出现在结果里**（`len(examples) == 0` 的测试对象被保留），而 `__doc__` 为 `None` 的对象才被排除；`exclude_empty=False` 则会额外把 `__doc__` 为 `None` 的对象也收进来（例如 `__doc__` 为 `None` 的模块本身，多出一个名字为模块名的测试项）。返回的 `DocTest` 对象上确认存在 `.name`、`.examples`、`.globs`、`.lineno`、`.docstring`、`.filename` 等属性；其中 `t.globs` 是模块全局字典的**副本**（`g is not m.__dict__` 为 True，且包含模块级变量）。
- **`DocTestRunner(checker=None, verbose=None, optionflags=0)`**：执行 `DocTest` 的引擎。实例上的 **`runner.failures` 和 `runner.tries` 是整数计数器**（不是列表！实测类型分别为 `int`，初始/跑 1 个通过用例后分别为 `0` 和 `1`）。`.run(test)` 返回本次运行的 `TestResults`（如 `(0, 1)`），`.summarize(verbose=False)` 返回累计的 `TestResults`。当 `verbose=False` 且示例全部通过时，捕获 stdout 长度为 `0`（完全不输出）；失败时调用 `.run(test, out=lambda s: None)` 传入自定义 `out` 回调可以把失败报告文本导到你指定的地方或彻底丢弃（我们实测 `out` 回调参数受支持且计数器 `failures`/`tries` 正常累加）。`verbose=True` 时实测 stdout 输出包含 `'Trying:'` 字样。
- **`OutputChecker().check_output(want, got, optionflags)`**：不跑代码、只比对两段字符串是否符合指定 flag 规则，纯函数返回布尔值，适合自写测试框架插件时复用 doctest 的匹配规则。

## 操作与核心参数

下面脚本通过临时构造隔离的 `types.ModuleType`（注册进 `sys.modules` 并在 `finally` 中清理）演示 `doctest` 各标志位、`report=False` 输出真相、`globs`/`extraglobs` 差异、`raise_on_error` 异常类型、`__test__` 字典规则与 `DocTestRunner` 计数器，运行过程所有 doctest 自身输出均被捕获或重定向，不会污染终端。

```python
import contextlib
import io
import sys
import types
import doctest

def make_module(name, specs, extra_globals=None):
    """specs: dict of attr_name -> (callable_or_None, docstring)."""
    mod = types.ModuleType(name)
    if extra_globals:
        mod.__dict__.update(extra_globals)
    for attr, (val, doc) in specs.items():
        if callable(val):
            fn = val
            fn.__name__ = attr
            fn.__qualname__ = attr
            fn.__module__ = name
            fn.__doc__ = doc
            mod.__dict__[attr] = fn
        else:
            mod.__dict__[attr] = val
    sys.modules[name] = mod
    return mod

def run_testmod(mod, **kw):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        r = doctest.testmod(mod, **kw)
    return r, buf.getvalue()

mods = []
try:
    print('--- Flags and namedtuple result ---')
    print('Flag values: ELLIPSIS=%d NORMALIZE_WHITESPACE=%d DONT_ACCEPT_TRUE_FOR_1=%d IGNORE_EXCEPTION_DETAIL=%d SKIP=%d FAIL_FAST=%d' % (
        doctest.ELLIPSIS, doctest.NORMALIZE_WHITESPACE, doctest.DONT_ACCEPT_TRUE_FOR_1,
        doctest.IGNORE_EXCEPTION_DETAIL, doctest.SKIP, doctest.FAIL_FAST))

    m_true = make_module('core_dt_true', {'t': (lambda: True, '>>> t()\n1\n')})
    mods.append(m_true)
    r_def, _ = run_testmod(m_true, report=False)
    r_strict, _ = run_testmod(m_true, report=False, optionflags=doctest.DONT_ACCEPT_TRUE_FOR_1)
    print('True output vs expected 1: default (failed, attempted)=', tuple(r_def), 'with DONT_ACCEPT_TRUE_FOR_1=', tuple(r_strict))

    m_flags = make_module('core_dt_flags', {
        'ell': (lambda: [1, 2, 3, 4], '>>> ell()\n[1, ...]\n'),
        'ws': (lambda: [1, 2, 3], '>>> ws()\n[1,  2,    3]\n'),
        't1': (lambda: True, '>>> t1()\n1\n'),
        'ex': (lambda: (_ for _ in ()).throw(ValueError('real detail')), ">>> ex()\nTraceback (most recent call last):\nValueError: different detail\n"),
    })
    # Note: ex lambda needs docstring preserved after callable wrap; set explicitly:
    ex_fn = m_flags.ex
    ex_fn.__doc__ = ">>> raise ValueError('real detail')\nTraceback (most recent call last):\nValueError: different detail\n"
    fl = doctest.ELLIPSIS | doctest.NORMALIZE_WHITESPACE | doctest.IGNORE_EXCEPTION_DETAIL
    r_f0, _ = run_testmod(m_flags, report=False, optionflags=0)
    r_f1, _ = run_testmod(m_flags, report=False, optionflags=fl)
    r_f2, _ = run_testmod(m_flags, report=False, optionflags=fl | doctest.DONT_ACCEPT_TRUE_FOR_1)
    print('4 functions (ell, ws, t1, ex): flags=0 ->', tuple(r_f0), '| 3 flags (without DONT_ACCEPT_TRUE_FOR_1) ->', tuple(r_f1), '(all 4 pass) | adding DONT_ACCEPT_TRUE_FOR_1 ->', tuple(r_f2), '(True vs 1 now fails)')

    print('--- report=False does NOT silence failure details ---')
    m_bad = make_module('core_dt_bad', {'bad': (lambda: None, '>>> 1+1\n3\n')})
    mods.append(m_bad)
    rb0, out0 = run_testmod(m_bad, report=False)
    rb1, out1 = run_testmod(m_bad, report=True)
    print('failing example report=False -> failed/attempted =', tuple(rb0), 'stdout chars =', len(out0), '(failure detail still printed)')
    print('failing example report=True  -> failed/attempted =', tuple(rb1), 'stdout chars =', len(out1), '(summary appended)')

    print('--- globs replaces vs extraglobs merges ---')
    m_g = make_module('core_dt_g', {'g': (lambda: None, '>>> GVAL + EXTRA\n52\n')}, {'GVAL': 42})
    mods.append(m_g)
    g_user = {'EXTRA': 10}
    rg, _ = run_testmod(m_g, report=False, globs=g_user)
    rgx, _ = run_testmod(m_g, report=False, extraglobs={'EXTRA': 10})
    print('globs={"EXTRA":10} result =', tuple(rg), '| extraglobs={"EXTRA":10} result =', tuple(rgx), '| caller globs keys after =', list(g_user.keys()))

    print('--- raise_on_error and __test__ rules ---')
    try:
        run_testmod(m_bad, report=False, raise_on_error=True)
    except Exception as e:
        print('raise_on_error threw type =', type(e).__name__, '| MRO =', [c.__name__ for c in type(e).__mro__], '| example source =', repr(e.example.source))

    m_t = make_module('core_dt_test_dict', {})
    m_t.__test__ = {'extra': '>>> 40 + 2\n42\n'}
    mods.append(m_t)
    rt, _ = run_testmod(m_t, report=False)
    m_t2 = make_module('core_dt_test_bool', {})
    m_t2.__test__ = {'bad': False}
    mods.append(m_t2)
    err_msg = ''
    try:
        doctest.DocTestFinder().find(m_t2)
    except ValueError as e:
        err_msg = str(e)
    print('__test__ docstring string entry -> (failed, attempted) =', tuple(rt), '| __test__ bool value raises ValueError?', bool(err_msg))

    print('--- DocTestRunner programmatic control ---')
    m_run = make_module('core_dt_runner', {
        'ok': (lambda: 1, '>>> ok()\n1\n'),
        'no': (lambda: 1, '>>> no()\n2\n'),
    })
    mods.append(m_run)
    tests = doctest.DocTestFinder(exclude_empty=True).find(m_run)
    ok_test = [t for t in tests if t.name.endswith('.ok')][0]
    runner = doctest.DocTestRunner(optionflags=0, verbose=False)
    rr = runner.run(ok_test, out=lambda s: None)
    ss = runner.summarize(verbose=False)
    print('DocTestRunner after 1 passing run: run =', tuple(rr), 'summarize =', tuple(ss), 'failures =', runner.failures, type(runner.failures).__name__, 'tries =', runner.tries)
finally:
    for m in mods:
        sys.modules.pop(m.__name__, None)
```

| Python 3.13.10 实测行为与返回值 | 用法或默认值 | Python 3.13.10 实测行为与返回值 |
|---|---|---|
| `testmod` 返回值 `TestResults` | namedtuple `("failed", "attempted")` | 可 `.failed`/`.attempted` 访问也可元组解包；全通过 `report=False` 返回 `(0, 2)` 且无 stdout 输出 |
| `testmod(..., report=False)` 参数误区 | `report=False`（默认 `report=True`） | **只省略末尾汇总摘要，失败详情照样打到 stdout**（同一测试模块下实测 report=False 输出 159 字符、`report=True` 为 305 字符）；全通过且无 `verbose` 时才不输出 |
| `ELLIPSIS`（值 `8`）与 `NORMALIZE_WHITESPACE`（值 `4`） | 加入 `optionflags` 位或组合 | 开启 `ELLIPSIS` 后 `...` 匹配任意子串；开启 `NORMALIZE_WHITESPACE` 后多个空格折叠成一个空格 |
| `True` 对 `1` 兼容与 `DONT_ACCEPT_TRUE_FOR_1`（值 `1`） | 控制布尔与整型输出等价 | 默认返回 `True` 匹配预期 `1` 通过 `(0,1)`；加 `DONT_ACCEPT_TRUE_FOR_1` 后严格区分，变为 `(1,1)` |
| `IGNORE_EXCEPTION_DETAIL`（值 `32`） | 异常示例忽略消息详情 | 预期写标准 Traceback 头 + 异常类名（不必写 `...`），即可忽略不同异常消息文本而匹配通过 |
| `FAIL_FAST`（值 `1024`）与 `SKIP`（值 `16`） | 失败即停 / 跳过单例 | `FAIL_FAST` 使 3 个错误示例返回 `(1,1)` 而非 `(3,3)`；`SKIP` 可全局跳过也可行内 `# doctest: +SKIP` 使用 |
| 行内 `# doctest: +FLAG` 指令 | 写在 `>>>` 示例行末尾注释 | 全局 `optionflags=0` 时行内 `+ELLIPSIS`、`+SKIP` 依然生效（实测 `(0, 2)` 通过） |
| `globs` 与 `extraglobs` | `testmod` 外部变量注入 | `globs` **整体替换**模块全局字典（丢失模块原变量导致失败 `(1,1)`）；`extraglobs` **合并**进全局副本（通过 `(0,1)`）；两者均不污染调用方字典 |
| `raise_on_error=True` | 遇首个失败立即抛异常 | 抛 `doctest.DocTestFailure`（直接继承 `Exception`，不是 `AssertionError`/`ValueError`），实例带 `.example` 与 `.test` |
| 模块 `__test__` 字典 | 键为测试名，值为测试源 | 值为字符串文档测试代码会作为额外测试执行；值为 `False` 等不合法类型抛 `ValueError`（消息说明支持字符串/函数/方法/类/模块） |
| `DocTestFinder(exclude_empty=True)` | 类默认 `True`（注意 `testmod` 默认 `False`） | 排除 `__doc__` 为 `None`/空的对象；有纯文字 docstring 但无 `>>>` 的函数仍保留为 `examples` 长度 `0` 的测试项 |
| `DocTestRunner` 属性与 `.run(test, out=...)` | `runner.failures`、`runner.tries` 与输出回调 | `failures` 与 `tries` 均为整数计数器；`verbose=False` 通过时不打印；支持 `out=` 自定义回调接管输出文本 |

## 实战场景：在 pytest/CI 中稳定运行 doctest，编写跨平台与异常消息稳定的文档示例

把 doctest 接入真实项目（尤其是跨 Windows/macOS/Linux 三平台、Python 版本升级频繁的库）时，示例失败往往不是逻辑错了，而是输出里包含了平台相关路径、对象内存地址（如 `<Foo object at 0x7f9a...>`）、浮点尾数或字典顺序。下面结合实测给出稳妥的工程用法。

**1. 让示例输出确定：优先返回可预测结构，必要时组合 `ELLIPSIS | NORMALIZE_WHITESPACE | IGNORE_EXCEPTION_DETAIL`。** 写示例时先问自己「这段输出换个 Python 小版本或操作系统会不会变」：
- 返回集合/字典等顺序敏感对象时，示例里用 `sorted(...)` 排序后再展示，或者列表字面量直接 `>>> f()` 配确定顺序输出。
- 输出含长列表/内存地址时用 `...` 通配并给模块加 `ELLIPSIS`（或行内 `+ELLIPSIS`）——例如把 `<User object at 0x000001A2...>` 写成 `<User object at 0x...>`。
- 输出多空格排版（表格对齐）用 `NORMALIZE_WHITESPACE`，但注意它也会把换行压成空格，多行结构断言若需区分换行就别全局开它，改在特定行内控制。
- 测试抛错场景优先用 `pytest.raises`（若在 pytest 体系内）或在 doctest 中写标准 `Traceback` 头加异常类名并开 `IGNORE_EXCEPTION_DETAIL`，避免把 `'Invalid value: /tmp/xyz123'` 这种随临时目录变化的文本写死进预期。若写 pytest 测试套件，pytest 自带 `--doctest-modules` 插件跑 doctest，配合 `pytest.ini` 的 `doctest_optionflags = ELLIPSIS NORMALIZE_WHITESPACE IGNORE_EXCEPTION_DETAIL` 配置项可按空格分隔写标志名（无需手算位掩码）——本文的常量数值则是你直接调 Python API 时需要的精确依据。

**2. CI 收集结果别踩 `report=False` 误区；需要纯净 JUnit/XML 报告用 `DocTestRunner`。** 如果你写自研脚本汇总各模块 doctest 结果：
- 只想拿结构化 `(failed, attempted)` 且不希望 doctest 往标准输出乱打失败详情：用 `contextlib.redirect_stdout(io.StringIO())` 包住 `testmod(m, report=False, raise_on_error=False)`，或者遍历 `DocTestFinder().find(m)` 后用 `DocTestRunner(optionflags=..., verbose=False)` 对每个 `test` 调 `runner.run(test, out=collector_list.append)`，把所有输出文本收到自己的 list 里，跑完统一汇总并写入报告文件，最后看 `runner.failures` 与 `runner.tries` 整数。这样既能拿到完整失败诊断文本，又不会污染 stdout 的 JSON 机器可读输出。
- 遇到第一个失败就终止省时间用 `optionflags=doctest.FAIL_FAST`（实测 3 个失败直接停在 `(1, 1)`）；或者保留全量失败详情但日志只打第一条用 `REPORT_ONLY_FIRST_FAILURE`（512）。

**3. 严格布尔断言与外部数据注入规范。** 涉及开关/权限校验函数返回布尔值的 docstring，在测试配置里统一加 `DONT_ACCEPT_TRUE_FOR_1`——避免有人把函数改成返回 `0/1` 后文档测试还假绿。需要给 doctest 提供测试夹具（临时目录路径、固定假用户字典等）时，**用 `extraglobs` 不要用 `globs`**：`extraglobs={'tmp_dir': tmp_path}` 保留模块自身的常量与导入，只在副本上叠加夹具变量；同时记得 `tmp_dir` 里的示例临时变量不会写回模块字典，但**文件系统/外部资源副作用不会自动回滚**——在示例里创建了文件就要在后续示例里清理，或交给 pytest fixture 的临时目录自动清理机制。

**4. 避开 `__test__` 与 `DocTestFinder` 的默认差异坑。** 不要从 pytest 或 nose 照搬 `__test__ = {'foo': False}` 的写法到被 doctest 扫描的模块——`doctest` 遇到非允许类型值直接抛 `ValueError`，会导致整个模块的测试发现阶段就崩溃（而不是跳过一项）。如果你确实想排除模块里不想被 doctest 扫到的辅助函数，用命名前缀 `_`（docstring 私有对象按 doctest 默认查找规则处理）或 `testmod` 的 `name` 参数指定目标，或者自己用 `DocTestFinder` 拿到 `DocTest` 列表后按 `t.name` 过滤再交给 `DocTestRunner` 执行。另外如果你的辅助函数有纯文字 docstring 且没有任何 `>>>` 示例，本文实测它在 `DocTestFinder(exclude_empty=True)` 下仍会作为 `examples` 为空的测试项保留——用 `DocTestRunner` 自己筛测试时可以加一句 `[t for t in tests if t.examples]` 把零示例的空测试彻底滤掉，让报告计数更干净。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import io
import sys
import types
import doctest

checks = {}
def test(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False

def build_mod(mod_name, entries, extra_globals=None):
    mod = types.ModuleType(mod_name)
    if extra_globals:
        mod.__dict__.update(extra_globals)
    for fname, (val, doc) in entries.items():
        val.__module__ = mod_name
        if callable(val):
            val.__name__ = fname
            val.__qualname__ = fname
            val.__doc__ = doc
        mod.__dict__[fname] = val
    sys.modules[mod_name] = mod
    return mod

def drop_mod(mod):
    sys.modules.pop(mod.__name__, None)

def run_testmod(mod, **kw):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        r = doctest.testmod(mod, **kw)
    return r, buf.getvalue()

def t_results_namedtuple():
    m = build_mod('dt_b1', {'f': (lambda: None, '>>> 1+1\n2\n>>> 2+2\n4\n')})
    try:
        r, out = run_testmod(m, report=False)
        return isinstance(r, tuple) and isinstance(r, doctest.TestResults) and r._fields == ('failed', 'attempted') and tuple(r) == (0, 2) and r.failed == 0 and r.attempted == 2 and out == ''
    finally:
        drop_mod(m)
test('testmod_returns_testresults_namedtuple_failed_attempted_and_clean_stdout_on_pass_bool', t_results_namedtuple)

def t_counts_failure():
    m = build_mod('dt_b2', {'f': (lambda: None, '>>> 1+1\n2\n>>> 1+1\n3\n')})
    try:
        r, out = run_testmod(m, report=False)
        r_rep, out_rep = run_testmod(m, report=True)
        return tuple(r) == (1, 2) and len(out) > 0 and 'File ' in out and tuple(r_rep) == (1, 2) and len(out_rep) > len(out)
    finally:
        drop_mod(m)
test('testmod_report_false_still_prints_failure_details_but_skips_summary_bool', t_counts_failure)

def t_ellipsis():
    m = build_mod('dt_b3', {'f': (lambda: [1, 2, 3, 4], '>>> f()\n[1, ...]\n')})
    m.__dict__['f'].__doc__ = '>>> f()\n[1, ...]\n'
    try:
        r0, _ = run_testmod(m, report=False, optionflags=0)
        r1, _ = run_testmod(m, report=False, optionflags=doctest.ELLIPSIS)
        return tuple(r0) == (1, 1) and tuple(r1) == (0, 1)
    finally:
        drop_mod(m)
test('ellipsis_optionflag_enables_wildcard_output_matching_bool', t_ellipsis)

def t_ws():
    m = build_mod('dt_b4', {'f': (lambda: [1, 2, 3], '>>> f()\n[1,  2,    3]\n')})
    try:
        r0, _ = run_testmod(m, report=False, optionflags=0)
        r1, _ = run_testmod(m, report=False, optionflags=doctest.NORMALIZE_WHITESPACE)
        return tuple(r0) == (1, 1) and tuple(r1) == (0, 1)
    finally:
        drop_mod(m)
test('normalize_whitespace_optionflag_collapses_multiple_spaces_bool', t_ws)

def t_true1():
    m = build_mod('dt_b5', {'f': (lambda: True, '>>> f()\n1\n')})
    try:
        r0, _ = run_testmod(m, report=False)
        r1, _ = run_testmod(m, report=False, optionflags=doctest.DONT_ACCEPT_TRUE_FOR_1)
        return tuple(r0) == (0, 1) and tuple(r1) == (1, 1)
    finally:
        drop_mod(m)
test('true_output_1_matches_by_default_but_fails_with_dont_accept_true_for_1_bool', t_true1)

def t_exc_detail():
    doc = ">>> raise ValueError('secret-detail-abc')\nTraceback (most recent call last):\nValueError: totally-different-msg\n"
    m = build_mod('dt_b6', {'f': (lambda: None, doc)})
    try:
        r0, _ = run_testmod(m, report=False)
        r1, _ = run_testmod(m, report=False, optionflags=doctest.IGNORE_EXCEPTION_DETAIL)
        return tuple(r0) == (1, 1) and tuple(r1) == (0, 1)
    finally:
        drop_mod(m)
test('ignore_exception_detail_matches_exception_class_ignoring_message_text_bool', t_exc_detail)

def t_inline():
    doc = '>>> [1, 2, 3, 4]  # doctest: +ELLIPSIS\n[1, ...]\n>>> True  # doctest: +SKIP\nFalse\n'
    m = build_mod('dt_b7', {'f': (lambda: None, doc)})
    try:
        r, _ = run_testmod(m, report=False, optionflags=0)
        return tuple(r) == (0, 2)
    finally:
        drop_mod(m)
test('inline_directives_plus_ellipsis_and_plus_skip_work_with_global_flags_zero_bool', t_inline)

def t_globs():
    def gfn():
        pass
    m = build_mod('dt_b8', {'gfn': (gfn, '>>> GVAL + EXTRA\n52\n')}, extra_globals={'GVAL': 42})
    g_user = {'EXTRA': 10}
    try:
        rg, _ = run_testmod(m, report=False, globs=g_user)
        rgx, _ = run_testmod(m, report=False, extraglobs={'EXTRA': 10})
        return tuple(rg) == (1, 1) and tuple(rgx) == (0, 1) and list(g_user.keys()) == ['EXTRA']
    finally:
        drop_mod(m)
test('globs_replaces_module_globals_extraglobs_merges_and_caller_dict_unpolluted_bool', t_globs)

def t_raise_on_error():
    m = build_mod('dt_b9', {'f': (lambda: None, '>>> 1+1\n3\n')})
    try:
        caught = None
        try:
            run_testmod(m, report=False, raise_on_error=True)
        except Exception as e:
            caught = e
        return (type(caught) is doctest.DocTestFailure
                and [c.__name__ for c in type(caught).__mro__] == ['DocTestFailure', 'Exception', 'BaseException', 'object']
                and isinstance(caught.example, doctest.Example) and hasattr(caught, 'test'))
    finally:
        drop_mod(m)
test('raise_on_error_raises_doctestfailure_subclassing_exception_directly_with_example_bool', t_raise_on_error)

def t_dunder_test():
    m1 = build_mod('dt_b10a', {})
    m1.__test__ = {'extra_doc': '>>> 40 + 2\n42\n'}
    m2 = build_mod('dt_b10b', {})
    m2.__test__ = {'bad': False}
    try:
        r, _ = run_testmod(m1, report=False)
        err = None
        try:
            doctest.DocTestFinder().find(m2)
        except Exception as e:
            err = e
        return (tuple(r) == (0, 1) and isinstance(err, ValueError)
                and '__test__ values must be strings, functions, methods, classes, or modules' in str(err))
    finally:
        drop_mod(m1)
        drop_mod(m2)
test('module_dunder_test_accepts_docstring_strings_but_bool_value_raises_valueerror_bool', t_dunder_test)

if len(checks) != 10:
    raise RuntimeError('Expected 10 keys, got ' + str(len(checks)))
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
testmod_returns_testresults_namedtuple_failed_attempted_and_clean_stdout_on_pass_bool=true
testmod_report_false_still_prints_failure_details_but_skips_summary_bool=true
ellipsis_optionflag_enables_wildcard_output_matching_bool=true
normalize_whitespace_optionflag_collapses_multiple_spaces_bool=true
true_output_1_matches_by_default_but_fails_with_dont_accept_true_for_1_bool=true
ignore_exception_detail_matches_exception_class_ignoring_message_text_bool=true
inline_directives_plus_ellipsis_and_plus_skip_work_with_global_flags_zero_bool=true
globs_replaces_module_globals_extraglobs_merges_and_caller_dict_unpolluted_bool=true
raise_on_error_raises_doctestfailure_subclassing_exception_directly_with_example_bool=true
module_dunder_test_accepts_docstring_strings_but_bool_value_raises_valueerror_bool=true
```

![Python doctest 实测：testmod 标志位、`report=False` 静默误区与 Runner 进阶控制 终端实测输出截图](/images/python-doctest-flags-testmod-runner-output.png)

基础脚本在 Python 3.13.10 独立子进程运行，所有临时模块注册进 `sys.modules` 并在测试后从 `sys.modules` 移除，`testmod` 输出全部经 `redirect_stdout` 捕获，不向真实终端或 stderr 写额外内容，10 个检查键全部输出 `true`。
- `testmod_returns_testresults_namedtuple_failed_attempted_and_clean_stdout_on_pass_bool=true` 验证返回 `doctest.TestResults` 元组且 `_fields` 精确为 `('failed', 'attempted')`，全通过 「report=False」 输出为空、结果 `(0, 2)`。
- `testmod_report_false_still_prints_failure_details_but_skips_summary_bool=true` 实测核心误区：「report=False」 遇失败仍向 stdout 打印失败详情（字符数大于 0 且含 `'File '` 位置头），而 「report=True」 输出更长（多出的部分是汇总行），两次 `failed/attempted` 均为 `(1, 2)`。
- `ellipsis_optionflag_enables_wildcard_output_matching_bool=true` 验证 `...` 预期在默认 「optionflags=0」 下失败、开启 `ELLIPSIS` 后通过。
- `normalize_whitespace_optionflag_collapses_multiple_spaces_bool=true` 验证多个不规则空格在开启 `NORMALIZE_WHITESPACE` 后被折叠匹配成功。
- `true_output_1_matches_by_default_but_fails_with_dont_accept_true_for_1_bool=true` 证明返回 `True` 预期 `1` 默认通过 `(0,1)`，加 `DONT_ACCEPT_TRUE_FOR_1` 后变为 `(1,1)`。
- `ignore_exception_detail_matches_exception_class_ignoring_message_text_bool=true` 验证 `ValueError` 消息不同在未开标志时失败、加 `IGNORE_EXCEPTION_DETAIL`（不写 `...`）后通过 `(0,1)`。
- `inline_directives_plus_ellipsis_and_plus_skip_work_with_global_flags_zero_bool=true` 确认全局 flags 为 0 时行内 `# doctest: +ELLIPSIS` 与 `+SKIP` 仍生效，结果 `(0, 2)`。
- `globs_replaces_module_globals_extraglobs_merges_and_caller_dict_unpolluted_bool=true` 对比 `globs` 替换全局变量导致失败 `(1,1)` 与 `extraglobs` 合并通过 `(0,1)`，且传入的 `g_user` 键保持只有 `'EXTRA'` 未被污染。
- `raise_on_error_raises_doctestfailure_subclassing_exception_directly_with_example_bool=true` 核对 「raise_on_error=True」 抛出类型精确为 `doctest.DocTestFailure`、直接继承 `Exception`、带 `.example`（`Example` 实例）与 `.test` 属性。
- `module_dunder_test_accepts_docstring_strings_but_bool_value_raises_valueerror_bool=true` 验证 `__test__` 字符串示例被额外执行（「attempted=1」 通过），而布尔值 `False` 触发带特定说明文本的 `ValueError`。

## 常见报错与排查对照

doctest 标志位与关键 API 参数实测对照表（Python 3.13.10）：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `testmod(m, report=False)` 期待「静默跑测试不打印任何东西」 | 失败详情照样输出到 stdout 污染机器可读报告 | 用 `contextlib.redirect_stdout` 包裹，或改用 `DocTestRunner.run(test, out=...)` 自定义输出目标 |
| 在 `except AssertionError` 里捕获 `raise_on_error=True` 的失败 | `DocTestFailure` 直接继承 `Exception`，不是 `AssertionError` 子类，根本捕不到 | 捕获 `doctest.DocTestFailure` 并读取 `e.example.source` 定位失败示例 |
| 写 `globs={"FIXTURE": v}` 给模块注入额外测试变量后所有用到模块常量的示例都报 `NameError` | `globs` 会完全替换模块全局字典，模块自身的全局常量/导入全丢 | 注入额外夹具一律改用 `extraglobs={...}` 参数 |
| 模仿 pytest 写 `__test__ = {"helper": False}` 排除函数 | doctest 对 `__test__` 的值类型有严格限制，`False` 直接让整个 `find` 抛 `ValueError` | 需要自定义过滤就用 `DocTestFinder` 拿到列表后按名称/`t.examples` 过滤再交给 `DocTestRunner` |
| 布尔函数预期输出写 `1`/`0` 而不加 `DONT_ACCEPT_TRUE_FOR_1` | 默认 `True` 与 `1` 视为等价，函数误改成返回 `int` 时测试仍通过 | 开启 `DONT_ACCEPT_TRUE_FOR_1` 或预期输出明确写 `True`/`False` |
| 用 `exclude_empty=True` 想把「只有说明文字没有示例」的函数从结果里剔掉 | `exclude_empty` 过滤的是空 docstring 而非零示例 docstring，纯文字说明函数仍会以 `examples=[]` 保留 | 自己再过滤一遍：`[t for t in finder.find(m) if t.examples]` |

## 进阶验证：11 个标志位数值、Parser/Example 字段、`OutputChecker`、`DocTestFinder` 的 `exclude_empty` 真实口径、`DocTestRunner` 计数与输出回调、`FAIL_FAST`

进阶脚本深入 `doctest` 的底层解析、查找、比对与执行四个组件，直接测量各构造器签名、默认值、实例属性类型与计数器变化。

```python
import contextlib
import inspect
import io
import sys
import types
import doctest

checks = {}
def test(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False

def build_mod(mod_name, entries, extra_globals=None):
    mod = types.ModuleType(mod_name)
    if extra_globals:
        mod.__dict__.update(extra_globals)
    for fname, (val, doc) in entries.items():
        val.__module__ = mod_name
        if callable(val):
            val.__name__ = fname
            val.__qualname__ = fname
            val.__doc__ = doc
        mod.__dict__[fname] = val
    sys.modules[mod_name] = mod
    return mod

def drop_mod(mod):
    sys.modules.pop(mod.__name__, None)

def run_testmod(mod, **kw):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        r = doctest.testmod(mod, **kw)
    return r, buf.getvalue()

def t_flag_values():
    names_vals = [
        ('DONT_ACCEPT_TRUE_FOR_1', 1), ('DONT_ACCEPT_BLANKLINE', 2), ('NORMALIZE_WHITESPACE', 4),
        ('ELLIPSIS', 8), ('SKIP', 16), ('IGNORE_EXCEPTION_DETAIL', 32), ('REPORT_UDIFF', 64),
        ('REPORT_CDIFF', 128), ('REPORT_NDIFF', 256), ('REPORT_ONLY_FIRST_FAILURE', 512), ('FAIL_FAST', 1024),
    ]
    return all(getattr(doctest, n) == v for n, v in names_vals) and sum(v for _, v in names_vals) == 2047
test('optionflag_constants_exact_powers_of_two_1_through_1024_bool', t_flag_values)

def t_parser():
    p = doctest.DocTestParser()
    parsed = p.parse('intro text\n>>> 1+2\n3\n>>> x=10\n')
    types_l = [type(x).__name__ for x in parsed]
    exs = [x for x in parsed if isinstance(x, doctest.Example)]
    ex_ctor = doctest.Example('1+1\n', '2\n', lineno=7)
    return (len(parsed) == 5 and types_l == ['str', 'Example', 'str', 'Example', 'str']
            and exs[0].source == '1+2\n' and exs[0].want == '3\n' and exs[1].source == 'x=10\n'
            and ex_ctor.source == '1+1\n' and ex_ctor.want == '2\n' and ex_ctor.lineno == 7
            and ex_ctor.options == {} and ex_ctor.exc_msg is None)
test('doctest_parser_and_example_fields_source_want_lineno_options_bool', t_parser)

def t_outcheck():
    oc = doctest.OutputChecker()
    return (oc.check_output('5\n', '5\n', 0) is True
            and oc.check_output('[1, ...]\n', '[1, 2, 3]\n', 0) is False
            and oc.check_output('[1, ...]\n', '[1, 2, 3]\n', doctest.ELLIPSIS) is True
            and oc.check_output('a b c\n', 'a  b  c\n', 0) is False
            and oc.check_output('a b c\n', 'a  b  c\n', doctest.NORMALIZE_WHITESPACE) is True)
test('outputchecker_check_output_direct_calls_respect_flags_bool', t_outcheck)

def t_finder_empty():
    def with_ex():
        pass
    def txt_only():
        pass
    m = build_mod('dt_a4', {'with_ex': (with_ex, '>>> 1\n1\n'), 'txt_only': (txt_only, 'Only prose, zero examples.')})
    try:
        default_excl = inspect.signature(doctest.DocTestFinder.__init__).parameters['exclude_empty'].default
        t_def = doctest.DocTestFinder().find(m)
        t_all = doctest.DocTestFinder(exclude_empty=False).find(m)
        t_def_ex = doctest.DocTestFinder(exclude_empty=True).find(m)
        names_true = {t.name for t in t_def_ex}
        names_all = {t.name for t in t_all}
        diff_names = names_all - names_true
        txt_zero_kept = any(t.name.endswith('txt_only') and len(t.examples) == 0 for t in t_def_ex)
        with_ex_one = any(t.name.endswith('with_ex') and len(t.examples) == 1 for t in t_def_ex)
        attrs_ok = all(hasattr(t_def_ex[0], a) for a in ('name', 'examples', 'globs', 'lineno', 'docstring', 'filename'))
        return (default_excl is True and len(t_def_ex) == 2 and len(t_def) == 2
                and len(t_all) == 3 and diff_names == {m.__name__}
                and txt_zero_kept and with_ex_one and attrs_ok)
    finally:
        drop_mod(m)
test('doctestfinder_exclude_empty_filters_empty_docstring_not_zero_example_docstring_bool', t_finder_empty)

def t_runner_pass():
    m = build_mod('dt_a5', {'f': (lambda: [1, 2], '>>> f()\n[1, ...]\n')})
    try:
        tests = doctest.DocTestFinder(exclude_empty=True).find(m)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            runner = doctest.DocTestRunner(optionflags=doctest.ELLIPSIS, verbose=False)
            rr = runner.run(tests[0])
            ss = runner.summarize(verbose=False)
        return (isinstance(rr, doctest.TestResults) and tuple(rr) == (0, 1) and tuple(ss) == (0, 1)
                and runner.failures == 0 and isinstance(runner.failures, int)
                and runner.tries == 1 and isinstance(runner.tries, int) and buf.getvalue() == '')
    finally:
        drop_mod(m)
test('doctestrunner_verbose_false_run_summarize_counts_and_int_counters_bool', t_runner_pass)

def t_runner_fail():
    m = build_mod('dt_a6', {'f': (lambda: None, '>>> 1+1\n3\n')})
    try:
        tests = doctest.DocTestFinder(exclude_empty=True).find(m)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            runner = doctest.DocTestRunner(verbose=False)
            rr = runner.run(tests[0], out=lambda s: None)
            ss = runner.summarize(verbose=False)
        return (tuple(rr) == (1, 1) and tuple(ss) == (1, 1) and runner.failures == 1 and runner.tries == 1)
    finally:
        drop_mod(m)
test('doctestrunner_failure_increments_failures_tries_and_custom_out_callback_supported_bool', t_runner_fail)

def t_finder_globs_copy():
    def f():
        pass
    m = build_mod('dt_a7', {'f': (f, '>>> GVAL + 1\n43\n')}, extra_globals={'GVAL': 42})
    try:
        tests = doctest.DocTestFinder(exclude_empty=True).find(m)
        g = tests[0].globs
        return isinstance(g, dict) and g.get('GVAL') == 42 and g is not m.__dict__
    finally:
        drop_mod(m)
test('found_doctest_globs_is_copy_of_module_globals_containing_module_vars_bool', t_finder_globs_copy)

def t_runner_verbose():
    m = build_mod('dt_a8', {'f': (lambda: None, '>>> 2+2\n4\n')})
    try:
        tests = doctest.DocTestFinder(exclude_empty=True).find(m)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            runner = doctest.DocTestRunner(verbose=True)
            runner.run(tests[0])
        out = buf.getvalue()
        return len(out) > 0 and 'Trying:' in out
    finally:
        drop_mod(m)
test('doctestrunner_verbose_true_prints_trying_lines_for_passing_examples_bool', t_runner_verbose)

def t_fail_fast():
    m = build_mod('dt_a9', {'f': (lambda: None, '>>> 1\n2\n>>> 3\n4\n>>> 5\n6\n')})
    try:
        r_ff, _ = run_testmod(m, report=False, optionflags=doctest.FAIL_FAST)
        r_all, _ = run_testmod(m, report=False, optionflags=0)
        r_verb, out_verb = run_testmod(m, report=False, verbose=True)
        return tuple(r_ff) == (1, 1) and tuple(r_all) == (3, 3) and tuple(r_verb) == (3, 3) and len(out_verb) > 0
    finally:
        drop_mod(m)
test('fail_fast_stops_after_first_failure_and_verbose_prints_output_bool', t_fail_fast)

def t_example_locals_isolated():
    m = build_mod('dt_a10', {'f': (lambda: None, '>>> tmp_x_var = 99\n>>> tmp_x_var\n99\n')})
    try:
        r1, _ = run_testmod(m, report=False)
        r2, _ = run_testmod(m, report=False)
        return tuple(r1) == (0, 2) and tuple(r2) == (0, 2) and 'tmp_x_var' not in m.__dict__
    finally:
        drop_mod(m)
test('example_assigned_variables_do_not_leak_into_module_dict_and_repeat_runs_identical_bool', t_example_locals_isolated)

if len(checks) != 10:
    raise RuntimeError('Expected 10 keys, got ' + str(len(checks)))
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
optionflag_constants_exact_powers_of_two_1_through_1024_bool=true
doctest_parser_and_example_fields_source_want_lineno_options_bool=true
outputchecker_check_output_direct_calls_respect_flags_bool=true
doctestfinder_exclude_empty_filters_empty_docstring_not_zero_example_docstring_bool=true
doctestrunner_verbose_false_run_summarize_counts_and_int_counters_bool=true
doctestrunner_failure_increments_failures_tries_and_custom_out_callback_supported_bool=true
found_doctest_globs_is_copy_of_module_globals_containing_module_vars_bool=true
doctestrunner_verbose_true_prints_trying_lines_for_passing_examples_bool=true
fail_fast_stops_after_first_failure_and_verbose_prints_output_bool=true
example_assigned_variables_do_not_leak_into_module_dict_and_repeat_runs_identical_bool=true
```

前三条验证纯数据结构与无状态比对器：
- `optionflag_constants_exact_powers_of_two_1_through_1024_bool=true` 精确核对从 「DONT_ACCEPT_TRUE_FOR_1=1」 到 「FAIL_FAST=1024」 共 11 个标志常量都是连续 2 的幂且总和为 `2047`。
- `doctest_parser_and_example_fields_source_want_lineno_options_bool=true` 验证 `DocTestParser().parse` 返回 5 段交替 `str`/`Example`，`Example` 实例的 `source`、`want`、`lineno`、「options={}」、「exc_msg=None」 与构造参数精确一致。
- `outputchecker_check_output_direct_calls_respect_flags_bool=true` 用 `OutputChecker().check_output` 直接验证精确相等、`ELLIPSIS` 开关差异及 `NORMALIZE_WHITESPACE` 开关差异均返回预期布尔值。

第四到第六条深入查找器与执行器：`doctestfinder_exclude_empty_filters_empty_docstring_not_zero_example_docstring_bool=true` 测出关键口径：`DocTestFinder.__init__` 默认 「exclude_empty=True」，且它只排除 `__doc__` 为空/`None` 的对象——纯文字无示例的函数 docstring 仍以 `len(examples)==0` 保留在结果中（模块 `__doc__` 为 `None` 的项只在 「exclude_empty=False」 时出现），同时核对 `DocTest` 对象六个核心属性齐全；`doctestrunner_verbose_false_run_summarize_counts_and_int_counters_bool=true` 验证 「verbose=False」 全通过时 stdout 为空，`run` 与 `summarize` 均返回 `TestResults(0, 1)`，`runner.failures`（0）和 `runner.tries`（1）都是整数；`doctestrunner_failure_increments_failures_tries_and_custom_out_callback_supported_bool=true` 验证失败用例计数为 「failures=1, tries=1」，并支持 `runner.run(test, out=lambda s: None)` 自定义输出接收回调。

最后四条验证作用域隔离与详细度/快速失败选项：`found_doctest_globs_is_copy_of_module_globals_containing_module_vars_bool=true` 确认 `t.globs` 是包含模块全局变量的字典副本而非模块原始 `__dict__` 本体；`doctestrunner_verbose_true_prints_trying_lines_for_passing_examples_bool=true` 确认 「verbose=True」 会输出含 `'Trying:'` 的详细过程文本；`fail_fast_stops_after_first_failure_and_verbose_prints_output_bool=true` 验证 `FAIL_FAST` 将 3 个失败示例中止在第 1 个（`(1, 1)`）而默认跑满 `(3, 3)`，`testmod` 的 「verbose=True」 即使 「report=False」 也输出非空文本；`example_assigned_variables_do_not_leak_into_module_dict_and_repeat_runs_identical_bool=true` 验证示例内赋值的变量不泄漏进模块 `__dict__`，且同一模块重复运行结果稳定一致。

## 注意事项与适用边界

- doctest 比对的是标准输出 `repr` 文本（例如字符串结果带引号、字典按键顺序打印），不是调用 Python 对象相等性——写字符串示例时预期输出别漏掉外层引号，也别把 print 的副作用返回值（`None`）当成函数返回值写进预期。
- `NORMALIZE_WHITESPACE` 会把换行也压缩成空格，对依赖多行缩进格式（如表格、帮助信息排版、ASCII 图形）的示例开启它可能掩盖真实的格式回归；`ELLIPSIS` 的 `...` 太贪心时也可能让「少打印了关键报错字段」的错误蒙混过关，通配范围应写得尽量具体。
- `testmod` / `DocTestRunner` 执行示例时虽然使用 `globs` 副本并在测试后清理变量，但示例对**外部世界**的副作用（创建/修改文件、改环境变量、写数据库、修改可变全局列表内部元素）不会自动撤销；涉及外部状态的示例务必自清理或使用临时目录隔离。
- 在 `doctest` 字符串示例里写 `raise` 异常预期时，预期输出第一行固定是 `Traceback (most recent call last):`；如果异常消息里含有正则敏感或空白不稳定的内容，优先用 `IGNORE_EXCEPTION_DETAIL` 或显式 `...`（配合 `ELLIPSIS`）而不是手写一长串精确消息，减少跨 Python 版本维护成本。

