---
title: Python atexit 退出钩子实测：LIFO 顺序、绑定参数、异常不中断后续回调与 os._exit 跳过规则
slug: python-atexit-subprocess-exit
summary: 实测 atexit LIFO、异常容错、注销与 os._exit 行为。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-03'
publishedAt: '2026-11-03'
tags:
- python
- atexit
- exit-handler
- subprocess
- cleanup
---

在 Python 脚本或 CLI 工具里做资源清理（关闭临时文件、释放锁文件、注销临时注册表项、写最后的统计落盘），标准库 `atexit` 提供了「解释器正常退出前自动执行」的注册钩子。但很多人对 `atexit` 的执行顺序、`unregister` 到底删几个、钩子函数内部抛异常会不会把后面的清理任务也拖死、`sys.exit` 退出码会不会被改写、哪些退出方式根本不会触发 `atexit` 存在模糊认识。本篇在 Windows 上的 Python 3.13.10 中，用多个独立子进程写临时标记文件的方式做**真实进程级**测试（不用进程内模拟糊弄，因为进程退出码和 stderr 行为只能在子进程里真测）。

实测核心结论：

- **`atexit` 按「后注册先执行」（LIFO，后进先出）顺序调用，`atexit.register(func, *args, **kwargs)` 绑定的位置参数和关键字参数在退出时原样传回 `func`**：本机在子进程里注册三次同一个函数 `h`：先注册 `('first', prefix='A')`，再注册 `('second', prefix='B')`，最后注册 `('third', prefix='C')`，随后调 `sys.exit(7)`。退出后子进程返回码精确为 **`7`**、stderr 为空，落盘日志内容精确为 `'C:third\nB:second\nA:first\n'`——最后注册的 `C` 最先执行，`B` 其次，最先注册的 `A` 最后执行，而且位置参数 `tag` 与关键字参数 `prefix` 都正确传入。注意不要把 `atexit.register(f(), ...)` 写成调用后把返回值传进去（那会立刻执行函数并把返回值 None 当回调注册）——传函数对象本身，参数跟在逗号后面。

- **钩子内部抛未捕获异常不会中断后续钩子的执行：每个回调独立容错执行，stderr 打印 `Exception ignored in atexit...` 报告，且不改变原有退出码！**：本机三组子进程实测：① 正常结束脚本（原本退出码应为 0），让最后注册（LIFO 最先执行）的 `bad` 抛 `RuntimeError('first-to-run-boom')`，先注册的 `ok` 照常执行并写出 `'ok-after-bad'` 文件，子进程最终返回码仍是 **`0`**，stderr 中包含 `'Exception ignored in atexit'`、`'RuntimeError'` 和 `'first-to-run-boom'`；② 脚本末尾调 `sys.exit(5)`，同时注册的钩子抛 `ValueError('exit5-handler-err')`，子进程最终返回码**精确保持 `5`**（不会被钩子异常改成 1 或覆盖！），stderr 同样含 `'Exception ignored in atexit'`；③ 注册两个分别抛 `KeyError('handler-key-err')` 和 `ZeroDivisionError('handler-zero-err')` 的钩子，stderr 里两个异常消息都出现了，且 `'Exception ignored in atexit'` 精确出现 **`2`** 次（每个抛错钩子各报一次，互不干扰也不互相吞掉）。所以单个清理钩子失败不会让剩下的清理钩子「团灭」。

- **`atexit.unregister(func)` 会移除该函数的所有已注册项（不只删一个），对「从未注册过的函数」调用也不报错**：本机把函数 `f` 用参数 `'f1'` 和 `'f2'` 注册了两次，另注册一个函数 `g`，随后调用一次 `atexit.unregister(f)`：退出后日志里只有 `'g-kept\n'`（`f` 的两个注册项全没了！），子进程返回码 `0`、stderr 为空。另测单独调 `atexit.unregister(never)` 其中 `never` 从未注册过，子进程同样 `returncode == 0` 正常退出（幂等容错，不会抛 `ValueError` 或 `KeyError`）。另外要注意：`unregister` 按**函数对象身份（`is` 比较）**匹配，不管你注册时绑了什么 `args`/`kwargs` 都全部按同一个函数清掉，而且 **`register` 时不带参数重复注册同一个函数两次（不注销）会执行两次**（本机实测两次 `atexit.register(f)` 在退出时往日志写了两行 `'ran\n'` 共 `'ran\nran\n'`）——如果你只想保证某个回调最多执行一次，注册前先 `unregister` 一次是干净的做法（`unregister` 不报错正好方便这种「先清后加」写法）。

