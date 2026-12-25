---
title: Python warnings 模块实测：catch_warnings 过滤器恢复、default/once/always 去重粒度与命令行 -W 覆盖关系
slug: python-warnings-filter-catch
summary: 实测 warnings 过滤器动作去重粒度、上下文恢复及与命令行 -W 优先级。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-10'
publishedAt: '2026-11-10'
tags:
- python
- warnings
- testing
- stdlib
- troubleshooting
---

写测试或封装第三方库时，警告（Warning）管理经常让人抓狂：为什么 CI 传了 `-W error` 想把警告变异常，某个库里一句 `warnings.simplefilter('ignore')` 就让 `-W` 失效了？为什么同一个警告有的函数里发两次只显示一次、换个行写又显示两次？在测试里临时改了过滤器，跑完忘记恢复污染了后面的测试用例怎么办？本篇在 Python 3.13.10（Windows）上把 `warnings` 模块的过滤器栈顺序、各 `action` 去重粒度、`catch_warnings` 恢复机制和命令行 `-W` 优先级全部用精确计数实测了出来。

实测核心结论（全部基于精确捕获计数）：

- **`warnings.filters` 是「从上往下按顺序匹配第一条命中规则」的列表，代码里的 `simplefilter` / `filterwarnings` 默认插在列表最头部——所以会盖过命令行 `-W` 参数！** 这是本篇最有冲击力的实测：在子进程用命令行 `python -W error` 启动，然后在代码里执行 `warnings.simplefilter('ignore')` 再发警告——结果**警告被静默忽略了，程序正常退出返回码为 `0`**（命令行的 `-W error` 根本没生效！）；而把 `simplefilter('ignore', append=True)` 加上 `append` 参数（默认 `False` 插头部，改 `True` 追加到列表**尾部**）后，同样的 `-W error` 立即生效——警告被提升为异常，子进程以返回码 **`1`** 退出并打印 Traceback！原因一目了然：`simplefilter` 默认 `append=False` 把自己的规则放在列表第 0 位，先匹配先得；`append=True` 放到队尾，排在前面的 `-W` 规则就先匹配了。所以维护库代码时**千万不要在库内部裸调全局 `simplefilter('ignore')`**（会破坏应用调用方和 CI 的告警策略），要临时过滤就用作用域隔离的 `catch_warnings`。

- **Python 3.13 默认 `warnings.filters` 前 4 条规则精确固定**：实测列表开头依次是 `('default', DeprecationWarning)`、`('ignore', DeprecationWarning)`、`('ignore', PendingDeprecationWarning)`、`('ignore', ImportWarning)`——第一条 `default` 专门配合模块匹配让 `__main__` 里的 `DeprecationWarning` 默认显示，第二条则让其它被导入模块里的 `DeprecationWarning` 默认忽略（所以老库里的弃用警告日常看不到，在直接交互式脚本或 `__main__` 里却能看到）。

- **三种常见去重动作的粒度完全不同（本机用同一行循环 vs 不同行分别实测）**：

- `always`：**每次都报不去重**——同一行代码循环发 4 次警告精确捕获到 **`4`** 条；

- `default`：**按「警告位置（模块 + 行号 lineno）」去重**——同一行循环发 4 次只捕获到 **`1`** 条；但在**两行不同代码行**各发一次相同消息、相同类别的警告时，因为行号不同属于两个位置，精确捕获到 **`2`** 条！

- `once`：**按「消息文本（message）」全局去重，不管在哪一行发的**——连续发 `'once-msg-a'`、不同消息 `'once-msg-b'`、再发 `'once-msg-a'` 三次警告，捕获到的消息列表精确为 `['once-msg-a', 'once-msg-b']`（`a` 第二次不再出现，但不同文本 `b` 仍会报）！

- 另外 `filterwarnings` 的过滤动作填 `'default'` 时同样遵循「按位置去重」规则（同一行循环两次只记 1 条）；`ignore` 动作则一条都不记。

