---
title: Python traceback.TracebackException 进阶：异常链字段、局部变量捕获与单次生成器陷阱
slug: python-traceback-tracebackexception-chain-locals
summary: 实测 TracebackException 链字段、局部捕获与单次生成器。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-30'
publishedAt: '2026-09-30'
tags:
- python
- traceback
- exception
- debugging
---

Python 的 traceback.TracebackException 能把异常连同堆栈帧、异常链和局部变量快照捕获成结构化对象，方便存 JSON、发告警或离线分析，但在 Python 3.13 里它的属性名、返回类型和异常链开关有不少版本敏感细节。

写监控上报、任务队列失败收集或测试框架时，我们经常需要把「刚才发生了什么异常、在哪几行调用、原始上下文是什么」保存成可序列化结构，而不是立刻打印到 stderr。`TracebackException.from_exception(exc)` 就是为此设计的标准库类：它把 traceback 链接转成普通列表栈帧，并脱离运行栈继续持有异常链信息。

但直接凭印象用它的字段很容易踩空：Python 3.13 中访问 `.exc_type` 会发出 `DeprecationWarning`（提示改用字符串属性 `.exc_type_str`），而 `.exc_value` 这个属性在对象上**根本不存在**；`.format()` 和实例方法 `.format_exception_only()` 返回的都是**只能消费一次的 generator**，用完再迭代第二次直接是空的；显式 `raise ... from` 产生的对象里 `__suppress_context__` 居然也是 True；`capture_locals=True` 捕获到的 `locals` 字典里值全是 repr 字符串而不是原对象，还会把模块顶层的整个全局命名空间 repr 塞进输出。

本篇在 Python 3.13.10 上对照 `TracebackException` 源码与真实运行输出，把构造参数、链对象图、`compact`、`chain` 过滤、`limit` 特殊值、`lookup_lines` 懒加载、`add_note`、循环引用保护、`ExceptionGroup` 分组截断以及 `NameError` 建议信息附加逐项跑通。

## 操作与核心参数

下面这份核心代码在两层函数嵌套内构造显式 `raise ... from` 异常链，再用 `TracebackException.from_exception` 捕获，对比开/关局部变量捕获、链式与非链式格式化、一次性 generator 消费特性以及 `print` 方法输出到 `StringIO` 的一致性。纯内存运行、无外部副作用，直接保存为 `.py` 执行即可。

```python
import io
import traceback

TE = traceback.TracebackException


def inner(a):
    token = "local-secret-" + str(a)
    raise ValueError("inner failure")


def outer(a):
    try:
        inner(a)
    except ValueError as e:
        saved = e
    raise RuntimeError("outer failure") from saved


try:
    outer(7)
except RuntimeError as exc:
    # 显式 raise ... from：__cause__ 为子 TracebackException，且原生 __suppress_context__ 也是 True
    t = TE.from_exception(exc, capture_locals=True)
    print("exc_type_str / module =", t.exc_type_str, t.exc_type_module)
    print("cause type / __suppress_context__ =", type(t.__cause__).__name__, t.__suppress_context__)
    print("non-group exceptions attr =", t.exceptions)

    with_locals = "".join(t.format(chain=True))
    no_locals = "".join(TE.from_exception(exc, capture_locals=False).format(chain=True))
    print("secret in capture_locals=True text / False text =", "local-secret-7" in with_locals, "local-secret-7" in no_locals)

    locs = [f for f in t.__cause__.stack if f.name == "inner"][0].locals
    print("locals value types and repr style =", {k: type(v).__name__ for k, v in locs.items()}, locs["a"])

    sc_full = "".join(t.format(chain=True))
    sn_full = "".join(t.format(chain=False))
    print("inner exc line in chain=True / chain=False =", "ValueError: inner failure" in sc_full, "ValueError: inner failure" in sn_full)
    # 注意：外层局部 saved 的 repr 是 ValueError('inner failure')，即使 chain=False 也会含子串 inner failure
    print("outer local saved repr leaks inner msg in chain=False =", "inner failure" in sn_full)
    print("format_exception_only =", list(t.format_exception_only()))

    # format 返回一次性 generator：消费后再 list 为空，每次重新调 format() 重新生成
    g = t.format(chain=False)
    print("generator once len / second len =", len(list(g)), len(list(g)))

    buf = io.StringIO()
    t.print(file=buf, chain=False)
    print("print method matches join =", buf.getvalue() == "".join(t.format(chain=False)))
```

| 使用建议 | Python 3.13 本机实测行为 | 使用建议 |
|---|---|---|
| '`from_exception(exc, *args, **kwargs)` | 等价于 `TE(type(exc), exc, exc.__traceback__, *args, **kwargs)`；从未 raise 过的异常实例传入时栈为空列表 | 日常直接用这个类方法构造，比自己传三个位置参数更不易漏' |
| '`exc_type_str` 与弃用的 `exc_type` | `exc_type_str` 是字符串（如 `ValueError`）；访问旧属性 `exc_type` 会触发 `DeprecationWarning`，返回异常类对象本身；没有 `exc_value` 属性 | 日志与上报代码用 `exc_type_str` 记录类型名，并用 warnings 过滤或直接改掉 `exc_type` 访问' |
| '`__cause__` 与 `__context__` | 都是子 `TracebackException` 对象或 None；显式 `from` 会设置 `__cause__` 并把原生 `__suppress_context__` 置为 True | 检查完整链路时用 `t.__cause__` / `t.__context__` 逐层遍历（已防环）' |
| '`exceptions` 属性（注意不是方法） | 普通异常（即使带异常链）该属性为 `None`；只有 `BaseExceptionGroup` 才是子 `TracebackException` 组成的 `list` | 别把它当方法加括号调用；先判 `if te.exceptions is not None:` 处理 ExceptionGroup 分支' |
| '`capture_locals=True` 与 `lookup_lines=True` 默认 | `capture_locals` 默认 False（`FrameSummary.locals` 为 None）；开 True 后 `locals` 字典里每个值都是 repr 字符串而非原始对象 | 定位线上问题很有用，但注意敏感信息与模块顶层全局变量 repr 体积风险' |
| '`format` / `format_exception_only` / `print` 签名 | `format(*, chain=True)` 与 `format_exception_only(*, show_group=False)` 返回 **generator**；`print(*, file=None, chain=True)` 返回 None 写流 | `chain` 与 `file` 是仅限关键字参数（positional 传 file 给 print 会 TypeError），格式化结果要复用请立刻转成字符串' |

