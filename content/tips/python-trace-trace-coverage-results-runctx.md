---
title: trace.Trace 与 CoverageResults：行计数陷阱与合并坑
slug: python-trace-trace-coverage-results-runctx
summary: 实测 trace.Trace 行计数、过滤、write_results 报告与 infile 重复合并膨胀。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-12'
publishedAt: '2026-08-12'
tags:
- python
- trace
- coverage
- stdlib
- testing
---

本篇系统实测 Python 标准库 trace 模块的高层跟踪入口 trace.Trace、结果对象 CoverageResults 以及 .cover 报告生成与 pickle 持久化合并机制。

做测试覆盖率摸底、插件代码执行统计或离线行跟踪时，很多人第一反应是直接调用无参构造的 Trace() 然后取 results()，结果一运行终端就被逐行源码打印刷屏，或者发现统计结果莫名其妙是空字典。标准库 trace 模块与第三方 coverage.py 看似目标相似，底层规则却有很多自己独有的细节：它的豁免标记写法与常见覆盖率工具不同、行过滤依赖被跟踪函数全局命名空间里的文件路径键而非编译时的文件名、循环头行的命中次数比循环体多一次、函数统计模式记录的是集合而不是调用次数。任何一条凭经验想当然，都会让覆盖率报表偏离真实执行情况。

本篇所有数字都来自 Python 3.13.10 真机运行：包括构造签名默认值、被跟踪函数返回值与行命中列表、四类跟踪模式的互斥优先级、忽略模块与忽略目录的精确匹配规则、报告文件中三种七字符行首前缀、覆盖率百分比的向下取整算法，以及持久化文件在 write_results 阶段才落盘的时机。其中最有价值的实测发现是 infile 合并机制与共享字典引用的叠加副作用：对同一个 Trace 实例反复调用 results() 并不会像只读属性那样返回稳定快照，而是每次把历史文件里的计数再次累加进同一个字典，使结果按固定步长滚雪球膨胀。

严格划界说明：本篇只讲 trace 模块的高层封装 API 与其内部过滤、合并实现规则，不重讲 sys.settrace 底层帧钩子的四类事件回调协议（该主题另有专文），也不涉及 bdb 调试器或 tracemalloc 内存追踪。阅读时只需记住一个安全前提：跟踪代码执行期间解释器全局 trace 钩子会被切换，跑完 finally 里直接置为 None 而不是恢复旧钩子，因此所有测试务必在隔离脚本里做，并确保结束时钩子已清空。

## 操作与核心参数

核心代码用临时目录里的真实模块文件演示四个最关键的对照面：先正常统计 calc 函数执行四次的行命中（看循环头 5 次与循环体 4 次的差别及未命中行不在 counts 键里）；再在 exec 的全局字典里故意不放 `__file__` 键，观察完全静默的零计数；随后用 write_results 写出报告，检查命中行与带标准库豁免标记行的行首前缀；最后确认解释器全局 trace 钩子已恢复为 None。

代码中所有 write_results 调用都用 contextlib.redirect_stdout 与 redirect_stderr 包住，防止摘要或提示文本混入标准输出；临时文件都放在 TemporaryDirectory 里自动删除。顶层不引用脚本自身的文件路径变量（兼容 python -c 运行），被测模块的 `__file__` 是显式赋给字典键的字符串路径，正好对应被测模块帧的过滤条件。

```python
import contextlib, io, linecache, os, sys, tempfile, trace
src = 'def calc(n):\n    s = 0\n    for i in range(n):\n        s += i\n    if n > 100:\n        s = -999  #pragma NO COVER\n    return s\n'
src_lines = src.splitlines()
with tempfile.TemporaryDirectory() as td:
    path = os.path.normpath(os.path.join(td, 'demo_trace_mod.py'))
    with open(path, 'w', encoding='utf-8', newline='\n') as fh:
        fh.write(src)
    linecache.checkcache(path)
    code_obj = compile(src, path, 'exec')
    g = {'__name__': 'demo_trace_mod', '__file__': path}
    exec(code_obj, g)
    tr = trace.Trace(count=1, trace=0, timing=False)
    val = tr.runfunc(g['calc'], 4)
    hits = sorted((ln, c) for (fn, ln), c in tr.results().counts.items() if fn == path)
    assert val == 6 and hits == [(2, 1), (3, 5), (4, 4), (5, 1), (7, 1)]
    print('runfunc_value_and_loop_header_hits_ok')

    g_nofile = {'__name__': 'demo_trace_mod'}
    exec(compile('def nf():\n    return 1\n', path, 'exec'), g_nofile)
    tr_nf = trace.Trace(count=1, trace=0, timing=False)
    tr_nf.runfunc(g_nofile['nf'])
    assert len(tr_nf.results().counts) == 0
    print('missing_file_global_silent_skip_ok')

    tr_cov = trace.Trace(count=1, trace=0, timing=False)
    tr_cov.runfunc(g['calc'], 1)
    cr = tr_cov.results()
    cov_dir = os.path.join(td, 'cover_out')
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        cr.write_results(show_missing=True, summary=False, coverdir=cov_dir)
    names = [n for n in os.listdir(cov_dir) if n.endswith('.cover')]
    assert len(names) == 1
    with open(os.path.join(cov_dir, names[0]), encoding='utf-8') as fh:
        rows = fh.read().splitlines()
    assert [r[7:] for r in rows] == src_lines
    assert rows[3][:7] == '    1: ' and rows[5][:7] == '       '
    print('pragma_nocover_exempts_unhit_line_ok')
assert sys.gettrace() is None
print('trace_hook_cleaned_ok')
```

