---
title: linecache 与 inspect.getsource 实测：源码行缓存陈旧陷阱、checkcache 边界、装饰器起始行与异常类型
slug: python-linecache-inspect-getsource
summary: 实测 linecache 缓存命中规则、checkcache 刷新时机与 inspect 源码提取契约。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-17'
publishedAt: '2026-10-17'
tags:
- python
- linecache
- inspect
- 源码分析
- 调试工具
---

标准库 `linecache` 是 CPython 为 traceback、inspect 等模块维护源码行文本的专用缓存层，`inspect.getsource` 和 `inspect.getsourcelines` 底层都依赖它按文件路径和行号取出源码字符串。

很多开发者以为「从磁盘读行」就是实时读文件，或者反过来以为 inspect 拿到的源码也会像普通缓存一样过期不更新。我们在 Python 3.13.10 上用临时目录真实文件、直接改文件内容、删除源文件以及 `exec` 动态代码实测后发现，两条路径的行为规则截然不同：直接调 `linecache.getline` 只要命中缓存就**永远不主动检查磁盘**，文件被改写甚至删除后照样返回旧行内容，必须手动 `checkcache` 或 `clearcache`；而 `inspect.getsource` 内部经过 `inspect.findsource` 时会**自动调用 `linecache.checkcache(file)`**，把大小或 mtime 变化的条目从缓存里踢掉，因此它几乎总能拿到新改写的源码——这也是为什么我们实测「inspect 拿新源码、同一时刻单独调 `linecache.getline` 却拿旧行」，随后一次 `getsource` 调用反而顺手把 `linecache` 里的旧缓存也刷新了的有趣连锁现象。

此外，行号边界（第 0 行和负数行号一律返回空字符串而不是报错）、末行缺换行时缓存自动补换行、装饰器行被包含进函数源码起点、模块对象 `getsourcelines` 起始行号是 0 而函数类是 1 起始、类方法源码保留原缩进不自动 dedent、`inspect.getsource(len)` 抛 `TypeError` 而 `exec` 字符串函数抛 `OSError` 等细节，全部在文中用精确断言验证。

## 操作与核心参数

核心示例对比直接 `linecache.getline` 与 `inspect.getsource` 在文件被改写后的缓存行为，并展示装饰器包含、行号返回值和两类异常差异：

```python
import importlib
import inspect
import linecache
import os
import sys
import tempfile
import time
from pathlib import Path

LF = chr(10)
with tempfile.TemporaryDirectory() as td:
    base = Path(td)
    name = 'demo_linecache_mod'
    pf = base / (name + '.py')

    def write_mod(val, expr, bump):
        rows = [
            f'VAL = {val}',
            'def deco(fn):',
            '    return fn',
            '',
            '@deco',
            'def calc(x):',
            f'    return {expr}',
        ]
        pf.write_text(LF.join(rows) + LF, encoding='utf-8')
        t = time.time() + bump
        os.utime(str(pf), (t, t))

    write_mod(10, 'x + 10', 10)
    sys.path.insert(0, str(base))
    importlib.invalidate_caches()
    try:
        m = importlib.import_module(name)
        first = linecache.getline(str(pf), 1)
        write_mod(200, 'x + 200', 20)
        stale = linecache.getline(str(pf), 1)
        print('cached line1 before checkcache:', repr(stale), 'originally:', repr(first))
        linecache.checkcache(str(pf))
        print('after checkcache line1:', repr(linecache.getline(str(pf), 1)))
        print('line 0 and oob:', repr(linecache.getline(str(pf), 0)), repr(linecache.getline(str(pf), 999)))

        src = inspect.getsource(m.calc)
        sl, start_lno = inspect.getsourcelines(m.calc)
        fl, f_idx = inspect.findsource(m.calc)
        print('function source starts with @deco:', src.startswith('@deco'), 'start_lno:', start_lno, 'findsource lnum:', f_idx)

        write_mod(300, 'x + 300', 30)
        plain_before_inspect = linecache.getline(str(pf), 7)
        fresh_src = inspect.getsource(m.calc)
        print('plain getline before inspect still old:', 'x + 200' in plain_before_inspect, 'inspect sees x + 300:', 'x + 300' in fresh_src)
    finally:
        sys.path.remove(str(base))
        sys.modules.pop(name, None)
        linecache.clearcache()
        importlib.invalidate_caches()

try:
    inspect.getsource(len)
except Exception as exc:
    print('builtin getsource error type:', type(exc).__name__)
```