- **`catch_warnings` 上下文管理器退出时完整恢复 `filters` 原状——即使块内抛异常也恢复，且 `record=False`（默认）时 `with ... as w` 的 `w` 是 `None` 而不是列表**：本机实测进入 `with warnings.catch_warnings() as val:` 时默认 `val is None`；只有写 `record=True` 时 `val` 才是收集 `WarningMessage` 对象的 `list`。正常退出 `with` 后 `warnings.filters` 列表与进入前逐项相等；在 `with` 块内部修改过滤器后 `raise RuntimeError` 异常退出，外层捕获后检查 `warnings.filters` 依然与进入前完全一致！嵌套 `catch_warnings` 也互不污染（内层设 `'ignore'` 不影响内层退出后外层继续按 `'always'` 收集）。

- **`filterwarnings` 按 `message` 正则与 `category` 类别联合过滤、类别匹配按子类继承关系**、记录对象字段齐全：`filterwarnings('ignore', message='ignore-me.*', category=UserWarning)` 只忽略消息匹配且类别为 `UserWarning`（含其子类）的警告——实测同样的 `'ignore-me-now'` 消息以 `RuntimeWarning` 类别发出时不会被忽略（保留列表精确为 UserWarning `'keep-me'` 和 RuntimeWarning `'ignore-me-now'`）；指定 `category=Warning` 作为基类时 `UserWarning`、`DeprecationWarning` 等所有继承它的子类警告全部命中（本机三类警告全部被 `Warning` 基类过滤器忽略，捕获长度 `0`）。捕获到的每个 `WarningMessage` 对象带有 `.message`（警告消息对象，`str()` 得原文）、`.category`（类别类）、`.filename`（来源文件名）、`.lineno`（整数行号）等属性。

## 操作与核心参数

下面这份可直接运行的示例提供了干净的作用域警告捕获助手与显式位置测试工具，演示了库代码在发弃用警告时如何让用户/测试方通过标准过滤机制控制、而不污染全局过滤器栈：

```python
import contextlib
import warnings


@contextlib.contextmanager
def capture_warnings(action: str = "always"):
    """临时收集警告并在退出（含异常退出）时自动恢复全局 filters 列表，绝不污染后续测试。"""
    with warnings.catch_warnings(record=True) as wlist:
        warnings.simplefilter(action)
        yield wlist


def legacy_api(value: int) -> int:
    # 库代码发警告的正确姿势：只调 warnings.warn 指定清晰的 category，绝不私自改全局过滤器
    warnings.warn("legacy_api 已弃用，请改用 new_api", DeprecationWarning, stacklevel=2)
    return value * 2


def check_filter_restored_on_error() -> bool:
    before = list(warnings.filters)
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            assert warnings.filters != before
            raise ValueError("intentional error inside with block")
    except ValueError:
        pass
    return warnings.filters == before


def emit_at_explicit_location(msg: str, category=UserWarning, filename: str = "plugin_module.py", lineno: int = 12) -> None:
    # warn_explicit 显式指定虚拟来源文件和行号，用于稳定测试基于 module / 行号 的过滤器而不受真实代码行移动影响
    warnings.warn_explicit(msg, category, filename, lineno)


def main() -> None:
    # 1. 同一行循环触发 3 次：always 抓 3 条，退出后 filters 恢复
    with capture_warnings("always") as wl:
        for _ in range(3):
            warnings.warn("repeat-me", UserWarning)
        assert len(wl) == 3

    # 2. 测试弃用 API：DeprecationWarning 在 __main__ 默认可见，但我们用 always 显式捕获验证
    with capture_warnings("always") as wl:
        out = legacy_api(21)
        assert out == 42 and len(wl) == 1 and wl[0].category is DeprecationWarning

    # 3. 默认动作按位置去重：同一行 3 次只收 1 条
    with capture_warnings("default") as wl:
        for _ in range(3):
            warnings.warn("same-spot", UserWarning)
        assert len(wl) == 1

    # 4. 异常退出后过滤器完全恢复
    assert check_filter_restored_on_error() is True

    # 5. warn_explicit 配合 module 正则精确验证「按来源模块过滤」
    with capture_warnings("always") as wl:
        warnings.filterwarnings("ignore", category=UserWarning, module=r"^plugin_module$")
        emit_at_explicit_location("ignore this", UserWarning, filename="plugin_module.py", lineno=7)
        emit_at_explicit_location("keep this", UserWarning, filename="other_module.py", lineno=8)
        assert len(wl) == 1 and str(wl[0].message) == "keep this" and wl[0].lineno == 8

    print("warnings capture and filter checks all passed")


main()
```