| 实测行为与使用边界 | 含义与默认值规则 | 实测行为与使用边界 |
|---|---|---|
| `count` 与 `trace` 构造参数 | count 默认 1 统计行数；trace 默认 1 逐行打印执行源码 | 后台静默统计务必显式传 trace=0 与 timing=False；timing=True 会加非确定的秒数前缀 |
| `countfuncs` 与 `countcallers` | 记录被调函数清单或调用关系对，默认均为 0 | 优先级依次高于 trace 与 count；字典值恒为 1 表示出现过，不是调用次数 |
| `ignoremods` 与 `ignoredirs` | 行计数模式下的模块名与目录忽略列表，默认空元组 | 只作用于行跟踪/行计数模式；countfuncs 与 countcallers 模式实测不按它过滤 |
| `infile` 与 `outfile` 路径 | infile 在 results() 时读入合并；outfile 在 write_results 时写 pickle | infile 非空时对同一实例重复调 results() 会把历史计数反复加进共享字典 |
| `Trace.runfunc` 方法 | 在跟踪环境下调用指定函数并透传位置与关键字参数 | 返回被调函数自身的返回值而非计数元组；结束 finally 把 sys trace 钩子置为 None |
| `Trace.runctx` 方法 | 在跟踪环境下执行代码字符串或编译后的代码对象 | 方法本身返回 None，变量写入传入的 globals/locals；同时操作 threading trace 钩子 |
| `CoverageResults.update` | 把另一个结果对象的计数就地合并进当前对象 | 行命中次数按键相加，函数与调用关系只取并集值 1；返回 None 且原地改共享字典 |
| `write_results` 关键字参数 | show_missing、summary、coverdir，另有仅限关键字参数 ignore_missing_files | ignore_missing_files 前有星号不能按位置传；默认缺失源文件抛 FileNotFoundError |

## 离线合并多轮插件测试覆盖率报告

设想你在为一个支持第三方插件的 Python 工具链做测试覆盖摸底：CI 把测试拆成多组分别跑，每组执行动态加载的插件模块，最后汇总逐文件标出未覆盖行的 .cover 报告与总体覆盖率。这个场景最容易踩三个坑：第一，插件加载器用 exec 执行编译后的代码对象，却没在 globals 里放入真实文件路径键，结果插件代码跑了几百次 counts 字典却一行都没有，且没有任何报错提醒；第二，复用同一个 Trace 实例又传入上一轮保存的 infile，每调一次 results() 历史计数就被重复合并一次，原本命中 4 次的循环体先变 8 再变 12；第三，把 write_results 当成静默函数直接调，summary=False 却因 calledfuncs 非空照样往标准输出打函数清单，把上层约定的 JSON 输出冲坏。

稳妥的流水线按三步组织。第一阶段让每个测试批次持有全新 Trace 实例，构造写死 count=1、trace=0、timing=False 且不挂 infile；动态 exec 时 globals 同时提供模块名与规范化后的真实源文件绝对路径键，并调用 linecache.checkcache 刷新缓存。若用 runctx 跑源码字符串，`counts` 会出现文件名为 `<string>` 的键——它们能通过过滤被统计，但因尖括号伪文件名会在生成报告时被跳过，正式报告优先用真实文件的 compile 或 runfunc。

第二阶段在每个实例跑完后只调一次 results()，跨批次汇总用主结果对象的 update 显式合并，或先 dict 拷贝快照再合并，避开 infile 隐式累加。第三阶段显式传专用临时 coverdir（留 None 会写到源文件所在目录），外层包标准输出重定向，设置 show_missing=True 与 summary=True；若个别键对应的源文件已删除，传仅限关键字参数 ignore_missing_files=True 跳过它们，保住其余真实模块的报告。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import inspect
import io
import linecache
import os
import sys
import tempfile
import threading
import trace

def load_mod(path, src, modname):
    p = os.path.normpath(path)
    with open(p, 'w', encoding='utf-8', newline='\n') as fh:
        fh.write(src)
    linecache.checkcache(p)
    g = {'__name__': modname, '__file__': p}
    exec(compile(src, p, 'exec'), g)
    return g, p

simple_src = (
    'def calc(n):\n'
    '    s = 0\n'
    '    for i in range(n):\n'
    '        s += i\n'
    '    if n > 100:\n'
    '        s = -999\n'
    '    return s\n'
)

results = []

sig_t = [(p.name, p.default) for p in inspect.signature(trace.Trace).parameters.values()]
exp_sig_t = [('count', 1), ('trace', 1), ('countfuncs', 0), ('countcallers', 0), ('ignoremods', ()), ('ignoredirs', ()), ('infile', None), ('outfile', None), ('timing', False)]
sig_cr = list(inspect.signature(trace.CoverageResults).parameters.keys())
ok1 = (
    sig_t == exp_sig_t
    and sig_cr == ['counts', 'calledfuncs', 'infile', 'callers', 'outfile']
    and trace.PRAGMA_NOCOVER == '#pragma NO COVER'
    and trace.Trace.__module__ == 'trace' and trace.CoverageResults.__module__ == 'trace'
)
results.append(('trace_signature_and_pragma_ok', ok1))