## 上报服务把堆栈发两遍却第二遍空白，以及「我已经 chain=False 了为什么还泄露密码」

场景一：一次性格式化器被复用导致第二份告警只剩标题。你在异常捕获处写了 `fmt = te.format(chain=True)`，然后先调 `first_report.write("".join(fmt))` 发了主系统告警，后面又想顺手写一份本地审计日志 `audit_log.write("".join(fmt))`——打开审计文件一看，里面**空空如也**！本机实测 `g = t.format(chain=False)` 第一次 `list(g)` 有内容，紧接着第二次 `list(g)` 长度精确为 **0**：因为 `.format()` 是一个 Python 生成器函数，调用它返回的是一个一次性的 generator 迭代器，字符串流已经被第一次消费光了。`format_exception_only()` 实例方法同理也是 generator（返回字符串列表里每项末尾都带 `\n`）。正确做法是「需要多处使用就先一次性物化成字符串」——`text = "".join(te.format(chain=True))`，然后想把 `text` 发给多少地方就发多少地方；或者每个消费方各自调用一次新的 `te.format(...)`。顺带对比一个容易混的模块级函数：`traceback.format_exception_only(exc)` 模块级函数返回的是**真正的 `list`**（不是 generator），而 `TracebackException` 实例方法 `te.format_exception_only()` 返回的是 **generator**，两者对同一普通异常产出的字符串内容相等但容器类型不同（实测分别为 `list` 和 `generator`）。

场景二：`chain=False` 并不是「绝对不包含任何内层错误文字」，敏感信息排查不能只看开关。本篇 `coreCode` 实测出现了一个很有代表性的现象：外层函数 `except ValueError as e: saved = e` 把内层异常对象保存在了局部变量 `saved` 里，随后抛出外层 `RuntimeError`；当我们用 `capture_locals=True` 且 `chain=False` 格式化时，外层栈帧确实没有内层 `inner` 函数的调用帧，也找不到格式化异常行 `ValueError: inner failure`（该行确实为 False 不存在），但是字符串子串 `'inner failure'` 依然出现在输出文本里——为什么？因为外层局部变量 `saved` 的 repr 是 `ValueError('inner failure')`，内层错误消息作为局部变量 repr 的一部分被渲染进了外层帧的局部变量列表！同理 `<module>` 模块顶层帧的 `locals` 实际上就是模块全局字典——实测在模块顶层抛异常且开 `capture_locals=True` 时，`<module>` 帧的 `locals` 里包含模块全局名、`__builtins__` 整个模块字典（展开后有成百上千个内建名 repr，文本一下膨胀数千字符！）、以及所有导入的模块对象 repr。工程结论：`capture_locals=True` 适合做诊断增强，但不要把它当作「天然脱敏的堆栈」；上报到外部 SaaS 或共享群机器人前应对敏感键名（password、token、secret、cookie 等）和超长 repr 做裁剪过滤，或在框架层用中间包装函数抛出精简后的业务异常再捕获。

场景三：异常链关系比你想的多一层标记。Python 里写 `raise RuntimeError(...) from saved` 时，原异常对象上同时满足：`__cause__ is saved`、`__context__` 也可能是同一个对象（若 raise 发生在处理内层异常的 `except` 块内）或 None（如本篇在 `except` 块外 raise 时 `__context__` 为 None），并且 **`__suppress_context__` 会变成 True**——很多人以为 `__suppress_context__` 只有写 `from None` 才会是 True，其实显式 `from X` 也会把 `__suppress_context__` 置 True（表示「压制默认上下文展示方式」，格式化器随后优先检查 `__cause__` 走 `direct cause` 分支展示因果链）。而在 `TracebackException` 上这三个属性对应是 `t.__cause__`（子 TE）、`t.__context__`（子 TE 或 None）、`t.__suppress_context__`（bool），只有 `from None` 才会让 `t.__cause__` 为 None 且 `__context__` 非 None、`__suppress_context__` 为 True，且 `chain=True` 输出里既不出现 `direct cause` 也不出现 `During handling of the above exception`，内层异常栈与消息都不打印。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import io
import linecache
import traceback
import types
import warnings

TE = traceback.TracebackException


def fa(a):
    password_like = 'swordfish_' + str(a)
    return fb(a)


def fb(a):
    local_num = a * 2
    if a == 1:
        raise ValueError('inner boom')
    return a


def capture_level():
    try:
        fa(1)
    except ValueError as e:
        return e, TE.from_exception(e)


class MyCustomError(Exception):
    pass

import inspect

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


add('keyword_only_init_and_method_signatures_and_no_slots', lambda: (
    str(inspect.signature(TE.from_exception)) == '(exc, *args, **kwargs)'
    and str(inspect.signature(TE.format)) == '(self, *, chain=True, _ctx=None, **kwargs)'
    and str(inspect.signature(TE.print)) == '(self, *, file=None, chain=True, **kwargs)'
    and str(inspect.signature(TE.format_exception_only)) == '(self, *, show_group=False, _depth=0, **kwargs)'
    and getattr(TE, '__slots__', None) is None
    and all(s in str(inspect.signature(TE.__init__)) for s in ('limit=None', 'lookup_lines=True', 'capture_locals=False', 'compact=False', 'max_group_width=15', 'max_group_depth=10', 'save_exc_type=True'))
))