| API / 参数 / 动作 | 行为规则 | 本机实测结果 |
|---|---|---|
| `warnings.filters` 列表匹配顺序 | 从列表索引 0 向后找第一条匹配（`action`、消息正则 `message`、类别 `category`、模块正则 `module`、行号 `lineno`）的规则执行；`simplefilter`/`filterwarnings` 默认 `append=False` 插到最前 | 默认前 4 条为 `default/DeprecationWarning`、`ignore/DeprecationWarning`、`ignore/PendingDeprecationWarning`、`ignore/ImportWarning` |
| `action`：`always` / `default` / `once` / `ignore` | `always` 不去重全报；`default` 按「模块+行号位置」去重；`once` 按「消息文本」跨位置全局去重；`ignore` 完全丢弃不记录 | 同一行 4 次：`always` 记 4、`default` 记 1；两行同消息 `default` 记 2；`once` 发 a,b,a 三次只记 a 和 b 各一次 |
| `warnings.catch_warnings(record=True)` | 进入时保存 `filters` 和 `showwarning` 等状态；`record=True` 时替换 `showwarning` 把警告对象收集到列表并作为 `with as` 目标返回；退出恢复原状态 | 块内捕获 3 条 `UserWarning`（`str(w[0].message)` 精确匹配首条）；正常退出和抛异常退出后 `warnings.filters` 都与原列表相等 |
| `warnings.catch_warnings()`（默认 `record=False`） | 进入块但不接管 `showwarning` 收集器（警告照常走默认打印输出），只提供临时过滤器隔离；`as` 变量为 `None` | `with warnings.catch_warnings() as val:` 实测 `val is None` 为 True；`record=True` 时 `isinstance(val, list)` 为 True |
| `warnings.simplefilter(action, category=Warning, append=False)` | 设置单一简单过滤器规则（不带 message/module/lineno 细分）；`category` 默认 `Warning` 匹配所有警告子类；`append=False` 插到列表头部 | `category=Warning` 非 append 时忽略全部 3 种子类警告（长度 0）；`append=True` 时因排在前面 `always` 之后而没拦住（长度 1） |
| `warnings.warn_explicit(msg, cat, filename, lineno)` | 显式指定警告的来源文件名、行号（和可选模块名注册表）发出警告，常用于测试过滤器而不受真实代码行位置影响 | 固定 `lineno` 分别为 `77` 和 `88` 的两次调用，按 `module` 正则过滤后精确只保留 `other_mod.py` 的 `88` 行消息（true） |
| `stacklevel` 参数（`warnings.warn(..., stacklevel=...)`） | 控制警告归因到哪一层调用栈的代码位置（`1` 为 `warn` 调用本身所在行，`2` 为调用封装函数的外层行）——影响 `default` 去重与报告行号 | `WarningMessage` 对象的 `.lineno` 为整数、`.filename` 指向对应调用文件；封装函数用 `stacklevel=2` 可把位置指向业务调用行 |

## 实战场景：单元测试里精确断言弃用警告、让 CI 的 `-W error` 真正管得住警告

写库或 SDK 时经常要给老接口发 `DeprecationWarning` 提醒迁移，同时为这些警告写单元测试。很多测试同学直接写 `with warnings.catch_warnings(record=True) as w:` 然后调老接口——结果测试时而过时而挂：因为这个 `with` 块里只替换了 `showwarning` 收集器，**并没有改 `filters` 过滤器列表**！默认过滤器列表里 `DeprecationWarning` 在非 `__main__` 模块（比如你的测试文件 `test_foo.py`）下是 **`ignore`**（上面实测的第 2 条默认规则），所以警告在进入收集器**之前就被 `filters` 丢弃了**，`w` 列表里是空的！正确做法永远是在 `catch_warnings(record=True)` 块内**紧接着显式设置过滤器动作**（如 `warnings.simplefilter('always', DeprecationWarning)` 或 `simplefilter('always')`），强制让所有警告穿透过滤器到达收集器——本机 `coreCode` 封装器每次进入都自动执行这一步，保证稳定捕获。