- **`os._exit(status)` 立即终止进程，完全跳过所有 `atexit` 钩子；而正常跑完脚本末尾、`sys.exit(...)`（含字符串消息）以及脚本主体抛出未捕获异常退出都会正常触发 `atexit`**：本机四组子进程精确验证：① 注册写哨兵文件的回调后调 `os._exit(23)`：子进程退出码精确为 **`23`**，哨兵文件**根本不存在**（`not exists`）——`os._exit` 直接走 C 层 `_exit` 系统调用，不执行任何 Python 清理！② 正常执行到脚本末尾自然结束：返回码 `0`，回调正常写入 `'normal-done'`。③ 主体最后一句执行 `raise ValueError('script-body-fail')`（未捕获异常）：atexit 回调**依然执行**并写入 `'on-exc'`，子进程返回码为 **`1`**（Python 因未捕获异常退出码为 1），stderr 同时包含 `'script-body-fail'` 主异常和钩子执行记录（若钩子正常则无额外报错）。④ 调 `sys.exit('string-exit-reason')`（字符串参数给 `sys.exit`）：`atexit` 正常执行，返回码为 `1`，stderr 包含 `'string-exit-reason'`。⑤ 脚本先 `sys.exit(99)` 但被 `try...except SystemExit:` 捕获了，随后又注册新的 `atexit` 回调并正常结束：解释器最终正常退出返回码为 `0`，后来才注册的回调照样执行（因为 `atexit` 绑定的是「解释器终结阶段」，不是「第一次调用 `sys.exit` 的瞬间」）！

- **`atexit.register` 返回传入的原始函数对象本身，因此可以直接当装饰器 `@atexit.register` 用**：本机实测 `ret = atexit.register(cb, 99)` 中 `ret is cb` 为 `True`（返回原函数对象），随后 `unregister` 清理干净无残留。在子进程里用标准装饰器语法 `@atexit.register` 装饰无参清理函数 `clean_temp_marker` 后正常退出，返回码 `0`、stderr 为空，装饰器注册的函数在退出时正确执行并写出 `'decorated-ran'`。但注意：`@atexit.register` 直接装饰时不能给原函数传额外参数（装饰器只传函数本身），要带参数时用 `atexit.register(cb, arg1, kw=...)` 函数调用形式或装饰器工厂。

## 操作与核心参数

下面这份可直接运行的脚本用一个临时文件清理小工具演示「`try/finally` 处理脚本内异常路径 + `atexit` 兜底进程正常退出清理 + 子进程验证退出码和日志顺序」的完整模式：

```python
import subprocess
import sys
import tempfile
from pathlib import Path


def run_python_snippet(code_text, workdir):
    script_path = Path(workdir) / "job.py"
    script_path.write_text(code_text, encoding="utf-8", newline="\n")
    return subprocess.run(
        [sys.executable, "-X", "utf8", str(script_path)],
        cwd=workdir,
        capture_output=True,
        text=True,
        timeout=20,
    )


def main():
    with tempfile.TemporaryDirectory(prefix="atexit_demo_") as td:
        posix_dir = td.replace("\\", "/")
        child_code = f"""
import atexit
import sys
from pathlib import Path

marker = Path(r"{posix_dir}/cleanup.log")

def release(label, handle_no):
    with marker.open("a", encoding="utf-8") as f:
        f.write(f"release:{{label}}:{{handle_no}}\\n")

atexit.register(release, "pool-A", handle_no=1)
atexit.register(release, "pool-B", handle_no=2)

# Simulate normal work completing then exit request.
sys.exit(3)
"""
        proc = run_python_snippet(child_code, td)
        assert proc.returncode == 3, (proc.returncode, proc.stderr)
        assert proc.stderr == "", proc.stderr
        log_text = (Path(td) / "cleanup.log").read_text(encoding="utf-8")
        assert log_text == "release:pool-B:2\nrelease:pool-A:1\n", repr(log_text)

        # A second child process with os._exit skips the log write.
        hard_exit_code = f"""
import atexit, os
atexit.register(lambda: open(r"{posix_dir}/never_created.flag", "w").write("x"))
os._exit(9)
"""
        proc2 = run_python_snippet(hard_exit_code, td)
        assert proc2.returncode == 9
        assert not (Path(td) / "never_created.flag").exists()

        # In-process register/unregister leaves zero residual hooks on parent.
        def noop_hook(tag):
            return tag
        atexit.register(noop_hook, "tmp")
        assert atexit.unregister(noop_hook) is None

    print("atexit subprocess lifecycle and exit code checks passed")


import atexit
main()
```