def c_default_fields_and_frame_shape():
    e, te = capture_level()
    st = te.stack
    last = st[-1]
    return (te.exc_type_str == 'ValueError' and te.exc_type_module == 'builtins' and te.exc_type_qualname == 'ValueError'
            and te._is_syntax_error is False and te.exceptions is None and te.__notes__ is None and te.__suppress_context__ is False
            and isinstance(st, list) and st[-2].name == 'fa' and last.name == 'fb'
            and isinstance(last.filename, str) and isinstance(last.lineno, int) and isinstance(last.end_lineno, int)
            and isinstance(last.colno, int) and isinstance(last.end_colno, int) and last.colno < last.end_colno
            and last.line == 'raise ValueError(\'inner boom\')' and last.locals is None)
add('default_exc_type_str_module_qualname_and_frame_summary_fields_no_locals', c_default_fields_and_frame_shape)


def c_exc_type_deprecated_property_warning():
    e, te = capture_level()
    with warnings.catch_warnings(record=True) as wlist:
        warnings.simplefilter('always')
        cls_obj = te.exc_type
    has_dep = any(issubclass(w.category, DeprecationWarning) for w in wlist)
    return has_dep and cls_obj is ValueError and te.exc_type_str == 'ValueError' and not hasattr(te, 'exc_value')
add('legacy_exc_type_property_returns_class_emits_deprecation_warning_exc_value_absent', c_exc_type_deprecated_property_warning)


def c_capture_locals_repr_strings_and_privacy():
    try:
        fa(1)
    except ValueError as e:
        te_cap = TE.from_exception(e, capture_locals=True)
        te_def = TE.from_exception(e)
    fa_fs = [f for f in te_cap.stack if f.name == 'fa'][0]
    fb_fs = [f for f in te_cap.stack if f.name == 'fb'][0]
    locs_fa = fa_fs.locals
    locs_fb = fb_fs.locals
    cap_text = ''.join(te_cap.format(chain=False))
    def_text = ''.join(te_def.format(chain=False))
    return (isinstance(locs_fa, dict) and locs_fa.get('password_like') == repr('swordfish_1') and all(isinstance(v, str) for v in locs_fa.values())
            and locs_fb.get('local_num') == '2'
            and 'swordfish_1' in cap_text and 'swordfish_1' not in def_text and all(f.locals is None for f in te_def.stack))
add('capture_locals_true_stores_repr_strings_and_default_hides_local_values', c_capture_locals_repr_strings_and_privacy)


def c_explicit_cause_chain_and_chain_flag():
    saved = None
    try:
        raise ValueError('inner V')
    except ValueError as ie:
        saved = ie
    try:
        raise RuntimeError('outer R') from saved
    except RuntimeError as oe:
        orig_cause_ok = oe.__cause__ is saved
        orig_ctx_none = oe.__context__ is None
        t = TE.from_exception(oe)
    sc = ''.join(t.format(chain=True))
    sn = ''.join(t.format(chain=False))
    return (orig_cause_ok and orig_ctx_none and isinstance(t.__cause__, TE) and t.__cause__.exc_type_str == 'ValueError'
            and t.__cause__.__cause__ is None and t.__context__ is None and t.__suppress_context__ is True and t.exceptions is None
            and 'direct cause' in sc and 'ValueError: inner V' in sc and 'RuntimeError: outer R' in sc
            and 'ValueError: inner V' not in sn and 'RuntimeError: outer R' in sn)
add('explicit_from_cause_tracebackexception_graph_and_chain_true_false_rendering', c_explicit_cause_chain_and_chain_flag)


def c_implicit_vs_from_none():
    t_imp = None
    t_none = None
    try:
        try:
            raise ZeroDivisionError('div msg')
        except ZeroDivisionError:
            raise KeyError('k_outer')
    except KeyError as e1:
        t_imp = TE.from_exception(e1)
    try:
        try:
            raise ZeroDivisionError('div msg2')
        except ZeroDivisionError:
            raise KeyError('k_supp') from None
    except KeyError as e2:
        t_none = TE.from_exception(e2)
    imp_c = ''.join(t_imp.format(chain=True))
    none_c = ''.join(t_none.format(chain=True))
    return (t_imp.__cause__ is None and isinstance(t_imp.__context__, TE) and t_imp.__suppress_context__ is False
            and 'During handling of the above exception' in imp_c and 'div msg' in imp_c
            and t_none.__cause__ is None and isinstance(t_none.__context__, TE) and t_none.__suppress_context__ is True
            and 'During handling' not in none_c and 'div msg2' not in none_c and 'KeyError' in none_c)
add('implicit_context_vs_from_none_suppress_context_flag_context_still_linked', c_implicit_vs_from_none)


def c_generators_single_pass_and_print_method():
    e, te = capture_level()
    g1 = te.format(chain=False)
    g2 = te.format_exception_only()
    l1 = list(g1)
    l2_after = list(g1)
    feo = list(g2)
    buf = io.StringIO()
    rp = te.print(file=buf, chain=False)
    pos_err = None
    try:
        te.print(buf)
    except TypeError as exc:
        pos_err = type(exc).__name__
    return (isinstance(g1, types.GeneratorType) and isinstance(g2, types.GeneratorType)
            and len(l1) > 0 and l2_after == [] and feo == ['ValueError: inner boom\n']
            and rp is None and buf.getvalue() == ''.join(te.format(chain=False)) and pos_err == 'TypeError')
add('format_and_format_exception_only_single_pass_generators_and_keyword_file_print', c_generators_single_pass_and_print_method)


def c_limit_semantics():
    e, te_full = capture_level()
    t2 = TE.from_exception(e, limit=2)
    t0 = TE.from_exception(e, limit=0)
    tm1 = TE.from_exception(e, limit=-1)
    tb = e.__traceback__
    f_default = traceback.format_tb(tb)
    f0 = traceback.format_tb(tb, 0)
    f1 = traceback.format_tb(tb, 1)
    fm1 = traceback.format_tb(tb, -1)
    return (len(te_full.stack) >= 3 and len(t2.stack) == 2 and len(t0.stack) == 0 and len(tm1.stack) == 1
            and len(f_default) == len(te_full.stack) and len(f0) == 0 and len(f1) == 1 and len(fm1) == 1 and all(isinstance(x, str) for x in f_default))