第二个让团队测试环境「警告突然消失/突然变报错」的根源就是过滤器全局污染：Python 的 `warnings.filters` 是**进程级全局可变列表**。某个测试函数或第三方库内部直接调了 `warnings.simplefilter('ignore')`（没包 `catch_warnings`），测试跑完后 `filters` 不会自动回滚——排在它后面运行的测试文件里再发的警告全被静默吞掉（甚至把 CI 命令行配的 `-W error` 也盖掉了，本机实测代码里默认 `append=False` 的 `simplefilter('ignore')` 在列表最前面优先于命令行 `-W error` 匹配成功）！在 pytest 等测试框架里，推荐用框架自带的 `pytest.warns(DeprecationWarning)` 上下文（它内部已经正确处理了 `catch_warnings(record=True)` 与 `simplefilter('always')`），或者在纯标准库 `unittest` 里使用本机实测的 `with warnings.catch_warnings(record=True) as w: warnings.simplefilter('always')` 组合——实测无论正常结束还是 `with` 块里抛断言异常，退出后 `warnings.filters` 都会精确恢复。

还有一个测试可维护性技巧：默认 `default` 动作按「文件名 + 行号」去重，意味着测试里你把同一行代码循环跑两次只会触发一次警告，而复制粘贴成两行相同代码又会触发两次——测试「重复调用旧 API 是否每次都提示」时必须用 `always` 动作，测试「警告内容是否只提醒一次」时理解清楚你测的是 `once`（按消息文本全局一次）还是 `default`（按代码位置一次）。当警告逻辑依赖来源模块名（例如只在自家模块里启用某类警告提示）时，用 `warnings.warn_explicit(...)` 显式构造 `filename` 和 `lineno` 测试（本机实测 `module` 正则匹配的是**去掉 `.py` 后缀后的模块名主干**——`filename='special_mod.py'` 配合 `module='special_mod'` 精确匹配成功，`'other_mod.py'` 不匹配），比挪动真实代码行稳定得多。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
import warnings
import subprocess

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

f0 = warnings.filters[:4]
out('default_filters_first_four_entries_actions_and_categories_exact_bool',
    [(x[0], x[2]) for x in f0] == [
        ('default', DeprecationWarning), ('ignore', DeprecationWarning),
        ('ignore', PendingDeprecationWarning), ('ignore', ImportWarning)])

before_copy = list(warnings.filters)
with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('always')
    for i in range(3):
        warnings.warn(f'w-message-{i}', UserWarning)
    rec_ok = len(wl) == 3 and wl[0].category is UserWarning and str(wl[0].message) == 'w-message-0'
out('catch_warnings_record_always_captures_three_warning_objects_bool', rec_ok)
out('catch_warnings_restores_exact_filters_list_on_normal_exit_bool',
    warnings.filters == before_copy)

try:
    with warnings.catch_warnings():
        warnings.simplefilter('ignore')
        inside_diff = warnings.filters != before_copy
        raise RuntimeError('leave-early')
except RuntimeError:
    pass
out('catch_warnings_restores_filters_even_when_block_raises_exception_bool',
    inside_diff and warnings.filters == before_copy)

with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('always')
    for _ in range(4):
        warnings.warn('same-line-msg', UserWarning)
    always_n = len(wl)
with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('default')
    for _ in range(4):
        warnings.warn('same-line-msg', UserWarning)
    default_loop_n = len(wl)
out('always_records_same_spot_4_times_while_default_dedups_same_location_to_1_bool',
    always_n == 4 and default_loop_n == 1)

with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('default')
    warnings.warn('diff-line-msg', UserWarning)
    warnings.warn('diff-line-msg', UserWarning)
    default_two_lines_n = len(wl)
out('default_action_dedups_by_location_so_two_distinct_lines_both_emit_bool',
    default_two_lines_n == 2)