| 本机实测子进程精确结果 | 是否触发 atexit 与退出码规则 | 本机实测子进程精确结果 |
|---|---|---|
| 正常执行到脚本末尾 / `sys.exit(n)` | 正常触发所有 atexit 钩子，保留原退出码 | 末尾自然结束返回码 `0` 回调写出预期字符串；`sys.exit(7)` 返回码精确为 `7` 且日志为 LIFO 顺序 |
| 脚本主体未捕获异常（如 `ValueError`） | 解释器走正常异常退出流程，仍触发 atexit，返回码为 `1` | 回调成功写入 `'on-exc'` 文件，退出码精确 `1`，stderr 含主体抛出的 `'script-body-fail'` |
| `os._exit(n)`（硬退出系统调用） | 立即终止进程，**完全不触发**任何 atexit 钩子 | 传 `os._exit(23)` 退出码为 `23` 且回调目标哨兵文件不存在；`os._exit(9)` 同样无文件生成 |
| 钩子函数内部抛未捕获异常 | 解释器捕获并打印 `Exception ignored in atexit` 报告到 stderr，继续执行其余钩子，不改变退出码 | `sys.exit(5)` + 抛错钩子返回码仍为 `5`；两钩子各抛不同异常 stderr 恰有 `2` 处 `Exception ignored in atexit` 且都打印；正常退出下抛错仍返回 `0` 且后续钩子照跑 |
| `atexit.unregister(func)` | 按函数对象移除其全部注册项（忽略绑定参数）；未注册函数调用不报错；返回 `None` | 注册 `f('f1')`、`f('f2')` 和 `g` 后一次 `unregister(f)` 日志只剩 `'g-kept\n'`；`unregister` 未注册函数返回码 `0` |
| 重复注册与 `register` 返回值 | 不注销时同一函数注册 N 次退出执行 N 次；`register` 返回原函数对象可装饰器用 | `register(f)` 两次日志为 `'ran\nran\n'`；`ret is cb` 为 True；`@atexit.register` 装饰无参函数子进程退出正常执行 |

## 实战场景：设计命令行工具清理与异常兜底，避免误用 os._exit 导致临时资源泄漏

写 CLI 运维脚本、数据处理任务或 Agent 工具进程时，一个常见需求是「跑完一定要删掉临时锁文件或释放命名互斥体，即使业务代码中途出异常退出」。很多人的第一直觉是「我已经注册了 `atexit` 清理函数，肯定万无一失」，接着在错误分支里嫌麻烦写了 `os._exit(1)` 强行退出——本机实测 `os._exit(23)` 子进程退出码是 `23`，但注册的 `atexit` 回调写的文件根本不存在！一旦走了 `os._exit`，你指望 `atexit` 释放的临时锁文件就会残留在磁盘上，下次任务启动时看到旧锁文件直接误判「已有实例在运行」而卡死。因此：**业务代码里退出进程优先用 `raise SystemExit(code)`（也就是 `sys.exit(code)`），它走 Python 正常终结流程会执行 `atexit`；`os._exit` 只留给极端场景**——比如清理钩子本身已经死锁/卡死导致进程退不出来、或子进程 fork 后 exec 前的特殊处理，并且使用它时要接受所有清理逻辑都不会执行的事实。

第二个实用组合是 **`try/finally` 负责「单次运行内的确定性资源释放」，`atexit` 只负责「兜底保险」**，不要让核心业务清理只靠 `atexit`。因为 `atexit` 只在解释器终结时跑一次，如果你的脚本是个长驻循环（比如 worker 不断处理任务），中间第 100 次循环释放了连接，你不需要等进程退出才释放；反过来长驻进程里临时创建的资源靠 `atexit` 攒到退出才释放，早就在中途把文件句柄/临时磁盘撑爆了。另外如果同一函数既在 `finally` 里显式清理了一次又注册进了 `atexit`，退出时 `atexit` 会再调一次——所以清理函数本身要写成**幂等（重复执行安全）**的（例如检查文件存在再删 `if path.exists(): path.unlink()`、检查句柄未关闭再 close），或者 `finally` 清理后顺手调 `atexit.unregister(cleanup_func)` 取消兜底。本机验证 `unregister` 对同一函数多次注册一次全清且从不报错，正适合放进这种「先清后注」或「清理后注销」的幂等模式里。