| Python 3.13.10 实测精确规则 | 标准调用方式 | Python 3.13.10 实测精确规则 |
|---|---|---|
| `linecache.getline(filename, lineno)` 换行与越界 | 行号从 1 开始；按返回字符串内容直接使用 | 正常行返回带行尾换行符（`\n`）的字符串（保留原始换行）；第 `0` 行、负数行（如 `-3`）、超大越界行（如 `999`、`10000`）都返回空字符串 `""`，绝不抛 `IndexError` |
| `linecache.getlines` 对不存在文件与缓存命中 | 返回该行列表；文件不存在时返回空列表 | 文件不存在返回 `[]`（`type` 是 `list`）不抛 `FileNotFoundError`；普通磁盘文件首次读取后在 `linecache.cache` 中写入**四元组** `(size, mtime, lines, fullname)`，其中 `entry[0]` 等于 `os.stat().st_size`、`entry[1]` 等于 `st_mtime` 浮点值、`entry[2]` 为行列表、`entry[3]` 为文件全路径 |
| 命中缓存不查磁盘（陈旧与文件已删场景） | `getline` 与 `getlines` 内部命中非 lazy 缓存直接返回 `entry[2]` | 改写磁盘文件后不调缓存清理函数，`getline` 仍返回改写前的旧行；甚至用 `os.remove` **删除源文件后**再调 `getline` 仍返回缓存里的旧行！只有调了 `checkcache`（`os.stat` 失败会弹出缓存条目）或 `clearcache` 后，再查才返回空串 `""` 或新内容 |
| `linecache.checkcache(filename=None)` | 传文件名只检查一个；不传参检查全部已缓存条目 | 逐条对比缓存的 `size` 与 `mtime` 是否等于当前 `stat` 值，不一致或 `os.stat` 抛错时从 `cache` 中 `pop` 对应条目（**不立即重读**，等下次 `getline` 时再读）；无参 `checkcache()` 只踢掉已修改的那个文件条目，未修改文件继续留在缓存里；对从未缓存的文件名调用静默跳过不报错 |
| `linecache.clearcache()` 与 `lazycache(filename, globals)` | `clearcache` 清空全部缓存；`lazycache` 注册延迟加载条目 | `clearcache()` 后 `len(linecache.cache)` 精确为 0；`lazycache` 要求文件不在缓存中（或已是 lazy 条目）、文件名不以尖括号包裹且 `module_globals` 含 `__name__` 且能解析出带 `get_source` 方法的 loader——满足时返回 True 并写入**长度为 1 的单元素元组** lazy 项，下次 `getline` 触发 `updatecache` 物化成**长度 4** 的普通元组；重复调 `lazycache` 对已有 lazy 项幂等返回 True 且保持长度 1；传 `module_globals` 为 `None`、无 loader 字典或 `<string>` 伪文件名均返回 False 且不写缓存 |
| `linecache` 末行换行补齐与普通文本文件 | 适用于任意可读文本文件，不只 `.py` | 对普通 `.txt` 文本文件同样可用 `getlines`/`getline`；当文件最后一行在磁盘上没有以换行符结尾时（如末行只有 `'gamma'` 三个字符不带尾换行），`getlines` 返回的该行也被补成带换行的 `'gamma\n'`——缓存保证每一行都以换行结尾，方便 `''.join` 拼接不粘连 |
| `inspect.getsource` 与 `getsourcelines` 对函数的起点 | 传函数对象（模块内定义或导入后的对象） | `getsource` 从**装饰器行 `@deco` 开始**返回（包含装饰器行、`def` 行、docstring 与函数体，并保留末尾换行）；`getsourcelines` 返回 `(list, 起始行号)`，起始行号是装饰器所在的 1 基行号（如第 6 行返回 `6`）；`findsource` 返回的第二个值则是 **0 基索引**（同一位置为 `5`，满足 `start_lno == f_lnum + 1`） |
| `getsourcelines` / `getsource` 对类、方法与模块的差异 | 分别传入类对象、方法对象、模块对象 | 类方法源码**保留类内原有缩进、不 dedent**（实测返回带 4 空格缩进的 `'    def calc(self, x):'` 及带 8 空格缩进的下一行）；类 `getsourcelines` 起点为类定义 1 基行号、行数为类主体块行数；模块对象特殊：`findsource` 返回 `(全部行, 0)`，`getsourcelines` 源码对模块分支直接 `return lines, 0`（第二个值是 **0** 而非 1），`getsource(module)` 返回全部行拼接 |
| `inspect` 自动刷新 `linecache` 的机制与边界异常 | inspect 读源码走 `findsource` 再调 `linecache.getlines` | `inspect.findsource` 对普通文件先显式调用 `linecache.checkcache(file)` 再取行，因此文件修改（`size` 或 `mtime` 变化）后无需手动清缓存 `inspect.getsource` 就能拿到新源码，并且这次调用顺带把 `linecache.cache` 的旧条目也刷新成新的；但 `inspect.getsource(len)` 内置函数在类型检查阶段直接抛 **`TypeError`**（消息指出收到了 `builtin_function_or_method`），而 `exec` 字符串定义（文件名为 `<string>`）的普通 Python 函数因读不到源码行抛 **`OSError`**（消息精确为 `could not get source code`） |