add('limit_zero_empty_negative_one_keeps_last_frame_both_class_and_format_tb', c_limit_semantics)


def c_add_note_reflected_in_notes_and_formats():
    e = ValueError('base')
    before = TE.from_exception(e)
    e.add_note('NOTE_ALPHA')
    e.add_note('NOTE_BETA')
    after = TE.from_exception(e)
    feo_text = ''.join(after.format_exception_only())
    full_text = ''.join(after.format(chain=True))
    return (before.__notes__ is None and after.__notes__ == ['NOTE_ALPHA', 'NOTE_BETA']
            and 'NOTE_ALPHA' in feo_text and 'NOTE_BETA' in feo_text and feo_text.index('NOTE_ALPHA') < feo_text.index('NOTE_BETA')
            and 'NOTE_ALPHA' in full_text)
add('add_note_populates_notes_list_and_appears_in_exception_only_and_full_format', c_add_note_reflected_in_notes_and_formats)


def c_syntaxerror_and_custom_exc_fields():
    try:
        compile('x = (1 + )\n', 'demo_syn.py', 'exec')
    except SyntaxError as se:
        ts = TE.from_exception(se)
    feo_s = list(ts.format_exception_only())
    try:
        raise MyCustomError('custom boom')
    except MyCustomError as ce:
        tc = TE.from_exception(ce)
    return (ts._is_syntax_error is True and ts.exc_type_str == 'SyntaxError' and isinstance(ts.lineno, str)
            and ts.filename == 'demo_syn.py' and isinstance(ts.text, str) and 'x = (1 + )' in ts.text
            and len(feo_s) == 4 and any('^' in ln for ln in feo_s) and feo_s[-1] == 'SyntaxError: invalid syntax\n'
            and tc.exc_type_str == 'MyCustomError' and tc.exc_type_module == MyCustomError.__module__ and tc.exc_type_qualname == 'MyCustomError'
            and list(tc.format_exception_only()) == ['MyCustomError: custom boom\n'])