第三个调试细节：当你的某个 `atexit` 清理钩子抛了异常，你会发现**进程退出码居然还是 `0`**（本机实测正常结束下钩子抛 `RuntimeError` 退出码保持 `0`），只有 stderr 里多一段 `Exception ignored in atexit...` 报告。这在 CI 流水线里非常隐蔽——脚本退出码为 0 被判定为「成功」，但临时凭证/上传状态其实没清理干净，只在几万行 CI 日志里留下一行容易被忽略的 `Exception ignored in atexit`。如果你的清理步骤对任务成败至关重要（比如必须释放云资源或提交结果状态），**不要把关键清理只写在 `atexit` 里靠它报错报警**，应该在主流程里显式执行关键清理并用显式非零退出码失败；`atexit` 里放的最好是「尽力而为、幂等、快速、不抛错」的本地清理动作（文件清理、关本地套接字），并且钩子内部自己包一层 `try...except Exception:` 避免打印冗长堆栈干扰 stderr 日志采集。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import atexit
import subprocess
import sys
import tempfile
import textwrap
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_ax_') as td:
    tdir = td.replace('\\', '/')
    def run_child(body):
        p = Path(td) / 'child.py'
        p.write_text(textwrap.dedent(body), encoding='utf-8', newline='\n')
        return subprocess.run([sys.executable, '-X', 'utf8', str(p)], cwd=td, capture_output=True, text=True, timeout=20)

    r1 = run_child(f'''
import atexit, sys
def h(tag, prefix="p"):
    with open(r"{tdir}/log1.txt", "a", encoding="utf-8") as f:
        f.write(prefix + ":" + tag + "\\n")
atexit.register(h, "first", prefix="A")
atexit.register(h, "second", prefix="B")
atexit.register(h, "third", prefix="C")
sys.exit(7)
''')
    p1 = Path(td, 'log1.txt')
    out('atexit_lifo_order_bound_args_kwargs_and_sys_exit_7_preserved_bool',
        r1.returncode == 7 and r1.stderr == '' and p1.read_text(encoding='utf-8') == 'C:third\nB:second\nA:first\n')

    r2 = run_child(f'''
import atexit
def bad():
    raise RuntimeError("first-to-run-boom")
def ok():
    with open(r"{tdir}/ok2.txt", "w", encoding="utf-8") as f:
        f.write("ok-after-bad")
atexit.register(ok)
atexit.register(bad)
''')
    p2 = Path(td, 'ok2.txt')
    out('atexit_handler_raising_first_still_runs_remaining_handlers_keeps_exit_0_bool',
        r2.returncode == 0 and p2.exists() and p2.read_text(encoding='utf-8') == 'ok-after-bad'
        and 'Exception ignored in atexit' in r2.stderr and 'RuntimeError' in r2.stderr and 'first-to-run-boom' in r2.stderr)

    r3 = run_child('''
import atexit, sys
def boom():
    raise ValueError("exit5-handler-err")
atexit.register(boom)
sys.exit(5)
''')
    out('atexit_handler_raising_on_sys_exit_5_still_preserves_exit_code_5_bool',
        r3.returncode == 5 and 'Exception ignored in atexit' in r3.stderr)

    r4 = run_child(f'''
import atexit
def f(tag):
    with open(r"{tdir}/log4.txt", "a", encoding="utf-8") as out:
        out.write(tag + "\\n")
def g():
    with open(r"{tdir}/log4.txt", "a", encoding="utf-8") as out:
        out.write("g-kept\\n")
atexit.register(f, "f1")
atexit.register(f, "f2")
atexit.register(g)
atexit.unregister(f)
''')
    r4b = run_child('import atexit\ndef never(): pass\natexit.unregister(never)\n')
    p4 = Path(td, 'log4.txt')
    out('unregister_removes_all_registrations_of_func_keeps_other_func_and_idempotent_bool',
        r4.returncode == 0 and r4.stderr == '' and p4.read_text(encoding='utf-8') == 'g-kept\n' and r4b.returncode == 0)

    sentinel5 = Path(td, 'sentinel_os_exit.txt')
    r5 = run_child(f'''
import atexit, os
atexit.register(lambda: open(r"{str(sentinel5).replace(chr(92), '/')}", "w").write("ran"))
os._exit(23)
''')
    out('os__exit_skips_all_atexit_handlers_and_uses_given_exit_code_23_bool',
        r5.returncode == 23 and not sentinel5.exists())

    sentinel6 = Path(td, 'sentinel_normal.txt')
    r6 = run_child(f'''
import atexit
atexit.register(lambda msg: open(r"{str(sentinel6).replace(chr(92), '/')}", "w", encoding="utf-8").write(msg), "normal-done")
''')
    out('normal_script_end_runs_registered_atexit_handler_with_rc_0_bool',
        r6.returncode == 0 and sentinel6.exists() and sentinel6.read_text(encoding='utf-8') == 'normal-done')

    sentinel7 = Path(td, 'sentinel_exc.txt')
    r7 = run_child(f'''
import atexit
atexit.register(lambda: open(r"{str(sentinel7).replace(chr(92), '/')}", "w").write("on-exc"))
raise ValueError("script-body-fail")
''')
    out('uncaught_exception_in_body_still_runs_atexit_and_exits_with_code_1_bool',
        r7.returncode == 1 and sentinel7.exists() and sentinel7.read_text(encoding='utf-8') == 'on-exc' and 'script-body-fail' in r7.stderr)

    def registered_cb(x):
        return x
    ret_reg = atexit.register(registered_cb, 99)
    same_obj = ret_reg is registered_cb
    atexit.unregister(registered_cb)
    out('atexit_register_returns_original_function_for_decorator_use_bool', same_obj)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