## 实测场景：写一个运行期读取并高亮用户脚本报错源码行的诊断工具，避免缓存与边界陷阱

假设你在写一个类似 pytest 失败报告或开发框架错误页的源码片段渲染器：捕获到异常后拿到 traceback 帧的文件路径与行号，希望把出错行前后各 3 行读出来展示，同时支持打印某个函数或类的完整定义。

**第一个选型问题：读「按文件+行号取上下文片段」用 `linecache` 还是直接 `open`？** 直接用 `linecache.getline` 写快速原型非常诱人（不会抛越界异常、不存在的文件返回空列表），但必须清楚它的缓存假设：traceback 格式化模块在渲染栈帧时也是通过 `linecache` 读源码的，并依赖 linecache 的缓存管理。如果你的诊断工具运行在长时间驻留进程里（例如 Jupyter 内核、调试服务器、热重载应用），被调试脚本可能在两次报错之间**被外部编辑器改写了文件，甚至同名重建**。这种情况下，自己调用 `linecache.getline` 之前如果不做缓存检查，就会把**新文件里的第 N 行号配上旧缓存文本**展示给用户——更糟的是如果文件被删了，你仍显示一段看似正常的代码，误导排查方向。

实战推荐两条稳妥路径：如果你希望跨多行读上下文并自己控制缓存新鲜度，在进入一个文件的上下文渲染时先调用 `linecache.checkcache(filename)`（只检查这一个文件，开销极小），然后再调 `linecache.getline`；如果你正处于标准库已管理的生命周期内且希望跟随 `linecache` 的 lazy 缓存策略，也可直接使用标准 `traceback` 模块的 `StackSummary` / `FrameSummary` 结构来取格式化栈信息。反之，如果你读的是 `inspect.getsource(func_or_cls)`，就不用自己手动 `checkcache`——源码已确认 `inspect.findsource` 内部替你做了这一步，只要你传给它的文件 `size` 或 `mtime` 发生了变化它就会自动失效重读。

**第二个坑：动态执行代码与伪文件名。** 用 `exec` 或 `eval` 执行字符串代码时，默认编译文件名是 `<string>`。实测默认 `<string>` 下 `inspect.getsource` 抛的是 `OSError`（消息 `could not get source code`）；`linecache.lazycache` 对 `<...>` 形式的伪文件名也直接返回 False（除非像 doctest 那样显式 monkeypatch 缓存或手动写入缓存项）。想给动态生成的代码保留可读源码名并让 inspect 能查到，最稳的工程做法是**把动态生成的源码落盘成真实的临时 `.py` 文件**，再按正常文件路径加载——这样 `linecache` 的 `os.stat` 大小/mtime 检查和 `SourceFileLoader.get_source` 都能正常工作。如果你手动往 `linecache.cache` 塞自定义行列表，记得普通条目格式是四元组 `(size, mtime, lines_list, fullname)`，缺字段或元组长度不对会让 `checkcache` 解包出错。

**第三个坑：行号对齐与缩进展示。** 当你把 `getsourcelines(obj)` 返回的 `(src_lines, start_lineno)` 做成带行号表格时，记住两点：对函数、方法、类，`start_lineno` 是 **1 基行号**（函数有装饰器时指向最上面的装饰器行），列表第 `i` 个元素（从 0 计）对应原始行号 `start_lineno + i`；但对**模块对象** `getsourcelines(module)` 的第二个返回值是 **`0`**，而列表第 `0` 个元素明明是文件第 1 行——如果机械地拿返回值当第一行行号打印，模块视图的所有行号就会整体差 1！另外 `inspect.getsource` 对类方法不做 dedent（保留 4 空格类内缩进），直接放进 HTML `<pre>` 或 markdown 代码块预览时可以按 `textwrap.dedent` 处理，但若要写回文件请保留原始行文本与原始行号映射，避免位置信息错位。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import importlib
import inspect
import linecache
import os
import sys
import tempfile
import time
from pathlib import Path