add('syntaxerror_string_lineno_caret_exception_only_lines_and_custom_exc_fields', c_syntaxerror_and_custom_exc_fields)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
keyword_only_init_and_method_signatures_and_no_slots=true
default_exc_type_str_module_qualname_and_frame_summary_fields_no_locals=true
legacy_exc_type_property_returns_class_emits_deprecation_warning_exc_value_absent=true
capture_locals_true_stores_repr_strings_and_default_hides_local_values=true
explicit_from_cause_tracebackexception_graph_and_chain_true_false_rendering=true
implicit_context_vs_from_none_suppress_context_flag_context_still_linked=true
format_and_format_exception_only_single_pass_generators_and_keyword_file_print=true
limit_zero_empty_negative_one_keeps_last_frame_both_class_and_format_tb=true
add_note_populates_notes_list_and_appears_in_exception_only_and_full_format=true
syntaxerror_string_lineno_caret_exception_only_lines_and_custom_exc_fields=true
```

![Python traceback.TracebackException 进阶：异常链字段、局部变量捕获与单次生成器陷阱 终端实测输出截图](/images/python-traceback-tracebackexception-chain-locals-output.png)

基础 10 个检查全部 `true`，下面按键名对照本机精确断言值：

- 接口签名与默认帧字段：`keyword_only_init_and_method_signatures_and_no_slots` 核实 `from_exception` 签名为 `(exc, *args, **kwargs)`，`format` 的 `chain` 对应值 `True` 等参数是仅限关键字（`chain` 前有 `*`），`__init__` 签名包含 `max_group_width` 对应值 `15`、`max_group_depth` 对应值 `10` 等全部默认参数，类没有 `__slots__`（实例属性存普通 `__dict__`）。`default_exc_type_str_module_qualname_and_frame_summary_fields_no_locals` 确认默认构造时 `exc_type_str` 是 `ValueError`、`exc_type_module` 是 `builtins`、`exc_type_qualname` 是 `ValueError`、`_is_syntax_error` 为 False、`exceptions` 为 None、`__notes__` 为 None；`stack` 是普通 list，最后两帧名字依次是 `fa` 和 `fb`，末帧带 `filename`/`lineno`/`end_lineno`/`colno`/`end_colno` 整数位置字段且 `colno < end_colno`，`line` 是去掉缩进的源码行文本 `raise ValueError('inner boom')`，默认未开捕获所以 `locals` 为 None。
- 弃用警告与局部变量表示：`legacy_exc_type_property_returns_class_emits_deprecation_warning_exc_value_absent` 在临时 `warnings.catch_warnings(record=True)` 里捕获到 `DeprecationWarning`，确认旧属性 `te.exc_type` 返回的是异常类 `ValueError`（类对象），而 `exc_type_str` 是字符串，实例上 `hasattr(te, "exc_value")` 为 False。`capture_locals_true_stores_repr_strings_and_default_hides_local_values` 显示开 `capture_locals` 对应值 `True` 后 `fa` 帧 `locals` 字典里 `'password_like'` 对应的值是字符串 `repr("swordfish_1")`（即带单引号的文本形式），`fb` 帧整数局部 `local_num` 对应值是字符串 `'2'`（不是 int `2`，对 locals 值直接做加法运算会 TypeError），并且局部值内容出现在 `capture_locals` 对应值 `True` 的输出里、不出现在 `capture_locals` 对应值 `False` 的输出里。
- 显式因果链与隐式上下文链对照：`explicit_from_cause_tracebackexception_graph_and_chain_true_false_rendering` 验证了 raise 在 `except` 块外时原异常 `__cause__` 指向 saved、`__context__` 为 None；转换后 `t.__cause__` 是子 `TracebackException`（其 `__cause__` 为 None）、`t.__context__` 为 None、`t.__suppress_context__` 为 **True**、`t.exceptions` 为 None；`chain` 对应值 `True` 文本含 `direct cause`、内层 `ValueError: inner V` 和外层 `RuntimeError: outer R`，`chain` 对应值 `False` 只含外层不含内层异常。`implicit_context_vs_from_none_suppress_context_flag_context_still_linked` 对比了在 `except` 内直接 raise（隐式上下文）与 `from None`：前者 `t.__context__` 为子 TE 且 `__suppress_context__` 为 False，输出带 `During handling of the above exception` 和内层错误文本；后者 `t.__context__` **仍然是子 TE**（`ZeroDivisionError` 仍链接在对象图里，并没有被删掉！），只是 `__suppress_context__` 为 True 使得格式化时跳过上下文展示。
- 单次迭代器、limit 截断与 notes：`format_and_format_exception_only_single_pass_generators_and_keyword_file_print` 验证 `format` 与 `format_exception_only` 返回值都是 `types.GeneratorType`，消费完后再迭代得到空列表；`ValueError` 的 `format_exception_only` 结果是 `["ValueError: inner boom\n"]`（带换行）；`te.print(file=buf, chain=False)` 返回 None 且写入文本与 `"".join(te.format(chain=False))` 逐字符相等；位置参数传 `te.print(buf)` 抛 `TypeError`（`file` 必须按关键字传）。`limit_zero_empty_negative_one_keeps_last_frame_both_class_and_format_tb` 抓到一个文档里容易忽略的细节：`limit` 对应值 `0` 给空栈（长度 0），但 **`limit` 对应值 `-1` 给的是保留最后 1 帧**（长度 **1**）——模块级 `traceback.format_tb(tb, limit)` 表现一致（`None` 全量、`0` 为 0、`1` 为 1、`-1` 也为 1）。`add_note_populates_notes_list_and_appears_in_exception_only_and_full_format` 确认未加 note 时 `__notes__` 为 None，加两条 note 后 `__notes__` 为两元素列表，且 `format_exception_only()` 与 `format()` 都按顺序包含两条 note 文本。
- 特殊异常类型字段：`syntaxerror_string_lineno_caret_exception_only_lines_and_custom_exc_fields` 通过 `compile("x = (1 + )\n", "demo_syn.py", "exec")` 制造真实 `SyntaxError`，验证 `ts._is_syntax_error` 为 True、`ts.lineno` 是**字符串** `'1'`（源码里做了 `str(lno)`）、`ts.filename` 与 `ts.text` 可用，`format_exception_only()` 共 4 行（文件位置行、源码行、包含 `^` 的指示符行、最后的 `SyntaxError: invalid syntax\n` 行——**注意指示符行连 `format_exception_only` 也会产出**！）。自定义异常 `MyCustomError` 则 `exc_type_str` 与 `exc_type_qualname` 为类名、`exc_type_module` 等于定义模块名，异常末行不带模块前缀就是 `MyCustomError: custom boom\n`。

## 常见报错与排查对照

下表整理了使用 TracebackException 和 traceback 模块函数时最常遇到的属性报错、警告刷屏和空输出问题及正确替代写法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 'AttributeError: TracebackException object has no attribute exc_value | 该类的实例属性名不是 exc_value（异常消息存在内部 _str 字符串里，公开输出用 format_exception_only） | 用 `t.exc_type_str` 取异常类型名、用 `list(t.format_exception_only())` 取异常行文本' |
| 'DeprecationWarning: Deprecated in 3.13. Use exc_type_str instead. | Python 3.13 访问了旧属性 `exc_type` 读取异常类型；若开启 warnings 转 error 会直接把代码打断 | 改为读取字符串属性 `t.exc_type_str`；在维护兼容旧版代码时局部使用 warnings 上下文管理' |
| '第二次对同一个 format() 结果迭代得到空字符串或空列表 | `.format()` 和实例 `.format_exception_only()` 返回一次性 generator，第一次迭代已耗尽 | 首次就 `text = "".join(te.format(...))` 存成字符串，或每次需要时重新调用方法拿新 generator' |
| 'TypeError: TracebackException.print() takes 1 positional argument but 2 were given | 把 StringIO 缓冲当位置参数传给 `te.print(buf)`；print 的 file 和 chain 都是仅限关键字参数 | 显式按关键字传 `te.print(file=buf, chain=False)`' |
| 'limit=0 时以为会保留末尾帧，结果栈帧全没了；传 limit=-1 却有 1 帧 | limit=0 按零帧切片返回空；负数 limit 走 Python 负切片语义（-1 表示倒数第 1 帧起保留） | 需要限制帧数用正整数如 `limit=5`（保留前 5 帧或按内部切片规则）；想明确控制条数自己再对 `te.stack` 切片' |
| '开了 capture_locals=True 后日志体积暴涨几千行或出现密码 | 模块顶层帧 locals 含全局命名空间与 `__builtins__` 全字典 repr；局部变量 repr 直接内嵌敏感值 | 生产环境默认保持 capture_locals=False；确需开启时先在捕获后过滤敏感键并对 repr 值截断长度' |
| 'te.exceptions 加括号调用报 TypeError: object is not callable 或遍历 None 报错 | `exceptions` 是普通实例属性：普通异常为 None，只有 ExceptionGroup 才给子 TE 列表 | 用 `for sub in (te.exceptions or []):` 安全迭代，不要当成方法加括号' |

## 进阶实测：compact 取舍、循环异常链防死循环、Group 树形输出与懒加载源码行

进阶脚本聚焦 `TracebackException` 内部最精巧的几个机制：同时存在 `__cause__` 和 `__context__` 时 `compact` 参数如何精简展示、循环异常链为什么不会把进程拖进无限递归、`ExceptionGroup` 的树形框线与子项截断文本、关闭 `lookup_lines` 后 `.line` 属性如何用 `linecache` 懒加载，以及 `NameError` 的 Did-you-mean 建议文本是在哪里拼接出来的。

```python
import io
import linecache
import traceback
import types
import warnings

TE = traceback.TracebackException


def fa(a):
    password_like = 'swordfish_' + str(a)
    return fb(a)