with tempfile.TemporaryDirectory() as td:
    src_dir = os.path.join(td, 'src')
    os.makedirs(src_dir)
    p_cov = os.path.join(src_dir, 'mod_cov.py')
    g_cov, p_cov = load_mod(p_cov, simple_src, 'mod_cov')
    calc = g_cov['calc']

    tr1 = trace.Trace(count=1, trace=0, timing=False)
    ret1 = tr1.runfunc(calc, 4)
    cr1 = tr1.results()
    cov_sorted = sorted((ln, c) for (fn, ln), c in cr1.counts.items() if fn == p_cov)
    tr1.runfunc(calc, 4)
    l4_after_two = [c for (fn, ln), c in tr1.counts.items() if fn == p_cov and ln == 4]
    ok2 = (
        ret1 == 6 and type(cr1).__name__ == 'CoverageResults'
        and cov_sorted == [(2, 1), (3, 5), (4, 4), (5, 1), (7, 1)]
        and (p_cov, 6) not in cr1.counts and (p_cov, 1) not in cr1.counts
        and l4_after_two == [8]
    )
    results.append(('runfunc_value_and_line_hits_ok', ok2))

    t_pub = trace.Trace(count=1, trace=0)
    ok3 = (
        cr1.counts is tr1.counts
        and cr1.counter is not cr1.counts
        and cr1.counts[(p_cov, 4)] == 8 and cr1.counter[(p_cov, 4)] == 4
        and cr1.calledfuncs is not tr1._calledfuncs
        and hasattr(t_pub, 'ignoredirs') is False
        and hasattr(t_pub, 'calledfuncs') is False
        and type(t_pub.counts).__name__ == 'dict'
    )
    results.append(('counts_shared_counter_copy_ok', ok3))

    def dummy_prev_trace(frame, event, arg):
        return None

    sys.settrace(dummy_prev_trace)
    try:
        tr_h = trace.Trace(count=1, trace=0, timing=False)
        tr_h.runfunc(calc, 1)
        after_hook = sys.gettrace()
    finally:
        sys.settrace(None)
    ok4 = after_hook is None and sys.gettrace() is None
    results.append(('runfunc_clears_prior_sys_hook_ok', ok4))

    g_nof = {'__name__': 'mod_cov'}
    exec(compile('def nf_fn():\n    z = 123\n    return z\n', p_cov, 'exec'), g_nof)
    tr_nof = trace.Trace(count=1, trace=0, timing=False)
    tr_nof.runfunc(g_nof['nf_fn'])
    tr_yes = trace.Trace(count=1, trace=0, timing=False)
    tr_yes.runfunc(calc, 1)
    ok5 = len(tr_nof.results().counts) == 0 and len(tr_yes.results().counts) > 0
    results.append(('missing_dunder_file_silent_zero_ok', ok5))

    tr_ctx = trace.Trace(count=1, trace=0, timing=False)
    g_ctx = {'__name__': 'mod_cov', '__file__': p_cov}
    ctx_ret = tr_ctx.runctx(compile(simple_src, p_cov, 'exec'), g_ctx, {})
    ctx_lines = sorted((ln, c) for (fn, ln), c in tr_ctx.results().counts.items() if fn == p_cov)

    tr_s = trace.Trace(count=1, trace=0, timing=False)
    g_s = {'__file__': p_cov, '__name__': 'mod_cov'}
    tr_s.runctx('sv = 1\nsv = sv + 2\n', g_s, g_s)
    cr_s = tr_s.results()
    ok6 = (
        ctx_ret is None and ctx_lines == [(1, 1)]
        and ('<string>', 1) in cr_s.counts and ('<string>', 2) in cr_s.counts
        and cr_s.counts[('<string>', 1)] == 1 and cr_s.counts[('<string>', 2)] == 1
        and g_s['sv'] == 3
        and cr_s.is_ignored_filename('<string>') is True
        and cr_s.is_ignored_filename(p_cov) is False
    )
    results.append(('runctx_return_and_string_filename_ok', ok6))

    tr_t = trace.Trace(count=1, trace=1, timing=False)
    buf_t = io.StringIO()
    with contextlib.redirect_stdout(buf_t):
        tr_t.runfunc(calc, 2)
    t_lines = buf_t.getvalue().splitlines()
    hdrs = [ln for ln in t_lines if ln.startswith(' --- modulename:')]
    fentries = [ln for ln in t_lines if ln.startswith('mod_cov.py(')]
    ok7 = (
        hdrs == [' --- modulename: mod_cov, funcname: calc']
        and fentries[:2] == ['mod_cov.py(2):      s = 0', 'mod_cov.py(3):      for i in range(n):']
        and len(fentries) > 0 and all(':' in ln for ln in fentries)
    )
    results.append(('trace1_stdout_line_format_ok', ok7))

    p_other = os.path.join(src_dir, 'mod_cov_other.py')
    src_other = 'def other_fn():\n    return 77\n'
    g_other, p_other = load_mod(p_other, src_other, 'mod_cov_other')
    tr_im = trace.Trace(count=1, trace=0, ignoremods=['mod_cov'])
    tr_im.runfunc(calc, 2)
    tr_im.runfunc(g_other['other_fn'])
    im_files = sorted(set(os.path.basename(k[0]) for k in tr_im.results().counts))

    p_eggs = os.path.join(src_dir, 'Spam.Eggs.py')
    g_eggs, _ = load_mod(p_eggs, src_other, 'Spam.Eggs')
    tr_spam = trace.Trace(count=1, trace=0, ignoremods=['Spam'])
    tr_spam.runfunc(g_eggs['other_fn'])
    ok8 = im_files == ['mod_cov_other.py'] and len(tr_spam.results().counts) == 0
    results.append(('ignoremods_exact_and_dot_child_ok', ok8))

    skip_dir = os.path.normpath(os.path.join(td, 'skip_dir'))
    keep_dir = os.path.normpath(os.path.join(td, 'keep_dir'))
    os.makedirs(skip_dir)
    os.makedirs(keep_dir)
    gs, p_skip = load_mod(os.path.join(skip_dir, 'sk.py'), src_other, 'sk')
    gk, p_keep = load_mod(os.path.join(keep_dir, 'kp.py'), src_other, 'kp')
    tr_id = trace.Trace(count=1, trace=0, ignoredirs=[skip_dir])
    tr_id.runfunc(gs['other_fn'])
    tr_id.runfunc(gk['other_fn'])
    id_files = sorted(set(k[0] for k in tr_id.results().counts))
    ok9 = id_files == [p_keep]
    results.append(('ignoredirs_prefix_keeps_other_dir_ok', ok9))

    tr_a = trace.Trace(count=1, trace=0, timing=False)
    tr_b = trace.Trace(count=1, trace=0, timing=False)
    tr_a.runfunc(calc, 2)
    tr_b.runfunc(calc, 2)
    c_a = tr_a.results()
    c_b = tr_b.results()
    before_upd = c_a.counts[(p_cov, 4)]
    ret_upd = c_a.update(c_b)
    ok10 = (
        before_upd == 2 and ret_upd is None and c_a.counts[(p_cov, 4)] == 4
        and tr_a.counts[(p_cov, 4)] == 4
        and sys.gettrace() is None and threading.gettrace() is None
    )
    results.append(('update_sums_counts_and_hooks_clean_ok', ok10))