LF = chr(10)


def build_lines(ret_expr='return a + b', val='42'):
    return [
        f'VALUE = {val}',
        '',
        'def deco(fn):',
        '    return fn',
        '',
        '@deco',
        'def target_fn(a, b=5):',
        '    """doc here."""',
        f'    {ret_expr}',
    ]


def put_file(pf, rows, bump):
    pf.write_text(LF.join(rows) + LF, encoding='utf-8')
    t = time.time() + bump
    os.utime(str(pf), (t, t))


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as td:
        base = Path(td)
        mod_name = 'lc_basic_mod_devtips'
        pf = base / (mod_name + '.py')
        fn_str = str(pf)
        put_file(pf, build_lines(), 10)
        sys.path.insert(0, str(base))
        importlib.invalidate_caches()
        try:
            m = importlib.import_module(mod_name)
            l1 = linecache.getline(fn_str, 1)
            l0 = linecache.getline(fn_str, 0)
            lob = linecache.getline(fn_str, 999)
            checks['getline_keeps_trailing_newline_and_zero_and_oob_return_empty_str_bool'] = (
                l1 == 'VALUE = 42' + LF and l0 == '' and lob == ''
            )

            miss = linecache.getlines(fn_str + '.nope_xyz_999')
            checks['missing_file_getlines_returns_empty_list_without_raising_bool'] = (
                type(miss) is list and miss == []
            )

            checks['file_entry_stored_in_cache_with_four_part_tuple_entry_bool'] = (
                fn_str in linecache.cache and len(linecache.cache[fn_str]) == 4
            )

            put_file(pf, build_lines(val='777'), 20)
            stale_plain = linecache.getline(fn_str, 1)
            linecache.checkcache(fn_str)
            fresh_after_check = linecache.getline(fn_str, 1)
            checks['plain_getline_serves_stale_cache_until_checkcache_invalidates_changed_file_bool'] = (
                stale_plain == 'VALUE = 42' + LF and fresh_after_check == 'VALUE = 777' + LF
            )

            linecache.clearcache()
            cache_cleared = len(linecache.cache) == 0
            lazy_ret = linecache.lazycache(fn_str, m.__dict__)
            lazy_len_before = len(linecache.cache[fn_str])
            _ = linecache.getline(fn_str, 1)
            lazy_len_after = len(linecache.cache[fn_str])
            checks['clearcache_empties_cache_and_lazycache_lazy_entry_materialized_on_read_bool'] = (
                cache_cleared and lazy_ret is True and lazy_len_before == 1 and lazy_len_after == 4
            )

            cached_before_del = linecache.getline(fn_str, 1)
            os.remove(fn_str)
            stale_after_unlink = linecache.getline(fn_str, 1)
            linecache.checkcache(fn_str)
            empty_after_unlink_check = linecache.getline(fn_str, 1)
            checks['deleted_file_serves_cached_line_until_checkcache_then_returns_empty_bool'] = (
                cached_before_del == 'VALUE = 777' + LF
                and stale_after_unlink == cached_before_del and empty_after_unlink_check == ''
            )

            put_file(pf, build_lines(ret_expr='return a - b'), 30)
            importlib.invalidate_caches()
            m = importlib.import_module(mod_name)
            src_fn = inspect.getsource(m.target_fn)
            src_l, start_lno = inspect.getsourcelines(m.target_fn)
            all_l, f_lnum = inspect.findsource(m.target_fn)
            checks['inspect_getsource_function_starts_at_decorator_includes_doc_and_trailing_nl_bool'] = (
                src_fn.startswith('@deco' + LF + 'def target_fn(a, b=5):' + LF)
                and '"""doc here."""' in src_fn and src_fn.endswith('return a - b' + LF)
                and type(src_l) is list and start_lno == 6 and len(src_l) == 4 and src_l[0] == '@deco' + LF
            )
            checks['getsourcelines_one_based_start_matches_findsource_zero_based_index_bool'] = (
                f_lnum == 5 and f_lnum == start_lno - 1 and all_l[f_lnum] == src_l[0]
            )

            put_file(pf, build_lines(ret_expr='return a * 999'), 40)
            importlib.invalidate_caches()
            plain_stale_line9 = linecache.getline(fn_str, 9)
            src_after_inspect = inspect.getsource(m.target_fn)
            plain_after_inspect = linecache.getline(fn_str, 9)
            checks['inspect_findsource_calls_checkcache_refreshing_plain_linecache_too_bool'] = (
                plain_stale_line9 == '    return a - b' + LF
                and ('return a * 999' in src_after_inspect)
                and plain_after_inspect == '    return a * 999' + LF
            )

            err_builtin, err_exec = None, None
            try:
                inspect.getsource(len)
            except Exception as exc:
                err_builtin = (type(exc).__name__, str(exc))
            ns = {}
            exec('def inline_fn():' + LF + '    return 1' + LF, ns)
            try:
                inspect.getsource(ns['inline_fn'])
            except Exception as exc:
                err_exec = (type(exc).__name__, str(exc))
            checks['builtin_len_raises_typeerror_and_exec_string_raises_oserror_no_source_bool'] = (
                err_builtin is not None and err_builtin[0] == 'TypeError'
                and err_exec is not None and err_exec[0] == 'OSError'
                and err_exec[1] == 'could not get source code'
            )
        finally:
            if str(base) in sys.path:
                sys.path.remove(str(base))
            sys.modules.pop(mod_name, None)
            linecache.clearcache()
            importlib.invalidate_caches()

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
getline_keeps_trailing_newline_and_zero_and_oob_return_empty_str_bool=true
missing_file_getlines_returns_empty_list_without_raising_bool=true
file_entry_stored_in_cache_with_four_part_tuple_entry_bool=true
plain_getline_serves_stale_cache_until_checkcache_invalidates_changed_file_bool=true
clearcache_empties_cache_and_lazycache_lazy_entry_materialized_on_read_bool=true
deleted_file_serves_cached_line_until_checkcache_then_returns_empty_bool=true
inspect_getsource_function_starts_at_decorator_includes_doc_and_trailing_nl_bool=true
getsourcelines_one_based_start_matches_findsource_zero_based_index_bool=true
inspect_findsource_calls_checkcache_refreshing_plain_linecache_too_bool=true
builtin_len_raises_typeerror_and_exec_string_raises_oserror_no_source_bool=true
```

![linecache 与 inspect.getsource 实测：源码行缓存陈旧陷阱、checkcache 边界、装饰器起始行与异常类型 终端实测输出截图](/images/python-linecache-inspect-getsource-output.png)

基础脚本共 10 个精确断言键，全部实测输出 `true`。

前五条验证 `linecache` 读写与缓存机制：`getline_keeps_trailing_newline_and_zero_and_oob_return_empty_str_bool=true` 确认第 1 行返回带 `'VALUE = 42\n'` 换行的文本，第 0 行和越界行都返回空串；`missing_file_getlines_returns_empty_list_without_raising_bool=true` 确认不存在的文件返回空列表；`file_entry_stored_in_cache_with_four_part_tuple_entry_bool=true` 验证首次读取后 `linecache.cache[fn_str]` 为长度 4 的元组；`plain_getline_serves_stale_cache_until_checkcache_invalidates_changed_file_bool=true` 在保留旧缓存的前提下覆写文件为 `'VALUE = 777'`，实测 `checkcache` 前 `getline` 仍返回 `'VALUE = 42\n'`，调用 `checkcache` 后立刻变 `'VALUE = 777\n'`；`clearcache_empties_cache_and_lazycache_lazy_entry_materialized_on_read_bool=true` 同时证明 `clearcache` 后缓存长度归零、`lazycache` 建出长度 1 的 lazy 元组、首次 `getline` 后物化成长度 4 元组。

中间四条覆盖删除文件与 `inspect` 行号/缓存联动：`deleted_file_serves_cached_line_until_checkcache_then_returns_empty_bool=true` 实测删除磁盘源文件后缓存仍供出旧行，直到 `checkcache` 清除后才返回空串；`inspect_getsource_function_starts_at_decorator_includes_doc_and_trailing_nl_bool=true` 与 `getsourcelines_one_based_start_matches_findsource_zero_based_index_bool=true` 核对 `@deco` 装饰器行包含在内、`getsourcelines` 起点 6、`findsource` 索引 5 且相差 1；`inspect_findsource_calls_checkcache_refreshing_plain_linecache_too_bool=true` 是整条实验线的亮点——文件改成 `'    return a * 999\n'` 后，先调普通 `linecache.getline` 读到旧的 `'    return a - b\n'`，随后调用一次 `inspect.getsource` 拿到含 `'return a * 999'` 的新源码，紧接着再调普通 `linecache.getline` 发现它也变成新行了（`findsource` 内部 `checkcache` 顺带清掉了共享缓存）！

最后一条 `builtin_len_raises_typeerror_and_exec_string_raises_oserror_no_source_bool=true` 精确区分两类常见异常：`inspect.getsource(len)` 抛 `TypeError`（不是 `OSError`），`exec` 内联 `<string>` 函数抛 `OSError` 且消息精确等于 `'could not get source code'`。

## 常见报错与排查对照

使用 `linecache` 或 `inspect.getsource` 做源码分析/展示时最容易踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 `linecache.getline` 每次都会检查文件是否变化 | 缓存非 lazy 条目一旦存在就直接返回旧 `entry[2]`，不做 `stat` | 在外部文件可能被修改的长驻进程里，读取前先调 `linecache.checkcache(filename)`；不信任缓存时先 `clearcache` 或直接自己 `open` 读取 |
| 以为源文件删了后 `linecache.getline` 会报错或返回空 | 文件删了但缓存条目还在，照样返回旧行文本 | 删除源文件导致缓存看似「灵异」残留时调 `linecache.checkcache(filename)`，它会因 `os.stat` 失败而弹出该缓存项 |
| 用 `if not linecache.getline(path, lineno):` 判断文件是否存在 | 行号越界、第 0 行、缺失文件都返回空字符串，而正常存在的纯换行文本行本身又是真值字符串 | 判断文件是否存在用 `os.path.exists` 或 `os.stat`；判断行号有效结合 `len(linecache.getlines(path))` 与合法行号范围 |
| 对类里的方法调 `inspect.getsource` 后直接拼接到顶层执行 | 返回文本保留类内 4 空格缩进，顶层直接编译可能报 `IndentationError` | 仅做展示放进 `<pre>` 没问题；若需把片段编译成独立代码，显式用 `textwrap.dedent` 并注意 docstring 与闭包自由变量差异 |
| 把 `getsourcelines(module)` 的第二个返回值当文件第一行（第 1 行）行号 | 模块分支在 `getsourcelines` 里特判 `return lines, 0`，与其他对象的 1 基行号不一致 | 单独判断 `inspect.ismodule(obj)` 时按第 1 行起处理；函数/类/方法按返回的 `start_lno + i` 映射第 `i` 行 |
| 给 `inspect.getsource` 统一只写 `except OSError:` 兜底内置函数和动态代码 | 实测内置 `len` 抛的是 `TypeError`，`exec` 的 `<string>` 函数才抛 `OSError` | 写源码提取兜底时同时捕获 `(OSError, TypeError)`，并先用 `inspect.isbuiltin` / `inspect.isroutine` 做能力判断 |

## 进阶验证：方法与类的缩进和行号、缓存四元组字段精确值、无参 `checkcache` 选择性驱逐、`lazycache` 前置条件与末行补换行

进阶脚本通过 10 个布尔检查深入验证底层缓存数据结构和不同对象类型的分支行为，每一项都在独立临时目录跑通且结束后清理 `linecache.cache` 与 `sys.modules`，跨沙盒运行结果逐字稳定。

```python
import importlib
import inspect
import linecache
import os
import sys
import tempfile
import time
from pathlib import Path