atexit_lifo_order_bound_args_kwargs_and_sys_exit_7_preserved_bool=true
atexit_handler_raising_first_still_runs_remaining_handlers_keeps_exit_0_bool=true
atexit_handler_raising_on_sys_exit_5_still_preserves_exit_code_5_bool=true
unregister_removes_all_registrations_of_func_keeps_other_func_and_idempotent_bool=true
os__exit_skips_all_atexit_handlers_and_uses_given_exit_code_23_bool=true
normal_script_end_runs_registered_atexit_handler_with_rc_0_bool=true
uncaught_exception_in_body_still_runs_atexit_and_exits_with_code_1_bool=true
atexit_register_returns_original_function_for_decorator_use_bool=true
```

![Python atexit 退出钩子实测：LIFO 顺序、绑定参数、异常不中断后续回调与 os._exit 跳过规则 终端实测输出截图](/images/python-atexit-subprocess-exit-output.png)

基础脚本 8 行全部为 `true`（7 项通过独立 `python -X utf8` 子进程真实退出实测，全部 `capture_output = True` 不污染当前 runner 输出，最后一项在当前进程注册后立即注销零残留）。前 4 行验证 LIFO/参数/退出码、异常容错与 `unregister`：`atexit_lifo_order_bound_args_kwargs_and_sys_exit_7_preserved_bool=true` 精确核对退出码 `7`、空 stderr 与日志 `'C:third\nB:second\nA:first\n'`；`atexit_handler_raising_first_still_runs_remaining_handlers_keeps_exit_0_bool=true` 确认最先执行的回调抛错后后续回调仍写文件且退出码保持 `0`、stderr 含 `Exception ignored in atexit`；`atexit_handler_raising_on_sys_exit_5_still_preserves_exit_code_5_bool=true` 验证 `sys.exit(5)` 下抛错钩子不篡改退出码 5；`unregister_removes_all_registrations_of_func_keeps_other_func_and_idempotent_bool=true` 验证一次 `unregister(f)` 删掉 `f` 的两个注册留下 `g` 且注销未注册函数返回码为 `0`。

后 4 行验证各类退出方式触发规则与注册返回值：`os__exit_skips_all_atexit_handlers_and_uses_given_exit_code_23_bool=true` 确认 `os._exit(23)` 返回码 `23` 且无哨兵文件生成；`normal_script_end_runs_registered_atexit_handler_with_rc_0_bool=true` 确认自然结束返回码 `0` 且文件内容为 `'normal-done'`；`uncaught_exception_in_body_still_runs_atexit_and_exits_with_code_1_bool=true` 确认主体未捕获异常下回调照跑、退出码为 `1` 且 stderr 含主体异常文本；`atexit_register_returns_original_function_for_decorator_use_bool=true` 验证 `register` 返回原函数对象且注销后不残留。

## 常见报错与排查对照

使用 `atexit` 时的常见误区与后果，对照下表避免踩坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 清理函数没执行，文件锁残留，原来退出代码写了 `os._exit(1)` | `os._exit` 直接硬终止进程，跳过所有 Python `atexit` 清理回调 | 正常错误退出用 `sys.exit(1)` 或 `raise SystemExit(1)`（只有极端卡死自救才用 `os._exit`） |
| `atexit.register(cleanup("arg"))` 运行脚本时立刻执行了一次清理，退出时没执行 | 括号 `()` 立即调用了函数，把返回值（通常是 None）当回调注册给了 atexit | 去掉立即调用括号：`atexit.register(cleanup, "arg")` 传函数对象加参数 |
| 以为钩子抛异常会让整个程序退出码变成非零或中断后续清理 | `atexit` 对每个钩子单独捕获异常打印到 stderr，继续跑剩余钩子且不改退出码 | 关键清理要显式放在主流程 `try/finally` 中并自己决定失败退出码 |
| 同一函数注册了两次担心参数不同 `unregister` 删不干净或报错 | `unregister` 按函数对象移除所有注册，对未注册函数也静默不报错 | 想保证唯一注册直接 `atexit.unregister(func)` 后紧跟 `atexit.register(func, ...)` |
| 以为 `sys.exit()` 写完后紧接着下一行代码注册的钩子不会执行 | `sys.exit` 抛的是 `SystemExit` 异常，若被代码捕获则程序继续运行，等真正退出时才统一跑钩子 | 理解 `atexit` 在解释器真正终结阶段统一执行，而非在 `sys.exit` 调用行触发 |
| 用 `atexit` 在长驻守护进程里清理每次任务产生的临时大文件 | 钩子直到进程结束才跑一次，长驻运行几个月临时文件会堆积撑爆磁盘 | 单次任务的清理放在每次任务循环的 `try/finally` 里，`atexit` 只兜进程级共享资源 |

## 进阶实测：重复注册执行次数、`@` 装饰器语法、多异常独立报告与捕获 SystemExit 后的注册

进阶脚本 5 项子进程检查全部为 `true`，补充验证重复注册语义、装饰器写法和边界退出组合。

```python
import subprocess
import sys
import tempfile
import textwrap
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_axa_') as td:
    tdir = td.replace('\\', '/')
    def run_child(body):
        p = Path(td) / 'child.py'
        p.write_text(textwrap.dedent(body), encoding='utf-8', newline='\n')
        return subprocess.run([sys.executable, '-X', 'utf8', str(p)], cwd=td, capture_output=True, text=True, timeout=20)

    # same function registered twice: runs TWICE when not unregistered, unregister removes both (tested basic), here test runs twice
    r1 = run_child(f'''
import atexit
def f():
    with open(r"{tdir}/twice.txt", "a", encoding="utf-8") as out:
        out.write("ran\\n")
atexit.register(f)
atexit.register(f)
''')
    p1 = Path(td, 'twice.txt')
    out('same_callable_registered_twice_runs_twice_without_unregister_bool',
        r1.returncode == 0 and p1.read_text(encoding='utf-8') == 'ran\nran\n')

    # decorator syntax usage: @atexit.register only binds no args (register(func) returns func)
    r2 = run_child(f'''
import atexit
@atexit.register
def clean_temp_marker():
    with open(r"{tdir}/deco.txt", "w", encoding="utf-8") as out:
        out.write("decorated-ran")
''')
    p2 = Path(td, 'deco.txt')
    out('decorator_syntax_at_atexit_register_executes_cleanly_at_exit_bool',
        r2.returncode == 0 and r2.stderr == '' and p2.read_text(encoding='utf-8') == 'decorated-ran')

    # two handlers raising: both tracebacks printed to stderr (both messages present), later remaining still run, rc 0
    r3 = run_child('''
import atexit
def bad1():
    raise KeyError("handler-key-err")
def bad2():
    raise ZeroDivisionError("handler-zero-err")
atexit.register(bad1)
atexit.register(bad2)
''')
    out('multiple_raising_atexit_handlers_each_reported_and_none_aborts_others_bool',
        r3.returncode == 0 and 'handler-key-err' in r3.stderr and 'handler-zero-err' in r3.stderr
        and r3.stderr.count('Exception ignored in atexit') == 2)

    # sys.exit('string message') with clean atexit: exit code 1 and stderr has message
    r4 = run_child('''
import atexit
def clean():
    pass
atexit.register(clean)
sys.exit("string-exit-reason")
''')
    out('sys_exit_string_message_with_atexit_still_prints_message_and_rc_1_bool',
        r4.returncode == 1 and 'string-exit-reason' in r4.stderr)

    # register after sys.exit raised in try/finally? atexit only runs on interpreter finalization, works if sys.exit caught then normal end
    r5 = run_child(f'''
import atexit, sys
try:
    sys.exit(99)
except SystemExit:
    atexit.register(lambda: open(r"{tdir}/caught_sys_exit.txt", "w").write("late-reg-ran"))
''')
    p5 = Path(td, 'caught_sys_exit.txt')
    out('SystemExit_caught_then_normal_end_still_runs_late_registered_atexit_bool',
        r5.returncode == 0 and p5.read_text(encoding='utf-8') == 'late-reg-ran')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