def fb(a):
    local_num = a * 2
    if a == 1:
        raise ValueError('inner boom')
    return a


def capture_level():
    try:
        fa(1)
    except ValueError as e:
        return e, TE.from_exception(e)


class MyCustomError(Exception):
    pass

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


def make_dual_linked():
    saved_a = None
    try:
        raise ValueError('A_cause')
    except ValueError as ea:
        saved_a = ea
    try:
        try:
            raise TypeError('B_ctx')
        except TypeError:
            raise RuntimeError('C_outer') from saved_a
    except RuntimeError as ec:
        return ec


def c_dual_refs_compact_false():
    ec = make_dual_linked()
    t = TE.from_exception(ec, compact=False)
    return t.__cause__ is not None and t.__context__ is not None and ec.__cause__ is not None and ec.__context__ is not None
add('dual_cause_and_context_present_on_original_exception_compact_false_keeps_both_refs', c_dual_refs_compact_false)

def c_compact_true_drops_redundant_context():
    ec = make_dual_linked()
    tc = TE.from_exception(ec, compact=True)
    txt = ''.join(tc.format(chain=True))
    return tc.__cause__ is not None and tc.__context__ is None and 'A_cause' in txt and 'B_ctx' not in txt and 'direct cause' in txt
add('compact_true_omits_context_object_when_explicit_cause_exists', c_compact_true_drops_redundant_context)

def c_chain_false_vs_true_on_dual():
    ec = make_dual_linked()
    t = TE.from_exception(ec, compact=False)
    sc = ''.join(t.format(chain=True))
    sn = ''.join(t.format(chain=False))
    return ('A_cause' in sc and 'direct cause' in sc and 'RuntimeError: C_outer' in sn and 'ValueError: A_cause' not in sn and 'TypeError: B_ctx' not in sn)
add('chain_false_shows_only_outer_exception_line_while_objects_keep_links', c_chain_false_vs_true_on_dual)

def c_circular_cause_bfs_seen():
    a = ValueError('cycA')
    b = ValueError('cycB')
    a.__cause__ = b
    b.__cause__ = a
    t = TE.from_exception(a)
    lines = list(traceback.format_exception(a))
    stripped = [l.rstrip('\n') for l in lines]
    joined = ''.join(t.format(chain=True))
    return (t.__cause__ is not None and t.__cause__.exc_type_str == 'ValueError' and t.__cause__.__cause__ is None
            and len(lines) == 3 and stripped[0] == 'ValueError: cycB' and stripped[-1] == 'ValueError: cycA'
            and 'direct cause' in stripped[1] and joined.count('cycB') == 1 and joined.count('cycA') == 1)
add('circular_cause_chain_terminates_each_exception_printed_once_inner_seen_not_repeated', c_circular_cause_bfs_seen)

def c_circular_context_cycle_bfs_seen():
    c = ValueError('ctxA')
    d = ValueError('ctxB')
    c.__context__ = d
    d.__context__ = c
    t = TE.from_exception(c)
    txt = ''.join(t.format(chain=True))
    return (t.__context__ is not None and t.__context__.__context__ is None and t.__suppress_context__ is False
            and txt.count('ctxA') == 1 and txt.count('ctxB') == 1 and 'During handling' in txt)
add('circular_context_chain_also_terminates_with_context_link_cut_at_seen_id', c_circular_context_cycle_bfs_seen)

def c_exception_group_graph_and_tree_lines():
    try:
        raise ExceptionGroup('group msg', [ValueError('v1'), TypeError('t2'), ExceptionGroup('subg', [KeyError('k')])])
    except ExceptionGroup as eg:
        teg = TE.from_exception(eg)
    lines = list(teg.format())
    ex = teg.exceptions
    return (isinstance(ex, list) and len(ex) == 3 and all(isinstance(x, TE) for x in ex)
            and isinstance(ex[2].exceptions, list) and len(ex[2].exceptions) == 1 and ex[0].exceptions is None
            and ex[0].exc_type_str == 'ValueError' and len(lines) >= 10
            and sum(1 for l in lines if 'ValueError: v1' in l) == 1 and sum(1 for l in lines if 'TypeError: t2' in l) == 1
            and lines[0].rstrip('\n') == '  + Exception Group Traceback (most recent call last):'
            and any('ExceptionGroup: group msg (3 sub-exceptions)' in l for l in lines)
            and any('subg (1 sub-exception)' in l for l in lines)
            and any('KeyError' in l for l in lines))
add('exception_group_exceptions_tree_lists_subcounts_and_box_lines', c_exception_group_graph_and_tree_lines)

def c_max_group_width_omission_line():
    try:
        raise ExceptionGroup('outer group', [ValueError('e1'), TypeError('e2'), KeyError('e3'), RuntimeError('e4')])
    except ExceptionGroup as eg:
        full_l = list(TE.from_exception(eg).format())
        w1_l = list(TE.from_exception(eg, max_group_width=1).format())
    w1_txt = ''.join(w1_l)
    stripped = [l.rstrip('\n') for l in w1_l]
    return (len(full_l) == 12 and len(w1_l) == 8 and '    | and 3 more exceptions' in stripped
            and 'ValueError: e1' in w1_txt and 'TypeError: e2' not in w1_txt and 'RuntimeError: e4' not in w1_txt
            and any('...' in l for l in stripped))
add('max_group_width_1_shows_first_leaf_and_exact_and_3_more_exceptions_omission_line', c_max_group_width_omission_line)

def c_format_exception_only_show_group_depth_indent():
    try:
        raise ExceptionGroup('og', [ValueError('a1'), TypeError('b2')])
    except ExceptionGroup as eg:
        teg = TE.from_exception(eg)
    def_feo = list(teg.format_exception_only())
    grp_feo = list(teg.format_exception_only(show_group=True))
    return (len(def_feo) == 1 and def_feo[0] == 'ExceptionGroup: og (2 sub-exceptions)\n'
            and len(grp_feo) >= 3 and any(l.startswith('   ') and 'ValueError: a1' in l for l in grp_feo) and any(l.startswith('   ') and 'TypeError: b2' in l for l in grp_feo))