assert sys.gettrace() is None and threading.gettrace() is None
assert len(results) == 10 and len(set(k for k, _ in results)) == 10
assert all(v is True for _, v in results), [k for k, v in results if v is not True]
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
trace_signature_and_pragma_ok=true
runfunc_value_and_line_hits_ok=true
counts_shared_counter_copy_ok=true
runfunc_clears_prior_sys_hook_ok=true
missing_dunder_file_silent_zero_ok=true
runctx_return_and_string_filename_ok=true
trace1_stdout_line_format_ok=true
ignoremods_exact_and_dot_child_ok=true
ignoredirs_prefix_keeps_other_dir_ok=true
update_sums_counts_and_hooks_clean_ok=true
```

![trace.Trace 与 CoverageResults：行计数陷阱与合并坑 终端实测输出截图](/images/python-trace-trace-coverage-results-runctx-output.png)

`trace_signature_and_pragma_ok=true` 固定了构造契约：inspect.signature(trace.Trace) 的九个参数默认值依次为 count 为 1、trace 为 1、countfuncs 与 countcallers 为 0、ignoremods 与 ignoredirs 为空元组、infile 与 outfile 为 None、timing 为 False。最反直觉的是 `trace` 默认等于 1——裸写 Trace() 会往 stdout 逐行打印源码，静默统计必须显式传 `trace = 0` 与 `timing = False`（后者避免每行前拼非确定秒数）。同一行还确认 CoverageResults 参数为 counts、calledfuncs、infile、callers、outfile（可直接传 counts 实例化），豁免常量 `trace.PRAGMA_NOCOVER` 精确为 `'#pragma NO COVER'`（pragma 后无冒号，与 coverage.py 写法不同）。`runfunc_value_and_line_hits_ok=true` 揭示：runfunc 返回被调函数业务返回值 6 而非计数元组，统计要去 results() 读；calc(4) 精确行命中为行 2 一次、行 3 五次、行 4 四次、行 5 一次、行 7 一次——第 3 行 for 头执行 n 加 1 次（四次迭代外加一次终止判断）；第 6 行未进入分支不在键里（未出现键即未执行，不是记 0），第 1 行 def 在 exec 定义时已执行不在区间内；同实例再跑一次 runfunc 第 4 行变 8，内部计数不自动清零。

`counts_shared_counter_copy_ok=true` 用对象身份验证引用关系：cr.counts 与 tr.counts 是同一字典对象，第二次 runfunc 后读 cr.counts 第 4 行已是 8；cr.counter 则是独立快照副本（对象不同、创建时值相等），其中第 4 行仍停留在建副本时的 4；cr.calledfuncs 也是私有 `_calledfuncs` 的拷贝。实例没有公开的 ignoredirs 或 calledfuncs 属性（hasattr 均为 False，忽略规则封装在内部 ignore 对象里，下划线字段属实现细节不宜依赖）。`runfunc_clears_prior_sys_hook_ok=true` 显示：先 sys.settrace 挂外部钩子再跑 runfunc，结束后 sys.gettrace() 是 None 而非原钩子——finally 写死清空而非恢复旧钩子。runctx 还会同时设置与清空 threading.settrace（源码事实），能覆盖运行期间新起线程而 runfunc 只管当前线程；故不要在已依赖 sys.settrace 的探针或调试器环境里嵌套跑 Trace。

`missing_dunder_file_silent_zero_ok=true` 复现第一大排坑点：compile 指定真实文件路径的代码对象在 exec 时若 globals 只有模块名、缺文件路径键，函数体执行后 counts 长度仍精确为 0 且不报错；补上路径键后立刻非空。成因是全局跟踪函数在 call 事件先查被调函数 `f_globals` 的 `__file__` 键，缺失就返回 None 不挂局部跟踪；而计数字典键的文件名却取自 `frame.f_code.co_filename`——过滤看前者、记键看后者。`runctx_return_and_string_filename_ok=true` 把这点推到 runctx：传预编译模块代码对象返回 None（无 return 语句，变量写进传入字典），文件行命中只有第 1 行一次（只执行顶层 def）；传两行源码字符串配含真实路径的 globals 时，代码对象文件名是 `<string>` 而过滤通过，counts 出现第 1、2 行的尖括号伪文件键各计 1、变量值变 3，且 `is_ignored_filename` 对 `<string>` 返回 True、对真实路径返回 False——键在 counts 里可见，出 `.cover` 报告时却跳过。`trace1_stdout_line_format_ok=true` 验证打印格式（redirect_stdout 捕获）：标题恰一行精确为 `' --- modulename: mod_cov, funcname: calc'`（开头一个空格），行条目如 `'mod_cov.py(2):      s = 0'`，即文件基名加括号行号加冒号空格加保留缩进的原文。

`ignoremods_exact_and_dot_child_ok=true` 证明忽略模块名由文件名基名去扩展名算出：设 `ignoremods = ["mod_cov"]` 时 `mod_cov` 被忽略，而 `mod_cov_other` 因句点边界不符仍被统计（counts 文件基名集合精确只有 `mod_cov_other.py`）；设 `ignoremods = ["Spam"]` 时点号子模块 `Spam.Eggs` 被忽略（counts 长度为 0）。规则是精确相等或加 `m + '.'` 子模块前缀匹配，不误伤同裸前缀模块。`ignoredirs_prefix_keeps_other_dir_ok=true` 验证目录经 `normpath` 后按「目录加 `os.sep`」前缀匹配 `__file__`：规范化绝对路径下设 `ignoredirs = [skip_dir]`，counts 文件名集合精确等于 `[p_keep]`；分隔符后缀防止 `/foo/bar` 误伤 `/foo/barbaz.py`。`update_sums_counts_and_hooks_clean_ok=true` 验证两个实例各跑 calc(2) 行 4 各为 2，`update` 返回 None 后变 4 且源 `tr_a.counts` 同步变 4，最后 `sys.gettrace()` 与 `threading.gettrace()` 均为 None。

## 常见报错与排查对照

下表把使用 trace 模块做离线覆盖率统计时最常见的「静默漏计、输出污染、异常类型误判与数字失真」现象汇总成排查清单，便于对照定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 默认构造后 stdout 被源码行刷屏 | Trace 构造函数 trace 参数默认值为 1，会逐行打印执行源码 | 做行计数显式传 trace=0；确需看行输出时用 redirect_stdout 捕获并检查格式 |
| exec 加载的模块一行都没统计到 | globals 字典缺少文件路径键，全局跟踪器在 call 事件直接返回 None | exec 的 globals 显式放入真实规范化绝对路径键，并调用 linecache.checkcache |
| `write_results` 报缺失源文件异常 | runctx 传字符串产生尖括号伪文件名，或内存虚拟路径对应的源文件已删除 | 报告只针对真实文件源；对确认可跳过的缺失源文件传 ignore_missing_files=True |
| 按位置传第 5 个参数报 TypeError | ignore_missing_files 是仅限关键字参数，签名星号后不接受位置实参 | 调用时写关键字形式 ignore_missing_files=True，不要塞进位置参数列表 |
| `countfuncs` 字典值全是数字 1 | countfuncs 与 countcallers 的值固定写 1 表示集合出现过，不累计调用次数 | 只需覆盖函数清单时直接取键；要调用频次改用 cProfile 等性能分析工具 |
| 反复取 results 计数越来越大 | infile 非空时每次 results() 都向共享 counts 字典就地累加一次历史文件 | 每个带 infile 的 Trace 只调一次 results() 并立刻拷贝快照，改用多实例显式 update 合并 |
| summary=False 仍往 stdout 打印 | calledfuncs 或 callers 非空时 write_results 强制输出函数与调用关系清单 | 调用 write_results 时统一用 redirect_stdout 接管输出，不依赖 summary 参数静默 |

## write_results 标注与 pickle 合并深挖

进阶脚本围绕 CoverageResults 的产物与持久化闭环做十组精确断言：先验证 countfuncs 与 countcallers 的优先级、值恒 1 与忽略参数不生效的边界，再逐字符核对 .cover 文件的行首七字符前缀、豁免标记与 summary 百分比公式，接着测试 write_results 在 summary=False 下的隐藏标准输出与仅限关键字参数，最后解剖 outfile 写盘时机、infile 缺失提示与重复 results() 累加膨胀的完整链条。

脚本所有文件都放在自动清理的临时目录内。.cover 文件名包含相对目录点分前缀与随机临时目录名，因此只按 `.cover` 后缀过滤并断言数量为 1 且包含模块名，绝不硬编码完整文件名；所有可能打印文本的调用都包在内存输出重定向里，退出前显式断言两套解释器 trace 钩子均为 None。

```python
import contextlib
import inspect
import io
import linecache
import os
import pickle
import re
import sys
import tempfile
import threading
import trace