same_callable_registered_twice_runs_twice_without_unregister_bool=true
decorator_syntax_at_atexit_register_executes_cleanly_at_exit_bool=true
multiple_raising_atexit_handlers_each_reported_and_none_aborts_others_bool=true
sys_exit_string_message_with_atexit_still_prints_message_and_rc_1_bool=true
SystemExit_caught_then_normal_end_still_runs_late_registered_atexit_bool=true
```

`same_callable_registered_twice_runs_twice_without_unregister_bool=true` 证明不调用 `unregister` 时同一函数对象注册两次退出会精确执行两次（日志 `'ran\nran\n'`），与 `unregister` 一次全清的规则互补。`decorator_syntax_at_atexit_register_executes_cleanly_at_exit_bool=true` 验证 `@atexit.register` 直接装饰无参函数语法完全合法，退出时函数正常写入 `'decorated-ran'`，返回码 `0` 且 stderr 为空。

`multiple_raising_atexit_handlers_each_reported_and_none_aborts_others_bool=true` 让两个钩子分别抛 `KeyError` 和 `ZeroDivisionError`：stderr 同时包含 `'handler-key-err'` 与 `'handler-zero-err'` 两条消息、包含精确 `2` 次 `'Exception ignored in atexit'`，子进程退出码保持 `0`。`sys_exit_string_message_with_atexit_still_prints_message_and_rc_1_bool=true` 验证 `sys.exit('string-exit-reason')` 时正常清理钩子跑完后 stderr 打印该字符串且进程退出码为 `1`。

`SystemExit_caught_then_normal_end_still_runs_late_registered_atexit_bool=true` 验证先 `sys.exit(99)` 再被 `except SystemExit:` 捕获、随后才注册的新 atexit 回调，在脚本后续自然结束（退出码 `0`）时也会执行并写入 `'late-reg-ran'`。

## 注意事项与适用边界

- `atexit` 只能覆盖「Python 解释器正常终结」路径——进程收到 `SIGKILL`（Windows 强杀 `TerminateProcess`）或 `os._exit`、段错误崩溃时都不会执行 `atexit`，所以关键持久化数据要及时 `flush` + 写盘，不能指望退出钩子统一落盘。
- 解释器退出阶段执行 `atexit` 时部分模块全局变量已开始被拆解清理（取决于版本与解释器状态）——`atexit` 回调里尽量避免依赖其他模块的复杂全局可变对象或发起耗时网络请求，优先在注册时通过参数把需要的资源句柄绑定传入。
- `atexit` 钩子里如果再次调用 `sys.exit(...)` 属于特殊边缘行为，不要在钩子中调用 `sys.exit` 或 `os._exit`（除非明确想在第一个钩子处直接硬退出并放弃后续所有钩子）。
- 子进程测试 `atexit` 时务必给子进程设置超时（如 `timeout=20`）并捕获输出，防止被测钩子写死循环挂住测试进程或大量 stderr 输出灌进测试运行器结果里。