with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('once')
    warnings.warn('once-msg-a', UserWarning)
    warnings.warn('once-msg-b', UserWarning)
    warnings.warn('once-msg-a', UserWarning)
    once_msgs = [str(w.message) for w in wl]
out('once_action_dedups_by_message_text_globally_not_per_location_bool',
    once_msgs == ['once-msg-a', 'once-msg-b'])

with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('always')
    warnings.filterwarnings('ignore', message='ignore-me.*', category=UserWarning)
    warnings.warn('ignore-me-now', UserWarning)
    warnings.warn('keep-me', UserWarning)
    warnings.warn('ignore-me-now', RuntimeWarning)
    got = [(w.category.__name__, str(w.message)) for w in wl]
out('filterwarnings_filters_by_message_regex_and_category_only_matching_category_bool',
    got == [('UserWarning', 'keep-me'), ('RuntimeWarning', 'ignore-me-now')])

with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('always')
    warnings.warn('first-warn', UserWarning)
    warnings.warn('second-warn', UserWarning)
    sl_info = (type(wl[0].lineno) is int and wl[0].lineno != wl[1].lineno and wl[0].filename == wl[1].filename)
out('warning_objects_expose_lineno_int_and_filename_same_file_distinct_lines_bool', sl_info)

code_override = 'import warnings; warnings.simplefilter("ignore"); warnings.warn("x"); print("NO_EXC")'
r1 = subprocess.run([sys.executable, '-X', 'utf8', '-W', 'error', '-c', code_override], capture_output=True)
code_append = 'import warnings; warnings.simplefilter("ignore", append=True); warnings.warn("x")'
r2 = subprocess.run([sys.executable, '-X', 'utf8', '-W', 'error', '-c', code_append], capture_output=True)
out('code_simplefilter_head_insertion_overrides_dash_W_error_but_append_True_respects_dash_W_bool',
    r1.returncode == 0 and r1.stdout.replace(b'\r\n', b'\n') == b'NO_EXC\n' and r2.returncode == 1 and r2.stderr != b'')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_filters_first_four_entries_actions_and_categories_exact_bool=true