LF = chr(10)


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as td:
        base = Path(td)
        mod_name = 'lc_adv_mod_devtips'
        pf = base / (mod_name + '.py')
        fn_str = str(pf)
        rows = [
            'VALUE = 5',
            'class Service:',
            '    def calc(self, x):',
            '        return x + 1',
            '',
            'def plain():',
            '    return 2',
        ]
        pf.write_text(LF.join(rows) + LF, encoding='utf-8')
        sys.path.insert(0, str(base))
        importlib.invalidate_caches()
        try:
            m = importlib.import_module(mod_name)
            linecache.clearcache()

            src_m = inspect.getsource(m.Service.calc)
            checks['method_getsource_keeps_class_indentation_not_dedented_bool'] = (
                src_m == '    def calc(self, x):' + LF + '        return x + 1' + LF
            )

            sl_m, sln = inspect.getsourcelines(m.Service.calc)
            checks['method_getsourcelines_start_lineno_3_and_len_2_bool'] = (
                sln == 3 and len(sl_m) == 2 and type(sl_m) is list
            )

            sc_l, sc_ln = inspect.getsourcelines(m.Service)
            checks['class_getsource_and_getsourcelines_start_2_span_class_body_bool'] = (
                sc_ln == 2 and len(sc_l) == 3 and sc_l[0] == 'class Service:' + LF
                and inspect.getsource(m.Service).startswith('class Service:' + LF)
            )

            mod_l, mod_lnum = inspect.findsource(m)
            mod_gl, mod_gln = inspect.getsourcelines(m)
            checks['module_findsource_and_getsourcelines_lnum_both_zero_and_full_text_bool'] = (
                mod_lnum == 0 and mod_gln == 0 and mod_l[0] == 'VALUE = 5' + LF
                and len(mod_l) == len(rows) and mod_gl == mod_l
                and inspect.getsource(m) == LF.join(rows) + LF
            )

            st = os.stat(fn_str)
            entry = linecache.cache[fn_str]
            checks['cache_entry_four_tuple_size_mtime_lines_fullname_fields_match_stat_bool'] = (
                len(entry) == 4 and entry[0] == st.st_size and entry[1] == st.st_mtime
                and type(entry[2]) is list and entry[3] == fn_str
            )

            pa = base / 'cache_check_a_dt.py'
            pb = base / 'cache_check_b_dt.py'
            pa.write_text('A_LINE = 1111' + LF, encoding='utf-8')
            pb.write_text('B_LINE = 2222' + LF, encoding='utf-8')
            linecache.clearcache()
            linecache.getlines(str(pa))
            linecache.getlines(str(pb))
            t = time.time() + 60
            pa.write_text('A_LINE = 333333333' + LF, encoding='utf-8')
            os.utime(str(pa), (t, t))
            linecache.checkcache()
            no_err_on_uncached = True
            try:
                linecache.checkcache(str(base / 'never_cached_file_xyz.py'))
            except Exception:
                no_err_on_uncached = False
            checks['checkcache_no_args_evicts_only_modified_file_and_ignores_uncached_names_bool'] = (
                str(pa) not in linecache.cache and str(pb) in linecache.cache and no_err_on_uncached
            )
            linecache.clearcache()

            l_str = linecache.lazycache('<string>', m.__dict__)
            l_no_loader = linecache.lazycache(fn_str, {'__name__': 'x_no_loader'})
            checks['lazycache_returns_false_for_pseudo_filename_or_globals_without_loader_bool'] = (
                l_str is False and l_no_loader is False and fn_str not in linecache.cache
            )

            lazy1 = linecache.lazycache(fn_str, m.__dict__)
            lazy2 = linecache.lazycache(fn_str, m.__dict__)
            still_lazy_len1 = len(linecache.cache[fn_str])
            checks['lazycache_idempotent_on_existing_lazy_entry_both_return_true_keep_len_1_bool'] = (
                lazy1 is True and lazy2 is True and still_lazy_len1 == 1
            )

            checks['negative_zero_and_large_oob_line_numbers_and_missing_file_return_empty_bool'] = (
                linecache.getline(fn_str, -3) == ''
                and linecache.getline(fn_str, 0) == ''
                and linecache.getline(fn_str, 10000) == ''
                and linecache.getline(fn_str + '.absent', 1) == ''
            )

            txt_p = base / 'plain_notes.txt'
            txt_p.write_text('alpha' + LF + 'beta' + LF + 'gamma', encoding='ascii')
            tlines = linecache.getlines(str(txt_p))
            checks['linecache_works_on_plain_non_py_text_files_and_preserves_newlines_bool'] = (
                type(tlines) is list and len(tlines) == 3
                and tlines[0] == 'alpha' + LF and tlines[1] == 'beta' + LF and tlines[2] == 'gamma' + LF
                and linecache.getline(str(txt_p), 2) == 'beta' + LF
            )
        finally:
            if str(base) in sys.path:
                sys.path.remove(str(base))
            sys.modules.pop(mod_name, None)
            linecache.clearcache()
            importlib.invalidate_caches()

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
method_getsource_keeps_class_indentation_not_dedented_bool=true
method_getsourcelines_start_lineno_3_and_len_2_bool=true
class_getsource_and_getsourcelines_start_2_span_class_body_bool=true
module_findsource_and_getsourcelines_lnum_both_zero_and_full_text_bool=true
cache_entry_four_tuple_size_mtime_lines_fullname_fields_match_stat_bool=true
checkcache_no_args_evicts_only_modified_file_and_ignores_uncached_names_bool=true
lazycache_returns_false_for_pseudo_filename_or_globals_without_loader_bool=true
lazycache_idempotent_on_existing_lazy_entry_both_return_true_keep_len_1_bool=true
negative_zero_and_large_oob_line_numbers_and_missing_file_return_empty_bool=true
linecache_works_on_plain_non_py_text_files_and_preserves_newlines_bool=true
```

前三条锁定类方法与类的源码文本形态：`method_getsource_keeps_class_indentation_not_dedented_bool=true` 精确验证类方法 `calc` 的 `getsource` 返回 `'    def calc(self, x):\n        return x + 1\n'`（保留 4 与 8 空格缩进）；`method_getsourcelines_start_lineno_3_and_len_2_bool=true` 验证方法位于文件第 3 行时 `getsourcelines` 返回起始号 `3` 和 2 行列表；`class_getsource_and_getsourcelines_start_2_span_class_body_bool=true` 验证类对象起始行为类定义第 `2` 行、列表长度 `3`（`class` 行加两个方法行，类后空行不计入类块）。

第四、五条核对模块与缓存结构：`module_findsource_and_getsourcelines_lnum_both_zero_and_full_text_bool=true` 精确确认模块对象 `findsource` 和 `getsourcelines` 的第二个返回值**都为 0**，且 `inspect.getsource(m)` 精确等于原始行文本拼接的全文件内容；`cache_entry_four_tuple_size_mtime_lines_fullname_fields_match_stat_bool=true` 直接读取 `linecache.cache[fn_str]` 四元组，验证第 0、1 项精确等于 `os.stat` 的 `st_size` 与 `st_mtime`，第 2 项是列表、第 3 项等于文件路径。

第六到第九条深挖缓存管理函数边界：`checkcache_no_args_evicts_only_modified_file_and_ignores_uncached_names_bool=true` 同时缓存两个文件、只改其中一个后调无参 `checkcache()`，结果修改过的文件被驱逐而未修改文件仍留在缓存中，对从未缓存路径调用也不报错；`lazycache_returns_false_for_pseudo_filename_or_globals_without_loader_bool=true` 验证传 `<string>` 或只含 `__name__` 但无 loader/`__spec__` 的字典都返回 False 且不产生缓存项；`lazycache_idempotent_on_existing_lazy_entry_both_return_true_keep_len_1_bool=true` 证明连续两次对同一文件调 `lazycache` 都返回 True 且缓存条目仍为长度 1 的 lazy 元组；`negative_zero_and_large_oob_line_numbers_and_missing_file_return_empty_bool=true` 补齐负数行号、0 行、超大行号和缺失文件全部返回空串。

最后一条 `linecache_works_on_plain_non_py_text_files_and_preserves_newlines_bool=true` 用 `.txt` 文件验证 `linecache` 不限于 Python 源码，并且揭示了一个源码细节：磁盘文件最后一行没有尾换行符时，`linecache` 缓存列表里该行也会以带换行符的 `'gamma\n'` 形式返回（保证所有行统一带换行符，方便 `join` 不粘连）。

## 注意事项与适用边界

- `linecache` 缓存的是进程内全局共享字典 `linecache.cache`，多线程同时改写磁盘文件与读缓存不是原子操作；涉及并发热改源码的场景，读侧自己加锁并先 `checkcache` 更稳妥。
- 通过 `__loader__.get_source` 读取的模块条目 `mtime` 可能为 `None`（loader 提供的内容缓存）或非标准磁盘路径，`checkcache` 对 `mtime` 为 None 的条目直接跳过检查，行为与普通磁盘文件不同。
- 当文件内容被改写但**字节大小和 `st_mtime` 都没变**（例如极快同秒写入、某些文件系统 mtime 精度低且手动 utime 恢复）时，`checkcache` 基于 size 和 mtime 的比较也无法察觉变化，这种极端场景需 `clearcache` 强制清缓存。
- 大量读取不同大文件会不断扩充 `linecache.cache` 占用内存（不会自动按 LRU 淘汰全部条目，虽然触发 `MemoryError` 时内部会 `clearcache` 兜底）；短生命周期工具无碍，长驻内存敏感服务建议定期 `clearcache` 或避免用 linecache 缓存超大文本。