def load_mod(path, src, modname):
    p = os.path.normpath(path)
    with open(p, 'w', encoding='utf-8', newline='\n') as fh:
        fh.write(src)
    linecache.checkcache(p)
    g = {'__name__': modname, '__file__': p}
    exec(compile(src, p, 'exec'), g)
    return g, p

results = []

with tempfile.TemporaryDirectory() as td:
    src_dir = os.path.join(td, 'src')
    os.makedirs(src_dir)

    src_cf = (
        'def fa():\n'
        '    return 1\n'
        'def fb():\n'
        '    return fa() + fa()\n'
        'def run_top():\n'
        '    return fb() + fa()\n'
    )
    g_cf, p_cf = load_mod(os.path.join(src_dir, 'mod_cf.py'), src_cf, 'mod_cf')

    tr_cf = trace.Trace(count=1, trace=0, countfuncs=1, timing=False)
    tr_cf.runfunc(g_cf['run_top'])
    cr_cf = tr_cf.results()
    fa_vals = [v for (fn, mod, func), v in cr_cf.calledfuncs.items() if func == 'fa']
    fnames = sorted(set(func for (fn, mod, func) in cr_cf.calledfuncs))
    ok1 = (
        cr_cf.calledfuncs is not tr_cf._calledfuncs
        and set(cr_cf.calledfuncs.values()) == {1}
        and fa_vals == [1]
        and fnames == ['fa', 'fb', 'run_top']
        and len(cr_cf.counts) == 0
    )
    results.append(('countfuncs_values_all_one_ok', ok1))

    tr_cft = trace.Trace(count=1, trace=1, countfuncs=1, timing=False)
    buf_cft = io.StringIO()
    with contextlib.redirect_stdout(buf_cft):
        tr_cft.runfunc(g_cf['fa'])
    cr_cft = tr_cft.results()
    ok2 = len(buf_cft.getvalue()) == 0 and len(cr_cft.calledfuncs) > 0 and len(cr_cft.counts) == 0
    results.append(('countfuncs_overrides_trace_count_ok', ok2))

    tr_cfi = trace.Trace(count=0, trace=0, countfuncs=1, ignoremods=['mod_cf'], timing=False)
    tr_cfi.runfunc(g_cf['run_top'])
    cf_i_names = sorted(set(func for (fn, mod, func) in tr_cfi.results().calledfuncs))
    tr_lci = trace.Trace(count=1, trace=0, ignoremods=['mod_cf'], timing=False)
    tr_lci.runfunc(g_cf['run_top'])
    ok3 = cf_i_names == ['fa', 'fb', 'run_top'] and len(tr_lci.results().counts) == 0
    results.append(('countfuncs_ignores_ignoremods_filter_ok', ok3))

    tr_cc = trace.Trace(count=1, countfuncs=1, countcallers=1, trace=0, timing=False)
    tr_cc.runfunc(g_cf['run_top'])
    cr_cc = tr_cc.results()
    cc_pairs = sorted(set((pf, cf2) for ((f1, m1, pf), (f2, m2, cf2)) in cr_cc.callers))
    exp_pairs = [('Trace.runfunc', 'run_top'), ('fb', 'fa'), ('run_top', 'fa'), ('run_top', 'fb')]
    ok4 = len(cr_cc.calledfuncs) == 0 and set(cr_cc.callers.values()) == {1} and len(cr_cc.counts) == 0 and cc_pairs == exp_pairs
    results.append(('countcallers_priority_and_pairs_ok', ok4))

    pragma = trace.PRAGMA_NOCOVER
    cov_lines = [
        'def cov_demo(n):',
        '    x = n + 1',
        '    if n > 100:',
        '        return -1',
        '    return x',
        '',
        '# comment only',
        'def branch_no_call():',
        "    return 'dead1'",
        "    return 'dead2'  " + pragma,
    ]
    cov_text = '\n'.join(cov_lines) + '\n'
    g_cvf, p_cvf = load_mod(os.path.join(src_dir, 'cov_report_mod.py'), cov_text, 'cov_report_mod')
    tr_wr = trace.Trace(count=1, trace=0, timing=False)
    tr_wr.runfunc(g_cvf['cov_demo'], 3)
    tr_wr.runfunc(g_cvf['cov_demo'], 5)
    cr_wr = tr_wr.results()
    cov_dir = os.path.join(td, 'cover_out')
    wb_o = io.StringIO()
    wb_e = io.StringIO()
    with contextlib.redirect_stdout(wb_o), contextlib.redirect_stderr(wb_e):
        wr_ret = cr_wr.write_results(show_missing=True, summary=True, coverdir=cov_dir)
    cover_fs = sorted(f for f in os.listdir(cov_dir) if f.endswith('.cover'))
    clines = []
    if len(cover_fs) == 1:
        with open(os.path.join(cov_dir, cover_fs[0]), encoding='utf-8') as fh:
            clines = fh.read().splitlines()
    pcts = re.findall(r'(\d+)%', wb_o.getvalue())
    ok5 = (
        wr_ret is None and wb_e.getvalue() == ''
        and len(cover_fs) == 1 and 'cov_report_mod' in cover_fs[0] and len(os.listdir(cov_dir)) == 1
        and len(clines) == len(cov_lines)
        and [ln[7:] for ln in clines] == cov_lines
        and [ln[:7] for ln in clines] == [
            '>>>>>> ', '    2: ', '    2: ', '>>>>>> ', '    2: ',
            '       ', '       ', '>>>>>> ', '>>>>>> ', '       ',
        ]
        and pcts == ['42']
        and 'lines   cov%   module   (path)' in wb_o.getvalue()
    )
    results.append(('write_results_cover_and_42pct_ok', ok5))

    tr_wcf = trace.Trace(count=1, countfuncs=1, trace=0, timing=False)
    tr_wcf.runfunc(g_cf['fa'])
    b1 = io.StringIO()
    with contextlib.redirect_stdout(b1), contextlib.redirect_stderr(io.StringIO()):
        tr_wcf.results().write_results(show_missing=False, summary=False, coverdir=os.path.join(td, 'wcf'))
    t_wcf = b1.getvalue()

    b2 = io.StringIO()
    with contextlib.redirect_stdout(b2), contextlib.redirect_stderr(io.StringIO()):
        tr_cc.results().write_results(show_missing=False, summary=False, coverdir=os.path.join(td, 'wcc'))
    t_wcc = b2.getvalue()

    kw_kind = inspect.signature(trace.CoverageResults.write_results).parameters['ignore_missing_files'].kind
    pos_err = None
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        try:
            cr_wr.write_results(True, False, os.path.join(td, 'wpos'), True)
        except Exception as e:
            pos_err = type(e).__name__
    ok6 = (
        'functions called:' in t_wcf and 'mod_cf.py' in t_wcf
        and 'calling relationships:' in t_wcc
        and kw_kind == inspect.Parameter.KEYWORD_ONLY
        and pos_err == 'TypeError'
    )
    results.append(('write_results_stdout_and_kwonly_ok', ok6))

    fake_missing = os.path.normpath(os.path.join(td, 'no_such_source_xyz.py'))
    cr_miss = trace.CoverageResults(counts={(fake_missing, 1): 3})
    r_def = 'NO_ERR'
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        try:
            cr_miss.write_results(coverdir=os.path.join(td, 'cm1'), ignore_missing_files=False)
        except Exception as e:
            r_def = type(e).__name__
    r_ign = 'NO_ERR'
    cm2 = os.path.join(td, 'cm2')
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        try:
            cr_miss.write_results(coverdir=cm2, ignore_missing_files=True)
        except Exception as e:
            r_ign = type(e).__name__
    cr_ang = trace.CoverageResults(counts={('<string>', 1): 5})
    r_ang = 'NO_ERR'
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        try:
            cr_ang.write_results(coverdir=os.path.join(td, 'cm3'), ignore_missing_files=False)
        except Exception as e:
            r_ang = type(e).__name__
    cm2_no_cover = (not os.path.isdir(cm2)) or (not [f for f in os.listdir(cm2) if f.endswith('.cover')])
    ok7 = (r_def, r_ign, r_ang) == ('FileNotFoundError', 'NO_ERR', 'NO_ERR') and cm2_no_cover
    results.append(('write_results_missing_and_angle_skip_ok', ok7))

    simple_src = (
        'def calc(n):\n'
        '    s = 0\n'
        '    for i in range(n):\n'
        '        s += i\n'
        '    if n > 100:\n'
        '        s = -999\n'
        '    return s\n'
    )
    g_cov, p_cov = load_mod(os.path.join(src_dir, 'mod_cov.py'), simple_src, 'mod_cov')
    calc = g_cov['calc']
    pk_path = os.path.normpath(os.path.join(td, 'saved_counts.pickle'))
    tr_o = trace.Trace(count=1, trace=0, outfile=pk_path, timing=False)
    tr_o.runfunc(calc, 4)
    cr_o = tr_o.results()
    pk_after_results = os.path.exists(pk_path)
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        cr_o.write_results(show_missing=False, summary=False, coverdir=os.path.join(td, 'cov_pk'))
    pk_after_write = os.path.isfile(pk_path) and os.path.getsize(pk_path) > 0
    with open(pk_path, 'rb') as pf:
        loaded = pickle.load(pf)
    ok8 = (
        pk_after_results is False and pk_after_write is True
        and isinstance(loaded, tuple) and len(loaded) == 3
        and loaded[0] == cr_o.counts and loaded[0] == tr_o.counts
    )
    results.append(('outfile_pickle_written_on_write_ok', ok8))

    tr_m = trace.Trace(count=1, trace=0, infile=os.path.join(td, 'missing_in.pkl'), timing=False)
    eb1 = io.StringIO()
    with contextlib.redirect_stderr(eb1):
        rm1 = tr_m.results()
    eb2 = io.StringIO()
    with contextlib.redirect_stderr(eb2):
        rm2 = tr_m.results()
    el1 = eb1.getvalue().splitlines()
    el2 = eb2.getvalue().splitlines()
    ok9 = (
        len(el1) == 1 and el1[0].startswith('Skipping counts file ')
        and len(el2) == 1 and el2[0].startswith('Skipping counts file ')
        and rm1.counts == {} and rm2.counts == {}
    )
    results.append(('infile_missing_stderr_each_results_ok', ok9))

    tr2_in = trace.Trace(count=1, trace=0, infile=pk_path, timing=False)
    tr2_in.runfunc(calc, 4)
    key_l4 = (p_cov, 4)
    v0 = tr2_in.counts[key_l4]
    with contextlib.redirect_stderr(io.StringIO()):
        cr_first = tr2_in.results()
    v1 = cr_first.counts[key_l4]
    with contextlib.redirect_stderr(io.StringIO()):
        cr_second = tr2_in.results()
    v2 = cr_second.counts[key_l4]
    tr_plain = trace.Trace(count=1, trace=0, timing=False)
    tr_plain.runfunc(calc, 4)
    vsingle = tr_plain.counts[key_l4]
    seq = (vsingle, v0, v1, v2, tr2_in.counts is cr_first.counts and cr_first.counts is cr_second.counts)
    ok10 = seq == (4, 4, 8, 12, True) and sys.gettrace() is None and threading.gettrace() is None
    results.append(('infile_repeated_results_inflates_ok', ok10))