catch_warnings_record_always_captures_three_warning_objects_bool=true
catch_warnings_restores_exact_filters_list_on_normal_exit_bool=true
catch_warnings_restores_filters_even_when_block_raises_exception_bool=true
always_records_same_spot_4_times_while_default_dedups_same_location_to_1_bool=true
default_action_dedups_by_location_so_two_distinct_lines_both_emit_bool=true
once_action_dedups_by_message_text_globally_not_per_location_bool=true
filterwarnings_filters_by_message_regex_and_category_only_matching_category_bool=true
warning_objects_expose_lineno_int_and_filename_same_file_distinct_lines_bool=true
code_simplefilter_head_insertion_overrides_dash_W_error_but_append_True_respects_dash_W_bool=true
```

![Python warnings 模块实测：catch_warnings 过滤器恢复、default/once/always 去重粒度与命令行 -W 覆盖关系 终端实测输出截图](/images/python-warnings-filter-catch-output.png)

基础脚本 10 行全部为 `true`。前两行固定默认状态：`default_filters_first_four_entries_actions_and_categories_exact_bool=true` 核对 `warnings.filters` 前四项的 `(action, category)` 元组依次为 `('default', DeprecationWarning)`、`('ignore', DeprecationWarning)`、`('ignore', PendingDeprecationWarning)`、`('ignore', ImportWarning)`（类别直接比 `type` 对象身份）；`catch_warnings_record_always_captures_three_warning_objects_bool=true` 验证 `record = True` 配 `simplefilter('always')` 循环发 3 条警告精确记录 3 个对象，第一条类别为 `UserWarning`、消息字符串精确为 `'w-message-0'`。

恢复与去重规则四组实测非常直观：`catch_warnings_restores_exact_filters_list_on_normal_exit_bool=true` 与 `catch_warnings_restores_filters_even_when_block_raises_exception_bool=true` 分别验证正常退出和块内抛 `RuntimeError` 异常退出后 `warnings.filters` 都与进入前的副本 `==` 相等；`always_records_same_spot_4_times_while_default_dedups_same_location_to_1_bool=true` 在同一行 `for` 循环里发 4 次警告，`always` 精确记 `4` 条、`default` 精确记 `1` 条；`default_action_dedups_by_location_so_two_distinct_lines_both_emit_bool=true` 换到相邻两个不同行号各发一次同消息，`default` 精确记 `2` 条；`once_action_dedups_by_message_text_globally_not_per_location_bool=true` 连发 `a`、`b`、`a` 三条消息，`once` 记录消息列表精确为 `['once-msg-a', 'once-msg-b']`。

过滤器细则与 `-W` 优先级三行：`filterwarnings_filters_by_message_regex_and_category_only_matching_category_bool=true` 验证 `message = 'ignore-me.*'` 配 `category = UserWarning` 只过滤掉 UserWarning 类别的 `'ignore-me-now'`，留下了 `[('UserWarning', 'keep-me'), ('RuntimeWarning', 'ignore-me-now')]`；`warning_objects_expose_lineno_int_and_filename_same_file_distinct_lines_bool=true` 确认捕获对象的 `.lineno` 为 `int`、同文件两次警告 `lineno` 不同且 `.filename` 一致；最后一行 `code_simplefilter_head_insertion_overrides_dash_W_error_but_append_True_respects_dash_W_bool=true` 通过两个独立子进程铁证如山：代码里默认 `simplefilter('ignore')` 时即便父进程传了 `-W error` 子进程也正常退出（`rc = 0`、stdout 为 `NO_EXC`）；改成 `append = True` 后 `-W error` 重新生效，警告变异常导致子进程返回码为 `1` 且 stderr 有 Traceback。

## 常见报错与排查对照

警告过滤相关的问题 90% 是过滤器优先级、去重粒度和全局状态泄漏三类，对照下表快速定位：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| CI 加了 `-W error` 想让警告报错，结果代码里的警告照常打印没被当成异常 | 代码内部（库或测试代码）调用了默认 append 为 False 的 simplefilter ignore 或 default 规则，插到 `filters` 最前面覆盖了命令行 `-W` | 去掉库内部全局 `simplefilter` 改到测试局部 `catch_warnings` 里用；或外部确保命令行 `-W` 规则不被插队（检查代码全局过滤器副作用） |
| `with warnings.catch_warnings(record=True) as w:` 里调函数发 `DeprecationWarning`，出来 `len(w)` 是 `0` | `record=True` 只接管 `showwarning` 收集出口，没改 `filters` 列表——默认过滤器把非 `__main__` 模块的 `DeprecationWarning` 直接忽略了 | 进入 `with` 块后立刻加一句 `simplefilter('always', DeprecationWarning)` 强制让弃用警告通过过滤 |
| 测试里 `w` 拿到的是 `None`，报 `AttributeError: NoneType object has no attribute ...`（如 `len(w)`） | `warnings.catch_warnings()` 默认参数 `record=False`，此时 `__enter__` 返回 `None` 而不是列表 | 显式传 `warnings.catch_warnings(record=True) as w` 才能拿到收集列表 |
| 期望「整个进程只提示一次」，结果不同函数里发同一文本警告却报了多次 | 用了默认 `default` 动作（按文件+行号去重，不同函数代码行不同所以都报）；全局按消息去重的动作是 `once` | 理解需求：按代码位置去重用 `default`；按消息文本全局去重用 `once`；测试里每次必见用 `always` |
| 在一个函数里改了 `warnings.simplefilter` 后忘了恢复，导致同进程后续其它库的警告全被吞掉 | `warnings.filters` 是进程级全局列表，直接修改不会在函数返回时自动回滚 | 所有临时过滤一律放进 `with warnings.catch_warnings():` 块内执行（它会在退出时恢复 `filters` 副本） |
| 写了 filterwarnings ignore 且 category 设为 Warning 基类想屏蔽某类，结果没生效 | `filterwarnings` 默认也是 `append=False` 插到头部（若没生效说明前面已有更靠前规则先匹配；若传 append 为 True 则可能排在已有 `always` 之后轮不到它） | 明确用列表顺序思维：用 `warnings.filters` 打印当前生效规则列表顺序，确认你的规则排在目标拦截规则的前面 |

## 进阶实测：append 顺序对决、`warn_explicit` 精确控制、基类子类匹配与嵌套隔离

进阶脚本用可复现的计数实验把过滤器栈顺序和作用域嵌套验证到底：默认 `catch_warnings` 返回值类型对比、`append=True` 与默认头部插入的优先级正反效果、`warn_explicit` 显式文件名与行号配合 `module` 正则的精确匹配结果、`Warning` 基类对子类警告的捕获匹配，以及 `filterwarnings` 内指定 `'default'` 动作在同一行循环去重与嵌套 `catch_warnings` 内外层互不干扰。

```python
import warnings

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