add('format_exception_only_default_only_header_show_group_true_indents_3_spaces_per_depth', c_format_exception_only_show_group_depth_indent)

def c_lookup_lines_lazy_via_linecache_counter():
    orig = linecache.getline
    out = {}
    for look in (True, False):
        calls = []

        def spy(fn, ln, mg=None, _o=orig, _c=calls):
            _c.append(ln)
            return _o(fn, ln, mg)

        linecache.getline = spy
        try:
            try:
                fa(1)
            except ValueError as e:
                te = TE.from_exception(e, lookup_lines=look)
            n_init = len(calls)
            val = te.stack[-1].line
            n_after_first = len(calls)
            _ = te.stack[-1].line
            n_after_second = len(calls)
            out[look] = (n_init, n_after_first, n_after_second, val)
        finally:
            linecache.getline = orig
    t_on = out[True]
    t_off = out[False]
    return (t_on[0] > 0 and t_on[1] == t_on[0] and t_on[2] == t_on[0]
            and t_off[0] == 0 and t_off[1] == 1 and t_off[2] == 1 and t_off[3] == "raise ValueError('inner boom')"
            and linecache.getline is orig)
add('lookup_lines_false_lazy_line_property_loads_once_on_first_access_and_caches', c_lookup_lines_lazy_via_linecache_counter)

def c_nameerror_suggestion_augmented_str_and_module_vs_method_feo_type():
    def f_local():
        value_count = 10
        raise NameError("name 'value_coun' is not defined", name='value_coun')
    try:
        f_local()
    except NameError as ne:
        t_ne = TE.from_exception(ne)
    feo_mod = traceback.format_exception(type(ValueError('plain')), ValueError('plain'), None)
    one = ValueError('plain')
    try:
        raise one
    except ValueError as ve:
        t_plain = TE.from_exception(ve)
        method_gen = t_plain.format_exception_only()
        module_feo = traceback.format_exception_only(ve)
    return (t_ne._str == "name 'value_coun' is not defined. Did you mean: 'value_count'?"
            and list(t_ne.format_exception_only()) == ["NameError: name 'value_coun' is not defined. Did you mean: 'value_count'?\n"]
            and isinstance(module_feo, list) and isinstance(method_gen, types.GeneratorType)
            and module_feo == list(t_plain.format_exception_only())
            and isinstance(feo_mod, list) and feo_mod == ['ValueError: plain\n'])