assert sys.gettrace() is None and threading.gettrace() is None
assert len(results) == 10 and len(set(k for k, _ in results)) == 10
assert all(v is True for _, v in results), [k for k, v in results if v is not True]
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
countfuncs_values_all_one_ok=true
countfuncs_overrides_trace_count_ok=true
countfuncs_ignores_ignoremods_filter_ok=true
countcallers_priority_and_pairs_ok=true
write_results_cover_and_42pct_ok=true
write_results_stdout_and_kwonly_ok=true
write_results_missing_and_angle_skip_ok=true
outfile_pickle_written_on_write_ok=true
infile_missing_stderr_each_results_ok=true
infile_repeated_results_inflates_ok=true
```

前四行讲模式互斥与过滤边界。`countfuncs_values_all_one_ok=true` 在 fa 被调 3 次、fb 被调 1 次的模块上跑 run_top：calledfuncs 所有值的集合精确为只含 1 的集合，fa 的值列表为 `[1]` 而非次数 3；键三元组里函数名去重排序精确为 `fa`、`fb`、`run_top`（入口经 call 事件计入，`runfunc` 自身帧在装钩子前已执行故不在内），counts 长度为 0，公开 calledfuncs 是内部字典拷贝。`countfuncs_overrides_trace_count_ok=true` 同传 `trace = 1` 与 `countfuncs = 1`：stdout 捕获长度 0、函数清单非空、counts 长度为 0——构造函数按 countcallers、countfuncs、trace 与 count、trace、count 顺序互斥选主跟踪函数。`countfuncs_ignores_ignoremods_filter_ok=true` 经先实跑确认：设 `ignoremods = ["mod_cf"]` 时 countfuncs 仍记录三个函数（该处理函数不调 `ignore.names`），同设置的行计数模式 counts 却为 0。`countcallers_priority_and_pairs_ok=true` 同传 countfuncs 等三项：calledfuncs 与 counts 长度均 0、callers 值集合为只含 1 的集合，函数名对排序精确为 `("Trace.runfunc", "run_top")`、`("fb", "fa")`、`("run_top", "fa")`、`("run_top", "fb")`。出现 `Trace.runfunc` 是因 runfunc 装完钩子才执行调用语句，入口的父帧正是它（类方法格式化为类名加方法名）。

`write_results_cover_and_42pct_ok=true` 对齐了报告格式与百分比：测试调两次后返回 None、stderr 为空，coverdir 下恰一个 `.cover` 文件且名含 `cov_report_mod`；读出 10 行第 8 字符起逐字还原源行原文，前 7 字符前缀精确为：命中行（第 2、3、5 行）是宽度 5 右对齐次数加冒号空格 `'    2: '`，未命中可执行行（第 1、4、8、9 行）是 `'>>>>>> '`（含提前 exec 定义而未在跟踪期执行的 def 行 1、8），空行 6、注释 7、带 `trace.PRAGMA_NOCOVER` 的第 10 行全是 7 空格 `'       '`。summary=True 时 stdout 含表头 `'lines   cov%   module   (path)'`，百分比正则列表精确为 `['42']`（对应百分比整数 42）。手算：命中行数按行计为 3（不乘各行执行 2 次的次数），未命中可执行行 4，分母 3 加 4 为 7（空行、注释、豁免行不进分母），`int(100 * 3 / 7)` 截断得 42 而非四舍五入成 43。

第 6 到第 9 行测输出副作用与持久化时机。`write_results_stdout_and_kwonly_ok=true` 确认：countfuncs 非空时即使关闭 summary 仍往 stdout 打 `'functions called:'` 与源文件名；callers 非空也照样打 `'calling relationships:'`（先实跑确认）。`ignore_missing_files` 参数种类为 `KEYWORD_ONLY`，按位置多传实参抛 TypeError。`write_results_missing_and_angle_skip_ok=true` 把三种缺失与伪文件名情形一次测清：缺失普通源文件默认抛 FileNotFoundError，传 `ignore_missing_files = True` 跳过且不生成其 `.cover`，`<string>` 伪文件名默认也跳过。`outfile_pickle_written_on_write_ok=true` 显示：runfunc 加 results() 后 outfile 尚不存在（False），write_results 后才生成非空文件（True）；`pickle.load` 读回长度 3 元组（counts、calledfuncs、callers，协议 1），第 0 项与 `cr.counts`、`tr.counts` 相等。`infile_missing_stderr_each_results_ok=true` 验证缺失 infile 在每次 results() 时各往 stderr 打恰好 1 行以 `'Skipping counts file '` 开头的提示且不抛错、counts 为空字典——读取发生在 results() 而非构造或 runfunc，必须每次包住 redirect_stderr。

压轴的 `infile_repeated_results_inflates_ok=true` 断言序列精确为 4、4、8、12、True：干净 Trace 单次 calc(4) 第 4 行基准为 4；带该结果 infile 的新实例再跑一次 calc(4)，调 results() 前 counts 里仍是本次的 4（infile 不在运行期合并）；第 1 次 results() 后变 8（本次 4 加历史 4），第 2 次后变 12（又加一遍历史 4）；True 表示原 `tr.counts` 与两次返回对象的 counts 是同一字典对象。成因是 `results()` 每次新建 CoverageResults 并传 `self.counts`，构造函数直接引用不拷贝，再因 infile 非空调 update 原地累加历史计数：第 1 次已把共享字典改成 8，第 2 次在 8 上加 4 得 12，每多调一次就滚一次雪球。工程纪律因此很明确：带 infile 时每实例只调一次 results() 并立刻用 `dict(cr.counts)` 拷快照；分批统计用多个不带 infile 的 Trace 各跑一次再显式 `update` 合并；或手动 `pickle.load` 后先 `.copy()` 再构造 CoverageResults，彻底掌握字典所有权（手动改 `cr.counts` 同样会改到原 Trace）。结尾 `sys.gettrace()` 为 None，钩子零残留。

## 注意事项与适用边界

- 带 infile 的 Trace 实例绝不要把 results() 当只读属性反复调用；每次调用都会把历史计数再次累加进同一个共享 counts 字典，用完一次立即拷贝快照。
- 动态 exec 加载代码统计覆盖率时，globals 里必须显式提供真实文件路径键作为 `__file__`；缺失时不会报错而是静默得到 0 行计数，排查成本极高。
- countfuncs 与 countcallers 记录的是值恒为 1 的集合而非调用次数，且实测不受 ignoremods 与 ignoredirs 过滤；行统计模式才按模块名与目录规则过滤。
- write_results 会往标准输出打印摘要或函数与调用关系清单（即使 summary=False）；跑报告时显式指定临时 coverdir 并接管 stdout，避免污染源目录与协议输出。