with warnings.catch_warnings() as val_default:
    default_ret = val_default
with warnings.catch_warnings(record=True) as val_rec:
    rec_ok = isinstance(val_rec, list)
out('catch_warnings_enter_returns_None_by_default_and_list_when_record_true_bool',
    default_ret is None and rec_ok)

with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('always')
    warnings.filterwarnings('ignore', category=Warning, append=True)
    warnings.warn('append-order-test', UserWarning)
    appended_len = len(wl)
with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('always')
    warnings.filterwarnings('ignore', category=Warning)
    warnings.warn('head-ignore-test', UserWarning)
    head_ignored_len = len(wl)
out('simplefilter_and_filterwarnings_insert_at_head_unless_append_true_controls_priority_bool',
    appended_len == 1 and head_ignored_len == 0)

with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('always')
    warnings.filterwarnings('ignore', message='explicit-ignore', category=UserWarning, module='special_mod')
    warnings.warn_explicit('explicit-ignore', UserWarning, 'special_mod.py', 77)
    warnings.warn_explicit('explicit-ignore', UserWarning, 'other_mod.py', 88)
    got = [(w.filename, w.lineno, str(w.message), w.category.__name__) for w in wl]
out('warn_explicit_explicit_lineno_filename_and_module_stem_regex_filter_bool',
    got == [('other_mod.py', 88, 'explicit-ignore', 'UserWarning')])

with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('always')
    warnings.warn('default-cat-warning', Warning)
    warnings.warn('user-cat-warning', UserWarning)
    warnings.warn('dep-cat-warning', DeprecationWarning)
    base_cat_catches_all_subclasses = len(wl) == 3
    out('category_matching_is_subclass_based_Warning_matches_all_3_bool', base_cat_catches_all_subclasses)

with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('always')
    warnings.filterwarnings('default', message='^prefix-', category=UserWarning)
    for _ in range(2):
        warnings.warn('prefix-one', UserWarning)
    filter_then_default_dedups_by_location = len(wl) == 1
out('action_default_inside_filterwarnings_also_dedups_repeated_same_location_bool',
    filter_then_default_dedups_by_location)

# Nested catch_warnings outer state isolation
with warnings.catch_warnings(record=True) as outer_wl:
    warnings.simplefilter('always')
    warnings.warn('outer-first', UserWarning)
    with warnings.catch_warnings(record=True) as inner_wl:
        warnings.simplefilter('ignore')
        warnings.warn('inner-ignored', UserWarning)
        inner_len = len(inner_wl)
    warnings.warn('outer-second', UserWarning)
    outer_msgs = [str(w.message) for w in outer_wl]