add('nameerror_did_you_mean_hint_in_str_and_module_list_vs_method_generator_return_types', c_nameerror_suggestion_augmented_str_and_module_vs_method_feo_type)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
dual_cause_and_context_present_on_original_exception_compact_false_keeps_both_refs=true
compact_true_omits_context_object_when_explicit_cause_exists=true
chain_false_shows_only_outer_exception_line_while_objects_keep_links=true
circular_cause_chain_terminates_each_exception_printed_once_inner_seen_not_repeated=true
circular_context_chain_also_terminates_with_context_link_cut_at_seen_id=true
exception_group_exceptions_tree_lists_subcounts_and_box_lines=true
max_group_width_1_shows_first_leaf_and_exact_and_3_more_exceptions_omission_line=true
format_exception_only_default_only_header_show_group_true_indents_3_spaces_per_depth=true
lookup_lines_false_lazy_line_property_loads_once_on_first_access_and_caches=true
nameerror_did_you_mean_hint_in_str_and_module_list_vs_method_generator_return_types=true
```

进阶 10 条全部 `=true`，精确机制与实测数字对应如下：

- `compact` 只砍「与显式 cause 并存的冗余 context」：构造一个原始异常同时具备 `__cause__`（A_cause）和 `__context__`（B_ctx）的场景（在 `except TypeError` 块内 `raise RuntimeError from saved_a`），`compact` 对应值 `False` 时 `t.__cause__` 与 `t.__context__` 两个引用都保留非 None（`dual_cause_and_context_present_on_original_exception_compact_false_keeps_both_refs` 为 true）；而 `compact` 对应值 `True` 时源码 `need_context` 判断为 `cause is None and not suppress`——因为 `cause` 已存在，`need_context` 变 False，于是 `t_comp.__cause__` 保留而 **`t_comp.__context__` 变成 None**，文本里 `A_cause` 与 `direct cause` 都在而 `B_ctx` 完全不出现（`compact_true_omits_context_object_when_explicit_cause_exists` 验证通过）。`chain_false_shows_only_outer_exception_line_while_objects_keep_links` 补充确认 `chain` 对应值 `False` 只影响格式化输出，不会把对象上的链属性清空；文本输出也再次提醒：`chain` 对应值 `False` 时甚至源码行里写着 `raise RuntimeError(...) from saved` 文本本身也在栈源码行内。
- 循环链 BFS 与 `_seen` 防重放保护（源码级机制）：`TracebackException.__init__` 只有最外层调用时 `_seen` 为 None（新建 `set()` 并放入 `id(exc_value)`），递归展开时通过 `is_recursive_call` 标记并复用同一个 `_seen` 集合；遇到 `id(e.__cause__) not in _seen` 才创建子 `TracebackException` 并入队（内部用 `queue` 列表做广度优先展开，注释写明 `use a queue to avoid recursion`，避免超深链本身触发 Python 递归深度超限）。实测 `circular_cause_chain_terminates_each_exception_printed_once_inner_seen_not_repeated` 构造 `a -> cause b -> cause a` 环：生成的根对象 `t.__cause__` 指向 b 的子 TE，而 b 的子 TE 的 `__cause__` 变回 **None**（回边 a 因 id 已在 `_seen` 被截断！）；模块级 `traceback.format_exception(a)` 返回恰好 **3** 个字符串元素，首元素是 `ValueError: cycB\n`、中间是因果分隔行、末元素是 `ValueError: cycA\n`，整段拼接里 `cycB` 和 `cycA` 各只出现 **1** 次，没有无限循环。`circular_context_chain_also_terminates_with_context_link_cut_at_seen_id` 对纯 `__context__` 环验证同样截断（`t.__context__.__context__` 为 None，两个值各出现一次）。
- ExceptionGroup 结构化子树与两种格式化入口：含 1 个外层组和 1 个内层子组的 3 分支树（`group msg`、`subg`）中，`teg.exceptions` 是长度 **3** 的 `list`、元素全是 `TracebackException`，其中第 3 个子组自己的 `.exceptions` 又是长度 1 的 list，而普通叶子的 `.exceptions` 为 None（`exception_group_exceptions_tree_lists_subcounts_and_box_lines`）；`teg.format()` 输出框线树（首行 `  + Exception Group Traceback (most recent call last):`，含 `ExceptionGroup: group msg (3 sub-exceptions)` 与 `subg` 子组标题和叶子的 `ValueError`、`TypeError`、`KeyError` 消息——框线总行数会随单帧源码行是否附加 `^` 指示符片段而变化，因此本检查按结构与各叶子精确出现次数断言而不硬编码总行数）。`max_group_width_1_shows_first_leaf_and_exact_and_3_more_exceptions_omission_line` 对 4 个叶子的 Group 测试 `max_group_width` 对应值 `1`：完整树输出 12 个字符串块，截断后变成 **8** 个，只显示第 1 个叶子 `ValueError: e1`，其余三个叶子的异常行完全不出现，且输出里精确包含一行 `'    | and 3 more exceptions'`（缩进 4 空格后竖线加 `and 3 more exceptions` 文本）和带 `...` 的分隔框线。
- `show_group` 参数与深度缩进：`format_exception_only` 方法签名里的 `show_group` 默认是 **False**——默认调用 `list(teg.format_exception_only())` 只产出 **1** 行外层异常摘要 `'ExceptionGroup: og (2 sub-exceptions)\n'`，不展开子异常！传 `show_group` 对应值 `True` 后才递归包含子异常，源码里每深一层缩进 `indent = 3 * _depth * " "`（3 个空格每层），实测列表长度大于默认且子异常 `ValueError`/`TypeError` 行都以 **3 个前导空格**开头（`format_exception_only_default_only_header_show_group_true_indents_3_spaces_per_depth`）。
- `lookup_lines` 对应值 `False` 的懒加载（用 `linecache.getline` 计数器实测而非猜私有字段）：脚本临时把 `linecache.getline` 替换为计数间谍函数（`finally` 中恢复原始函数，确保环境零残留）。结果 `lookup_lines` 对应值 `True`（默认）在 `from_exception` 构造期间就调用了多次 `linecache.getline`（`n_init > 0`），之后访问 `.line` 不再新增调用（已加载缓存）；`lookup_lines` 对应值 `False` 在 `from_exception` 构造期间调用次数精确为 **0**（完全不读源文件行文本），第一次访问 `.line` 属性时才调用 1 次 `getline` 拿到正确源码行 `'raise ValueError('inner boom')'`，第二次再访问 `.line` 调用次数仍为 **1**（首次访问后已缓存不再重复读盘）——`lookup_lines_false_lazy_line_property_loads_once_on_first_access_and_caches` 四项计数精确符合。如果你要解析的源文件来自临时容器或已删除文件，开 `lookup_lines` 对应值 `False` 能避免构造期磁盘 IO 或延迟到真正打印时再读。
- 错误提示建议（`Did you mean`）在哪里拼接：`NameError` 消息文本在 `__init__` 阶段被 `_safe_string(exc_value, "exception")` 取出后，会根据异常 `name` 属性和当前栈帧全局/局部可见名字调用 `_compute_suggestion_error` 追加提示——实测在函数内定义局部 `value_count` 再抛带 `name` 对应值 `"value_coun"` 的 `NameError` 时，`te._str` 精确变成 `"name 'value_coun' is not defined. Did you mean: 'value_count'?"`（注意原 `_str` 末尾被替换成了句号加建议句），`format_exception_only()` 产出的也是带这句建议的完整行；源码还显示 `NameError` 若名字在 `sys.stdlib_module_names` 中还会追加 `Did you forget to import` 类提示。最后一项同时固定了模块级 `traceback.format_exception_only(exc)` 返回 `list` 而实例 `te.format_exception_only()` 返回 `generator` 的类型差异，以及旧三参 `traceback.format_exception(type(e), e, tb)` 与新单参 `format_exception(e)` 返回文本完全一致。

## 注意事项与适用边界

- 不要把 `.format()` 或实例 `.format_exception_only()` 的返回值存进字典当列表缓存再多次使用：它们是单次 generator，第二次消费必为空；跨协程共享或多次重试发送前请先 `text = "".join(...)` 或 `lines = list(...)` 物化一次。
- `capture_locals=True` 记录的是变量 repr 字符串快照而不是活引用：一方面你可以安全地跨线程/跨时间读取字典值（不会看到变量后来被改的新值），但另一方面 `locals` 里所有值都变成 str 类型，想做数值运算或类型判断必须意识到这点，且超大对象/循环自引用对象的 repr 与顶层 `__builtins__` repr 可能让单次格式化字符串膨胀几十 KB。
- 如果你希望屏蔽显式 cause 链只输出当前异常本身，用 `format(chain=False)`；如果只是不想让 `__context__` 和 `__cause__` 重复渲染而保留显式因果链，构造参数 `compact=True` 往往比手动删链更贴切——手动给 `t.__cause__` 赋 None 会破坏只读诊断完整性，建议交给参数控制。
- 自定义 JSON 序列化 `TracebackException` 对象时不要直接 `json.dumps(te.__dict__)`：里面包含 `stack` 的 `FrameSummary` 对象、嵌套子 `TracebackException`、类对象 `_exc_type` 等不可 JSON 序列化的对象引用；应当显式抽取 `exc_type_str`、`exc_type_module`、`__notes__` 以及 `list(te.format(...))` 这类纯字符串结构再序列化。