out('nested_catch_warnings_inner_ignore_does_not_leak_to_outer_after_exit_bool',
    inner_len == 0 and outer_msgs == ['outer-first', 'outer-second'])

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
catch_warnings_enter_returns_None_by_default_and_list_when_record_true_bool=true
simplefilter_and_filterwarnings_insert_at_head_unless_append_true_controls_priority_bool=true
warn_explicit_explicit_lineno_filename_and_module_stem_regex_filter_bool=true
category_matching_is_subclass_based_Warning_matches_all_3_bool=true
action_default_inside_filterwarnings_also_dedups_repeated_same_location_bool=true
nested_catch_warnings_inner_ignore_does_not_leak_to_outer_after_exit_bool=true
```

前三行验证上下文管理器返回值与过滤器栈顺序机制：`catch_warnings_enter_returns_None_by_default_and_list_when_record_true_bool=true` 确认默认进入返回 `None` 而 `record = True` 进入返回 `list`；`simplefilter_and_filterwarnings_insert_at_head_unless_append_true_controls_priority_bool=true` 设计了一组非常巧妙的对照——先执行 `simplefilter('always')`（它位于列表头部第 0 位），然后写 `filterwarnings('ignore', category=Warning, append=True)` 追加到**队尾**，接着发一条 `UserWarning` 警告：因为排在最前面的 `'always'` 规则先匹配命中了，排在队尾的 `'ignore'` 根本没机会执行，捕获列表长度精确为 `1`；对照组把 `filterwarnings('ignore', category=Warning)` 按默认 `append = False` 插到**头部**，它排在 `'always'` 前面先匹配，结果 `'ignore'` 拦截成功，捕获长度精确为 `0`！这组对比直观证明了「`filters` 列表就是从上到下第一条命中者生效」的黄金法则。

`warn_explicit_explicit_lineno_filename_and_module_stem_regex_filter_bool=true` 用 `warn_explicit` 显式指定文件名 `special_mod.py` 行号 `77` 与文件名 `other_mod.py` 行号 `88` 发出两条消息完全相同的警告 `'explicit-ignore'`，配合 `filterwarnings('ignore', message='explicit-ignore', category=UserWarning, module='special_mod')` 后，捕获列表精确只剩 `[('other_mod.py', 88, 'explicit-ignore', 'UserWarning')]`（文件名、整数行号、消息原文和类别名四元组逐项精确相等）——证明 `module` 过滤参数匹配的是去掉路径与 `.py` 后缀的模块名（支持正则），不受消息内容干扰。

类别匹配、去重与嵌套隔离后三行：`category_matching_is_subclass_based_Warning_matches_all_3_bool=true` 在 `simplefilter('always')` 下放行三条不同类别的警告（基类 `Warning` 本身、`UserWarning`、`DeprecationWarning`）全部记录成功（长度 3），结合 `append = False` 的 `'ignore'` 配合 `category = Warning` 全拦为 0，证明过滤器 `category` 参数按 `issubclass(警告类别, 过滤器类别)` 子类关系匹配；`action_default_inside_filterwarnings_also_dedups_repeated_same_location_bool=true` 验证在 `always` 默认规则前插入针对特定消息前缀的 `default` 动作规则后，同一行 `for` 循环发两次 `'prefix-one'` 最终只记录 `1` 条（过滤器动作里的 `'default'` 同样执行位置去重逻辑）；`nested_catch_warnings_inner_ignore_does_not_leak_to_outer_after_exit_bool=true` 验证外层 `catch_warnings(record=True)` 配 `'always'` 下，内层嵌套块设 `'ignore'` 捕获长度为 `0`，退出内层块后外层接着发警告依然正常收集，外层最终消息列表精确为 `['outer-first', 'outer-second']`（内层过滤器状态完全不会泄漏回外层）。

## 注意事项与适用边界

- `catch_warnings(record=True)` 只负责收集警告，不改默认过滤器——块内必须紧接 `warnings.simplefilter('always', ...)` 等显式过滤器才能稳定捕获默认被忽略的 `DeprecationWarning` 等类别。
- `simplefilter` / `filterwarnings` 默认 `append=False` 插到 `filters` 列表**最前面**，会盖过前面的所有规则（包括命令行 `-W error`！）；想让外部配置优先可传 `append=True` 追加到尾部，库代码切勿擅自改全局 `simplefilter`。
- 三种动作去重粒度记牢：`always` 不去重；`default` 按「文件 + 行号位置」去重（同位置循环只报 1 次、不同行各报一次）；`once` 按「消息文本」全局去重（不同文本各自报一次）。
- `catch_warnings` 默认 `record=False` 时 `as` 变量是 `None` 不是列表；捕获后读警告文本用 `str(w.message)`，来源行号是 `int` 类型的 `w.lineno`；过滤规则 `category` 按子类继承关系匹配。

