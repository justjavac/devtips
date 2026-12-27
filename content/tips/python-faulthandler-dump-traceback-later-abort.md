---
title: faulthandler 在 Windows 定时转储与崩溃栈抓取安全边界实测
slug: python-faulthandler-dump-traceback-later-abort
summary: Windows 无信号注册接口，定时器与 enable 独立，崩溃演示须放子进程。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-14'
publishedAt: '2026-09-14'
tags:
- python
- faulthandler
- debugging
- windows
---

排查 Python 进程卡死、原生扩展崩溃或死循环无响应时，普通异常栈和日志往往拿不到现场，标准库 `faulthandler` 的价值就是在解释器即将崩溃或指定超时到达时，用底层 C 代码直接向文件描述符写出各线程调用栈，但它在 Windows 上的接口边界和不少跨平台教程写得很不一样。

最首先要纠正的是信号注册接口的可用性。在 Unix 教程里常见的 `faulthandler.register` 与 `faulthandler.unregister` 依赖信号机制，本次在 Windows 的 Python 3.13.10 实测这两个属性根本不存在，`hasattr` 均为 False，强行调用会立即抛 `AttributeError`。Windows 上公开的非下划线名称只有六个函数，跨平台脚本照搬 Unix 写法而不做判断，程序在启动阶段就会直接报错退出。

第二个易混点是 `is_enabled` 与定时器。实测开启 `dump_traceback_later` 后，`is_enabled()` 仍为 False；反过来 `enable` 开启时，取消定时器也不改变它。`is_enabled` 只反映致命错误钩子开关，不看定时器。同步 `dump_traceback` 用 `all_threads` 取假值 首行是 `Stack`，定时首行是 `Timeout`，崩溃首行则是 `Fatal Python error`。

第三是隔离与真实描述符。`faulthandler` 在 C 层直写 fd，传 `io.StringIO` 只抛含 `fileno` 的 `io.UnsupportedOperation`。`os.abort()` 和定时 `exit` 参数开启 都会杀掉进程，本机实测退出码分别为 3 和 1。致命演示必须放进独立子进程捕获收集，外层主进程只做安全的同步快照、短定时与取消，才能拿到真实证据又保持自身 stderr 为空、退出码 0。

## 操作与核心参数

下面代码在外层临时文件描述符上安全演示同步 `Stack` 转储与非退出定时转储，再把默认 `enable` 后 `os.abort` 以及定时 `exit` 参数开启 两种致命场景分别放进子进程执行，外层只打印布尔核对结果与退出码，全程不污染自身 stderr。

```python
import faulthandler, os, subprocess, sys, tempfile, time
from pathlib import Path

def busy_target(fd):
    faulthandler.dump_traceback_later(0.05, file=fd, exit=False)
    end = time.monotonic() + 0.2
    while time.monotonic() < end:
        pass

faulthandler.disable()
try:
    with tempfile.TemporaryDirectory() as td:
        p1 = Path(td) / 'sync.txt'
        fd = os.open(str(p1), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        try:
            faulthandler.dump_traceback(file=fd, all_threads=False)
        finally:
            os.close(fd)
        t1 = p1.read_text(encoding='utf-8')
        print('sync_stack_header=' + str(t1.startswith('Stack (most recent call first):')).lower())
        p2 = Path(td) / 'timer.txt'
        fd2 = os.open(str(p2), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        try:
            busy_target(fd2)
        finally:
            faulthandler.cancel_dump_traceback_later()
            os.close(fd2)
        ok_t = ('busy_target' in p2.read_text(encoding='utf-8')) and (not faulthandler.is_enabled())
        print('timer_writes_without_is_enabled=' + str(ok_t).lower())
        ca = Path(td, 'ca.py')
        ca.write_text('import faulthandler, os\ndef boom():\n    os.abort()\nfaulthandler.enable()\nboom()\n', encoding='utf-8')
        ra = subprocess.run([sys.executable, '-X', 'utf8', str(ca)], cwd=td, capture_output=True, timeout=10)
        print('child_abort_rc=' + str(ra.returncode))
        ok_ab = ra.stdout == b'' and b'Current thread' in ra.stderr and b'boom' in ra.stderr
        print('child_abort_stderr_captured=' + str(ok_ab).lower())
        ce = Path(td, 'ce.py')
        ce.write_text('import faulthandler, sys, time\nf = open(sys.argv[1], "wb")\nfaulthandler.dump_traceback_later(0.1, exit=True, file=f.fileno())\nwhile True:\n    time.sleep(0.05)\n', encoding='utf-8')
        tp = Path(td) / 'exit_trace.txt'
        re_ = subprocess.run([sys.executable, '-X', 'utf8', str(ce), str(tp)], cwd=td, capture_output=True, timeout=10)
        tex = tp.read_text(encoding='utf-8')
        ok_ex = re_.returncode == 1 and re_.stderr == b'' and tex.startswith('Timeout') and 'File "' in tex
        print('timer_exit_file_trace_clean=' + str(ok_ex).lower())
    print('windows_register_absent=' + str(not hasattr(faulthandler, 'register')).lower())
finally:
    faulthandler.cancel_dump_traceback_later()
    faulthandler.disable()
```

| 本机实测边界 | 作用与默认值 | 本机实测边界 |
|---|---|---|
| `faulthandler.enable(file, all_threads)` | 注册致命错误时的栈转储钩子，默认写标准错误对应的文件描述符 | `is_enabled` 随之为真；可传真实文件描述符整数 `fileno()`，不能传文本流对象 |
| `faulthandler.disable()` 与 `is_enabled()` | 关闭致命错误转储钩子并查询钩子当前是否处于开启状态 | Python 3.13.10 实测 `disable` 返回布尔真值，`is_enabled` 只看钩子不反映定时器状态 |
| `faulthandler.dump_traceback(file, all_threads)` | 立即同步把当前或全部线程调用栈写入指定文件描述符 | 不会终止进程也不抛正常异常；`all_threads` 取假值 首行为 `Stack` 开头而非 `Current thread` |
| `faulthandler.dump_traceback_later` 超时参数 | 启动看门狗线程，到达指定秒数后自动转储一次或按周期重复转储 | 定时器运行与触发期间 `is_enabled()` 仍为 False，转储首行以 `Timeout` 开头 |
| `exit` 参数与 `repeat` 参数 | `exit` 控制转储后是否退出进程，默认 False；`repeat` 控制是否重复触发，默认 False | `exit` 参数开启 触发时子进程退出码实测为 1，即使存在睡眠中的后台非守护线程也会终止全部线程 |
| `faulthandler.cancel_dump_traceback_later()` | 取消当前已调度的超时转储定时器并等待看门狗收尾 | 没有活动定时器时调用也安全不报错，连续重复调用幂等，且不影响 `enable` 开关状态 |
| `file` 参数与底层真实文件描述符要求 | 接收整数文件描述符或提供整数 `fileno()` 的对象，默认是标准错误流 | 直接传 `io.StringIO` 会抛 `io.UnsupportedOperation` 含 `fileno` |

## 排查服务卡死与原生扩展崩溃现场

设想一个跑在 Windows 上的 Python 数据处理服务，调用了第三方 C 扩展做解析，现场偶发两种故障：一种是进程突然消失，只在系统日志里留下应用错误，没有任何 Python traceback；另一种是进程还在，但主逻辑长时间卡住不推进，看日志不知道停在哪一层调用。很多工程师的第一反应是在代码里到处加 `try/except Exception` 打印日志，这两种故障恰恰都抓不到：原生崩溃或 `os.abort` 走的是 C 层终止路径，不会构造 Python 异常对象也不会执行 `finally`，而无限忙等或底层阻塞根本到不了异常分支。引入 `faulthandler` 正是为了在解释器外层 C 层面保留一份可落盘的调用栈证据，弥补 Python 异常机制的覆盖盲区。

针对卡死场景，可以在服务启动早期或任务进入关键等待前调用 `faulthandler.dump_traceback_later`，把超时秒数设为略大于正常最长任务耗时的值，并传入一个提前用二进制模式打开的日志文件对应的 `fileno()`。为了避免单次抖动刷出大量重复栈，正常做法是在任务正常结束时立刻调用 `cancel_dump_traceback_later` 取消。实测证明取消函数没有定时器时也安全幂等，而且取消只撤掉看门狗定时器，不会动 `enable` 的状态。如果希望每隔一段时间持续看到卡死时的栈推进情况，可以把 `repeat` 打开，本机实测间隔 0.04 秒、忙等 0.2 秒能稳定落下至少两段独立的 `Timeout` 区块，足够判断卡死线程是一直停在某一行还是在缓慢往前推进。

针对崩溃场景，则需要同时组合 `enable` 和子进程隔离思想。服务进程自身在启动时把 `enable` 配上专用日志文件的 `fileno()`，并保证文件句柄生命周期足够长，一旦 C 层崩溃，转储会直接写入这个文件描述符而不是依赖可能已经损坏或未刷新的 Python 标准错误缓冲；本机实测子进程默认 `enable` 再 `os.abort` 时退出码为 3，标准错误里能拿到 `Current thread` 和崩溃函数名，而改用文件描述符方式后子进程标准错误字节数精确为 0，所有内容都完整落进指定文件。如果你在 CI 或本地测试里要自动验证这套配置真的生效，千万不要让测试运行器主进程自己去 `os.abort`，一定要用 `subprocess.run` 配合 `capture_output` 捕获 和合理的 `timeout` 参数启动子 Python 去执行崩溃脚本，外层只读取退出码、输出字节数和转储文件文本来断言，测试结束后临时目录统一清理，既验证了真实崩溃链路，又保证测试报告进程本身干干净净返回 0。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import faulthandler
import io
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path


def run_child(td, name, code, args=()):
    script = Path(td) / (name + '.py')
    script.write_text(code, encoding='utf-8', newline='\n')
    cmd = [sys.executable, '-X', 'utf8', str(script)] + [str(a) for a in args]
    return subprocess.run(cmd, cwd=td, capture_output=True, timeout=10)


def fh_sync_target(fd_):
    return faulthandler.dump_traceback(file=fd_, all_threads=False)


def fh_main_caller_dump(fd_):
    faulthandler.dump_traceback(file=fd_, all_threads=True)


def fh_bg_marker_fn(ev_ready, ev_stop):
    ev_ready.set()
    ev_stop.wait(5)


def fh_timer_busy_target(fd):
    faulthandler.dump_traceback_later(0.05, file=fd, exit=False)
    during = faulthandler.is_enabled()
    deadline = time.monotonic() + 0.25
    while time.monotonic() < deadline:
        pass
    return during


def fh_cancel_wait():
    deadline = time.monotonic() + 0.2
    while time.monotonic() < deadline:
        pass


def check_public_six_functions_no_register():
    try:
        names = sorted(n for n in dir(faulthandler) if not n.startswith('_'))
        expected = ['cancel_dump_traceback_later', 'disable', 'dump_traceback', 'dump_traceback_later', 'enable', 'is_enabled']
        return names == expected and not hasattr(faulthandler, 'register') and not hasattr(faulthandler, 'unregister')
    except Exception:
        return False


def check_register_unregister_attribute_error():
    reg_err = False
    unreg_err = False
    try:
        faulthandler.register(signal.SIGSEGV)
    except AttributeError:
        reg_err = True
    try:
        faulthandler.unregister(signal.SIGSEGV)
    except AttributeError:
        unreg_err = True
    return reg_err and unreg_err and not faulthandler.is_enabled()


def check_enable_real_fd_toggle():
    faulthandler.disable()
    with tempfile.TemporaryDirectory() as td:
        fd = os.open(str(Path(td) / 'st.txt'), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        try:
            before = faulthandler.is_enabled()
            faulthandler.enable(file=fd)
            during = faulthandler.is_enabled()
            faulthandler.disable()
            after = faulthandler.is_enabled()
            return (not before) and during and (not after) and fd >= 0
        finally:
            faulthandler.disable()
            os.close(fd)


def check_stringio_unsupported_fileno():
    ok_en = False
    ok_dump = False
    try:
        faulthandler.enable(file=io.StringIO())
    except io.UnsupportedOperation as e:
        ok_en = isinstance(e, io.UnsupportedOperation) and 'fileno' in str(e)
    try:
        faulthandler.dump_traceback(file=io.StringIO())
    except io.UnsupportedOperation as e:
        ok_dump = isinstance(e, io.UnsupportedOperation) and 'fileno' in str(e)
    return ok_en and ok_dump and not faulthandler.is_enabled()


def check_sync_dump_false_stack_header():
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 'd1.txt'
        fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        try:
            ret = fh_sync_target(fd)
        finally:
            os.close(fd)
        txt = p.read_text(encoding='utf-8')
        lines = txt.splitlines()
        return (
            ret is None
            and len(lines) > 1
            and lines[0] == 'Stack (most recent call first):'
            and not any(ln.startswith('Current thread') for ln in lines)
            and 'fh_sync_target' in txt
            and 'File "' in txt
        )


def check_sync_dump_true_all_threads():
    ev_ready = threading.Event()
    ev_stop = threading.Event()
    th = threading.Thread(target=fh_bg_marker_fn, args=(ev_ready, ev_stop))
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 'd2.txt'
        th.start()
        fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        try:
            ready = ev_ready.wait(2)
            faulthandler.dump_traceback(file=fd, all_threads=True)
        finally:
            ev_stop.set()
            th.join(5)
            os.close(fd)
        txt = p.read_text(encoding='utf-8')
        lines = txt.splitlines()
        return (
            ready
            and not th.is_alive()
            and 'fh_bg_marker_fn' in txt
            and 'Current thread' in txt
            and any(ln.startswith('Current thread') for ln in lines)
            and 'File "' in txt
        )


def check_timer_writes_and_is_enabled_false():
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 't1.txt'
        fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        try:
            during_enabled = fh_timer_busy_target(fd)
        finally:
            faulthandler.cancel_dump_traceback_later()
            os.close(fd)
        txt = p.read_text(encoding='utf-8')
        first = txt.splitlines()[0] if txt.splitlines() else ''
        return (
            (not during_enabled)
            and (not faulthandler.is_enabled())
            and first.startswith('Timeout (')
            and 'fh_timer_busy_target' in txt
            and 'File "' in txt
        )


def check_timer_cancel_twice_no_write():
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 'c1.txt'
        fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        try:
            faulthandler.dump_traceback_later(0.08, file=fd, exit=False)
            r1 = faulthandler.cancel_dump_traceback_later()
            r2 = faulthandler.cancel_dump_traceback_later()
            fh_cancel_wait()
        finally:
            faulthandler.cancel_dump_traceback_later()
            os.close(fd)
        return r1 is None and r2 is None and p.stat().st_size == 0 and not faulthandler.is_enabled()


def check_child_abort_default_stderr():
    code = 'import faulthandler, os\ndef crash_fn():\n    os.abort()\nfaulthandler.enable()\ncrash_fn()\n'
    with tempfile.TemporaryDirectory() as td:
        r = run_child(td, 'ca', code)
        return (
            r.returncode == 3
            and r.stdout == b''
            and len(r.stderr) > 0
            and b'Current thread' in r.stderr
            and b'crash_fn' in r.stderr
            and b'Fatal Python error' in r.stderr
            and b'File "' in r.stderr
        )


def check_child_abort_fd_file_trace():
    code = (
        'import faulthandler, os, sys\n'
        'f = open(sys.argv[1], "wb")\n'
        'faulthandler.enable(file=f.fileno())\n'
        'def crash_file_fn():\n'
        '    os.abort()\n'
        'crash_file_fn()\n'
    )
    with tempfile.TemporaryDirectory() as td:
        tp = Path(td) / 'trace.txt'
        r = run_child(td, 'cb', code, [tp])
        txt = tp.read_text(encoding='utf-8') if tp.exists() else ''
        return (
            r.returncode != 0
            and r.returncode == 3
            and r.stderr == b''
            and r.stdout == b''
            and txt.startswith('Fatal Python error')
            and 'Current thread' in txt
            and 'crash_file_fn' in txt
            and 'File "' in txt
        )


def main():
    faulthandler.cancel_dump_traceback_later()
    faulthandler.disable()
    try:
        checks = [
            ('basic_public_six_functions_no_register', check_public_six_functions_no_register),
            ('basic_register_call_attribute_error', check_register_unregister_attribute_error),
            ('basic_enable_real_fd_toggle', check_enable_real_fd_toggle),
            ('basic_stringio_unsupported_fileno', check_stringio_unsupported_fileno),
            ('basic_sync_dump_false_stack_header', check_sync_dump_false_stack_header),
            ('basic_sync_dump_true_all_threads', check_sync_dump_true_all_threads),
            ('basic_timer_writes_is_enabled_false', check_timer_writes_and_is_enabled_false),
            ('basic_timer_cancel_twice_idempotent', check_timer_cancel_twice_no_write),
            ('basic_child_abort_default_stderr', check_child_abort_default_stderr),
            ('basic_child_abort_fd_file_trace', check_child_abort_fd_file_trace),
        ]
        results = [(name, bool(fn())) for name, fn in checks]
        assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
        for k, _ in results:
            print(f'{k}=true')
    finally:
        faulthandler.cancel_dump_traceback_later()
        faulthandler.disable()


if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
basic_public_six_functions_no_register=true
basic_register_call_attribute_error=true
basic_enable_real_fd_toggle=true
basic_stringio_unsupported_fileno=true
basic_sync_dump_false_stack_header=true
basic_sync_dump_true_all_threads=true
basic_timer_writes_is_enabled_false=true
basic_timer_cancel_twice_idempotent=true
basic_child_abort_default_stderr=true
basic_child_abort_fd_file_trace=true
```

![faulthandler 在 Windows 定时转储与崩溃栈抓取安全边界实测 终端实测输出截图](/images/python-faulthandler-dump-traceback-later-abort-output.png)

先看 Windows 平台接口边界、调用异常与启用开关的前三组验证。`basic_public_six_functions_no_register=true` 列出模块全部非下划线名称并排序，精确等于取消定时、关闭、同步转储、定时转储、启用、状态查询这六个函数，同时确认 `register` 和 `unregister` 两个属性都不存在。`basic_register_call_attribute_error=true` 进一步把这两个不存在的接口放进 `try` 里直接调用，两次调用都如预期被 `AttributeError` 捕获，且调用失败后 `is_enabled` 仍为 False，证明平台缺失不是参数传错而是 API 本身未导出。`basic_enable_real_fd_toggle=true` 在真实文件描述符上走状态闭环：先显式 `disable` 归零初始状态，`enable` 指定 `file` 传描述符 后 `is_enabled` 变为 True，再 `disable` 后恢复 False，全程只在 `finally` 里关闭文件描述符，没有任何句柄泄漏。

第四、五组验证文件描述符的硬要求和单线程同步快照格式。`basic_stringio_unsupported_fileno=true` 把 `io.StringIO()` 分别传给 `enable` 的 `file` 参数和 `dump_traceback` 的 `file` 参数，两次都抛出 `io.UnsupportedOperation`，异常消息里含有 `fileno`，失败后启用状态保持 False。原因在 C 实现上很清楚：faulthandler 要在信号或看门狗上下文里直接用整数 fd 调系统写操作，不能依赖 Python 层的编码器与缓冲对象。`basic_sync_dump_false_stack_header=true` 在标记函数里调用 `dump_traceback` 并传 `all_threads` 取假值，返回值是 `None`，文件第一行精确等于 `Stack (most recent call first):`，没有任何以 `Current thread` 开头的行，但包含标记函数名和 `File "` 帧信息。这说明单线程同步快照用的是普通 `Stack` 标题，把首行误断言成 `Current thread` 会直接误判。

第六到第八组覆盖多线程全量转储与定时器两个核心性质。`basic_sync_dump_true_all_threads=true` 启动一个阻塞在事件等待上的后台线程后执行 `all_threads` 取真值 同步转储，文件里同时出现后台工作函数名、主线程调用函数名、`File "` 行以及以 `Current thread` 开头的标题行。这里有个实测细节：当后台线程也存在时，文件第一行可能是 `Thread 0x...` 而不是 `Current thread`，各线程区块顺序取决于内部遍历顺序，因此断言应当检查存在 `Current thread` 行和关键函数名，不要写死 `lines` 的第一个元素就是 `Current thread`。`basic_timer_writes_is_enabled_false=true` 显示 0.05 秒定时器在 0.25 秒忙等期间触发写文件，首行以 `Timeout (` 开头且含忙等函数名，而定时器运行期间和触发后的 `is_enabled()` 都是 False。`basic_timer_cancel_twice_idempotent=true` 调度 0.08 秒定时器后立刻连续取消两次，返回值均为 `None`，再等 0.2 秒跨过原定触发点，文件大小依然为 0，证明取消真正阻止了写出。

最后两组把 `os.abort` 的两种转储去向放到独立子进程里实测。`basic_child_abort_default_stderr=true` 让子进程默认 `enable` 后在函数 `crash_fn` 里执行 `os.abort`，外层捕获到子退出码精确为 3、子标准输出为空、子标准错误非空且包含 `Fatal Python error`、`Current thread` 和 `crash_fn`，这些 stderr 只留在内存里做布尔判断，外层从不转发。`basic_child_abort_fd_file_trace=true` 让子进程先打开专用二进制文件再把它的 `fileno()` 传给 `enable` 后崩溃：子进程退出码同为 3、非零，子标准输出和子标准错误都严格为 0 字节，转储文件以 `Fatal Python error` 开头并包含 `Current thread`、`crash_file_fn` 与 `File "`。两种模式对照非常实用：想让崩溃栈随标准错误走外层捕获就用默认方式，想让它完全不碰 stderr 落专用文件就传真实文件描述符，而两种情况下外层 Python 主进程都能以退出码 0 和空 stderr 干净收尾。

## 常见报错与排查对照

下面这张表整理了在 Windows 与跨平台环境下使用 `faulthandler` 时最常见的报错与误判现象，覆盖 Unix 接口误移植、流对象类型错误、定时器状态混淆以及子进程退出码差异等问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 `register` 或 `unregister` 抛 `AttributeError` | 这两个接口是 Unix 信号专用封装，Windows 版模块根本没有导出它们 | Windows 上用 `enable` 或 `enable` 指定文件描述符 处理致命错误，跨平台代码先做 `hasattr` 或平台判断 |
| `enable` 传 `StringIO` 抛 `UnsupportedOperation` | faulthandler 在 C 层直接写整数文件描述符，不能调用 Python 文本流的写方法 | 改用真实文件以二进制模式打开后的 `fileno()`，或用外层子进程捕获 stderr |
| 定时器已启动但 `is_enabled()` 返回 False | `is_enabled` 只查询 `enable` 设置的致命错误钩子，不看 `dump_traceback_later` 看门狗状态 | 需要同时启用崩溃钩子和超时转储时分别调用两个接口，不要拿 `is_enabled` 判断定时器 |
| 多线程开启 `all_threads` 取真值 后首行断言失败 | 多线程转储时 `Thread` 与 `Current thread` 区块顺序取决于内部线程遍历顺序 | 断言文件包含 `Current thread` 行和目标函数名即可，不要对多线程首行标签写死相等 |
| 外层测试进程被 `os.abort` 直接杀死退出码非零 | 把故意崩溃或 `exit` 参数开启 超时逻辑直接跑在了测试主进程里 | 所有致命动作放进 `subprocess.run` 子进程执行并设 `capture_output` 捕获 与 `timeout` |
| 子进程超时退出断言失败，拿到退出码不是 3 | 混淆了致命信号中止与 `dump_traceback_later` 的 `exit` 参数开启 超时路径 | 记住 Windows 本机实测 `os.abort` 退出码为 3，而定时器 `exit` 参数开启 退出码固定为 1 |
| `os.abort` 前打印的 Python 日志在文件里找不到 | 标准输出被管道重定向后使用 Python 缓冲，异常终止不会自动刷新缓冲 | 关键日志显式 `flush`，排查脚本使用 `os.write` 直接写 fd，转储改写到独立文件描述符 |

## 组合定时器、线程可见性与异常终止清理边界

基础部分确认了各接口单独行为，线上排障更关心它们组合起来会怎样：定时 `exit` 参数开启 与后台非守护线程的关系、`repeat` 多次落盘、定时器取消对 `enable` 的影响、多线程下 `all_threads` 的真实过滤效果，以及 `os.abort` 对 Python `finally` 和标准输出缓冲的影响。

进阶脚本继续把所有会杀进程的动作放进独立子进程，主进程只做安全的 fd 操作与文件断言。下面按十项布尔输出的顺序解释实测结论和它们对应的底层机制。

```python
import faulthandler
import os
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path


def run_child(td, name, code, args=()):
    script = Path(td) / (name + '.py')
    script.write_text(code, encoding='utf-8', newline='\n')
    cmd = [sys.executable, '-X', 'utf8', str(script)] + [str(a) for a in args]
    return subprocess.run(cmd, cwd=td, capture_output=True, timeout=10)


def fh_bg_only_fn(ev_ready, ev_stop):
    ev_ready.set()
    ev_stop.wait(5)


def fh_false_dump(fd):
    faulthandler.dump_traceback(file=fd, all_threads=False)


def fh_true_dump(fd):
    faulthandler.dump_traceback(file=fd, all_threads=True)


def fh_repeat_loop(fd):
    faulthandler.dump_traceback_later(0.04, repeat=True, file=fd, exit=False)
    deadline = time.monotonic() + 0.2
    while time.monotonic() < deadline:
        pass


def fh_snapshot_then_compute(fd):
    faulthandler.dump_traceback(file=fd, all_threads=False)
    return sum(range(100))


def fh_cycle_snapshot(fd):
    faulthandler.dump_traceback(file=fd, all_threads=False)


def check_timer_exit_true_rc1_file():
    code = (
        'import faulthandler, sys, time\n'
        'f = open(sys.argv[1], "wb")\n'
        'faulthandler.dump_traceback_later(0.1, exit=True, file=f.fileno())\n'
        'def hang_target():\n'
        '    while True:\n'
        '        time.sleep(0.05)\n'
        'hang_target()\n'
    )
    with tempfile.TemporaryDirectory() as td:
        tp = Path(td) / 't_exit.txt'
        r = run_child(td, 'cexit', code, [tp])
        txt = tp.read_text(encoding='utf-8') if tp.exists() else ''
        return (
            r.returncode == 1
            and r.stderr == b''
            and r.stdout == b''
            and txt.startswith('Timeout (')
            and 'File "' in txt
            and 'hang_target' in txt
        )


def check_timer_exit_cancel_clean_zero():
    code = (
        'import faulthandler, sys\n'
        'f = open(sys.argv[1], "wb")\n'
        'faulthandler.dump_traceback_later(0.1, exit=True, file=f.fileno())\n'
        'faulthandler.cancel_dump_traceback_later()\n'
        'f.close()\n'
        'print("CLEAN_OK")\n'
    )
    with tempfile.TemporaryDirectory() as td:
        tp = Path(td) / 't_cancel.txt'
        r = run_child(td, 'ccancel', code, [tp])
        size = tp.stat().st_size if tp.exists() else -1
        return r.returncode == 0 and r.stdout.decode('utf-8').strip() == 'CLEAN_OK' and r.stderr == b'' and size == 0


def check_all_threads_false_vs_true_thread_visibility():
    ev_ready = threading.Event()
    ev_stop = threading.Event()
    th = threading.Thread(target=fh_bg_only_fn, args=(ev_ready, ev_stop))
    with tempfile.TemporaryDirectory() as td:
        p1 = Path(td) / 'only_cur.txt'
        p2 = Path(td) / 'all_th.txt'
        th.start()
        fd1 = os.open(str(p1), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        fd2 = os.open(str(p2), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        try:
            ready = ev_ready.wait(2)
            fh_false_dump(fd1)
            fh_true_dump(fd2)
        finally:
            ev_stop.set()
            th.join(5)
            os.close(fd1)
            os.close(fd2)
        t1 = p1.read_text(encoding='utf-8')
        t2 = p2.read_text(encoding='utf-8')
        l2 = t2.splitlines()
        return (
            ready and not th.is_alive()
            and t1.startswith('Stack (most recent call first):')
            and 'fh_false_dump' in t1
            and 'fh_bg_only_fn' not in t1
            and 'fh_bg_only_fn' in t2
            and 'fh_true_dump' in t2
            and any(x.startswith('Current thread') for x in l2)
            and any(x.startswith('Thread ') for x in l2)
        )


def check_timer_repeat_multiple_blocks():
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 'rep.txt'
        fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        try:
            fh_repeat_loop(fd)
        finally:
            faulthandler.cancel_dump_traceback_later()
            os.close(fd)
        txt = p.read_text(encoding='utf-8')
        return txt.count('Timeout (') >= 2 and 'fh_repeat_loop' in txt and not faulthandler.is_enabled()


def check_enable_switch_independent_of_timer():
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 'ind.txt'
        fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        try:
            faulthandler.enable(file=fd)
            en1 = faulthandler.is_enabled()
            faulthandler.dump_traceback_later(0.3, file=fd, exit=False)
            en2 = faulthandler.is_enabled()
            faulthandler.cancel_dump_traceback_later()
            en3 = faulthandler.is_enabled()
            faulthandler.disable()
            en4 = faulthandler.is_enabled()
        finally:
            faulthandler.cancel_dump_traceback_later()
            faulthandler.disable()
            os.close(fd)
        return en1 and en2 and en3 and (not en4) and p.stat().st_size == 0


def check_sync_dump_nonfatal_continues():
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 'nf.txt'
        fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        try:
            faulthandler.enable(file=fd)
            val = fh_snapshot_then_compute(fd)
            en_during = faulthandler.is_enabled()
            faulthandler.disable()
            en_after = faulthandler.is_enabled()
        finally:
            faulthandler.disable()
            os.close(fd)
        txt = p.read_text(encoding='utf-8')
        return val == 4950 and en_during and (not en_after) and 'fh_snapshot_then_compute' in txt and txt.startswith('Stack')


def check_abort_skips_finally_vs_exception():
    abort_code = (
        'import faulthandler, os, sys\n'
        'from pathlib import Path\n'
        'Path(sys.argv[1]).write_text("BEFORE", encoding="utf-8")\n'
        'f = open(sys.argv[2], "wb")\n'
        'faulthandler.enable(file=f.fileno())\n'
        'try:\n'
        '    os.abort()\n'
        'finally:\n'
        '    Path(sys.argv[3]).write_text("FINALLY", encoding="utf-8")\n'
    )
    exc_code = (
        'from pathlib import Path\n'
        'import sys\n'
        'try:\n'
        '    raise ValueError("normal")\n'
        'except ValueError:\n'
        '    pass\n'
        'finally:\n'
        '    Path(sys.argv[1]).write_text("FINALLY2", encoding="utf-8")\n'
    )
    with tempfile.TemporaryDirectory() as td:
        bmark = Path(td) / 'before.txt'
        fmark = Path(td) / 'finally_abort.txt'
        f2mark = Path(td) / 'finally_exc.txt'
        tp = Path(td) / 'ab_trace.txt'
        ra = run_child(td, 'abfin', abort_code, [bmark, tp, fmark])
        re_ = run_child(td, 'exfin', exc_code, [f2mark])
        return (
            ra.returncode == 3 and ra.stderr == b''
            and bmark.read_text(encoding='utf-8') == 'BEFORE'
            and not fmark.exists()
            and re_.returncode == 0 and re_.stderr == b''
            and f2mark.read_text(encoding='utf-8') == 'FINALLY2'
        )


def check_abort_drops_stdio_buffer_keeps_raw_fd():
    code = (
        'import faulthandler, os, sys\n'
        'sys.stdout.write("BUFFERED_SHOULD_BE_LOST")\n'
        'f = open(sys.argv[1], "wb")\n'
        'faulthandler.enable(file=f.fileno())\n'
        'os.write(1, b"RAW_FD_MARK\\n")\n'
        'os.abort()\n'
    )
    with tempfile.TemporaryDirectory() as td:
        tp = Path(td) / 'buf_trace.txt'
        r = run_child(td, 'cbuf', code, [tp])
        txt = tp.read_text(encoding='utf-8') if tp.exists() else ''
        return (
            r.returncode == 3
            and r.stderr == b''
            and r.stdout == b'RAW_FD_MARK\n'
            and txt.startswith('Fatal Python error')
            and 'Current thread' in txt
            and 'BUFFERED_SHOULD_BE_LOST' not in txt
        )


def check_timer_exit_dumps_bg_threads_and_kills_all():
    code = (
        'import faulthandler, sys, threading, time\n'
        'f = open(sys.argv[1], "wb")\n'
        'faulthandler.dump_traceback_later(0.12, exit=True, file=f.fileno())\n'
        'def bg_hang_worker():\n'
        '    time.sleep(5)\n'
        'th = threading.Thread(target=bg_hang_worker)\n'
        'th.start()\n'
        'def main_hang_wait():\n'
        '    while True:\n'
        '        time.sleep(0.05)\n'
        'main_hang_wait()\n'
    )
    with tempfile.TemporaryDirectory() as td:
        tp = Path(td) / 't_bg.txt'
        r = run_child(td, 'ctbg', code, [tp])
        txt = tp.read_text(encoding='utf-8') if tp.exists() else ''
        return (
            r.returncode == 1
            and r.stderr == b''
            and txt.startswith('Timeout (')
            and 'bg_hang_worker' in txt
            and 'main_hang_wait' in txt
            and 'File "' in txt
        )


def check_repeated_fd_cycles_and_idle_cancel():
    with tempfile.TemporaryDirectory() as td:
        all_ok = True
        for i in range(3):
            p = Path(td) / f'cyc_{i}.txt'
            fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
            try:
                faulthandler.enable(file=fd)
                e1 = faulthandler.is_enabled()
                fh_cycle_snapshot(fd)
                d_ret = faulthandler.disable()
                e2 = faulthandler.is_enabled()
            finally:
                faulthandler.disable()
                os.close(fd)
            txt = p.read_text(encoding='utf-8')
            if not (e1 and (not e2) and d_ret is True and 'fh_cycle_snapshot' in txt and txt.startswith('Stack')):
                all_ok = False
        idle_cancel = faulthandler.cancel_dump_traceback_later() is None
        return all_ok and idle_cancel and not faulthandler.is_enabled()


def main():
    faulthandler.cancel_dump_traceback_later()
    faulthandler.disable()
    try:
        checks = [
            ('adv_timer_exit_true_rc1_file', check_timer_exit_true_rc1_file),
            ('adv_timer_exit_cancel_clean_zero', check_timer_exit_cancel_clean_zero),
            ('adv_all_threads_false_skips_bg', check_all_threads_false_vs_true_thread_visibility),
            ('adv_timer_repeat_multiple_blocks', check_timer_repeat_multiple_blocks),
            ('adv_enable_independent_of_timer', check_enable_switch_independent_of_timer),
            ('adv_sync_dump_nonfatal_continues', check_sync_dump_nonfatal_continues),
            ('adv_abort_skips_finally_vs_exc', check_abort_skips_finally_vs_exception),
            ('adv_abort_drops_stdio_keeps_raw_fd', check_abort_drops_stdio_buffer_keeps_raw_fd),
            ('adv_timer_exit_dumps_bg_threads', check_timer_exit_dumps_bg_threads_and_kills_all),
            ('adv_repeated_fd_cycles_idle_cancel', check_repeated_fd_cycles_and_idle_cancel),
        ]
        results = [(name, bool(fn())) for name, fn in checks]
        assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
        for k, _ in results:
            print(f'{k}=true')
    finally:
        faulthandler.cancel_dump_traceback_later()
        faulthandler.disable()


if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_timer_exit_true_rc1_file=true
adv_timer_exit_cancel_clean_zero=true
adv_all_threads_false_skips_bg=true
adv_timer_repeat_multiple_blocks=true
adv_enable_independent_of_timer=true
adv_sync_dump_nonfatal_continues=true
adv_abort_skips_finally_vs_exc=true
adv_abort_drops_stdio_keeps_raw_fd=true
adv_timer_exit_dumps_bg_threads=true
adv_repeated_fd_cycles_idle_cancel=true
```

先看 `dump_traceback_later` 配 `exit` 参数开启 的正反两个方向。`adv_timer_exit_true_rc1_file=true` 在子进程里设定 0.1 秒定时退出并进入 `hang_target` 循环睡眠，实测子进程退出码精确为 1、stdout 和 stderr 长度都为 0，指定转储文件第一行以 `Timeout (` 开头，且包含 `File "` 帧和函数名 `hang_target`。这说明 `exit` 参数开启 走的是 faulthandler 自己的底层进程退出路径，退出码固定为 1，既不是 `os.abort` 的 3 也不是普通 `SystemExit` 的业务自定义码。`adv_timer_exit_cancel_clean_zero=true` 做了正反对照：同样调度 0.1 秒 `exit` 参数开启 定时器，紧接着调用取消并主动关闭文件句柄，子进程随后正常执行到结束，退出码为 0、stdout 去掉换行后恰好是 `CLEAN_OK`、stderr 为 0，目标转储文件大小保持 0 字节。两个实验放在一起证明：超时退出的触发权完全由取消时机掌控，取消后连定时器文件都不会写入一个字节。

第二组聚焦多线程可见性、周期重复触发以及定时器与启用钩子的正交关系。`adv_all_threads_false_skips_bg=true` 在后台运行 `fh_bg_only_fn` 时分别写两份文件：`all_threads` 取假值 文件以 `Stack` 开头、含 `fh_false_dump` 但完全不含 `fh_bg_only_fn`，证明单线程快照确实只抓当前调用栈；`all_threads` 取真值 文件则同时包含后台与主线程函数名，并同时具有 `Thread ` 与 `Current thread` 两类标题行。`adv_timer_repeat_multiple_blocks=true` 开启 `repeat` 开启 和 0.04 秒间隔后忙等 0.2 秒再取消，文本里 `Timeout (` 出现不少于 2 次，且每次区块都记录到 `fh_repeat_loop`，这里只断下限不少于 2 而不断精确次数，避免机器负载波动造成偶发失败。`adv_enable_independent_of_timer=true` 先 `enable` 再调度 0.3 秒定时器并立即取消：启用中、定时器中、取消后三个时间点 `is_enabled()` 都是 True，直到显式 `disable()` 才变 False，且文件大小为 0，直接反驳了「取消定时器会把整个 faulthandler 关掉」的误解。

第三组把非破坏性快照与两种致命终止的清理语义放在一起对照。`adv_sync_dump_nonfatal_continues=true` 在 `enable` 激活状态下调用同步 `dump_traceback` 后紧接着求和计算，函数正常返回 4950，`is_enabled` 仍为 True，文件中留有调用函数名，证明同步转储只是非破坏性快照，完全可以放在自检接口里安全使用。`adv_abort_skips_finally_vs_exc=true` 对比两个子进程：一个先落盘写入前置标记再进入 `try` 里执行 `os.abort` 并在 `finally` 写另一份文件，结果前置文件存在而 `finally` 文件根本不存在；另一个抛普通 `ValueError` 后正常捕获，`finally` 文件则如期生成。这从实证上说明 `os.abort` 不做 Python 栈帧展开，`try/finally` 和上下文管理器的 `__exit__` 都拦不住它，所以崩溃现场必须依靠提前注册的 C 层钩子抢救，不能指望 Python 清理代码替你做。

最后三项把缓冲行为、后台线程拖尾和多轮句柄稳定性讲透。`adv_abort_drops_stdio_keeps_raw_fd=true` 中子进程先用 `sys.stdout.write` 写字符串但不刷新，再用 `os.write` 直接向标准输出 fd 写固定字节后中止，外层捕获的子 stdout 精确等于 `RAW_FD_MARK` 加换行，那串 Python 缓冲文本彻底丢失；同时指定转储文件以 `Fatal Python error` 开头且含 `Current thread`，印证了绕过 Python 流缓冲直写 fd 的工程价值。`adv_timer_exit_dumps_bg_threads=true` 在子进程同时运行睡眠中的非守护后台线程 `bg_hang_worker` 与主线程等待函数 `main_hang_wait`，定时 `exit` 参数开启 仍在到期后让进程以 1 退出，没有被非守护线程拖住，且转储文件同时包含两个函数名。`adv_repeated_fd_cycles_idle_cancel=true` 连续做三轮打开新 fd、启用、快照、关闭、查状态的循环，三轮 `disable()` 返回值均为 True 且状态归零，每份文件都有快照；最后无定时器时调用取消返回 `None` 不抛错，整套脚本收尾时无任何残留状态。

## 注意事项与适用边界

- Windows 上不要调用 `faulthandler.register` 或 `unregister`，这两个函数只在 Unix 平台编译进模块；跨平台项目若要监听自定义信号，应单独确认 `signal` 模块的平台支持范围。
- 传给 `enable` 的文件句柄必须在钩子仍可能写入期间保持打开；若钩子启用时提前关闭 fd，写栈目标会失效，正确顺序总是先 `disable` 或取消定时器再关闭文件。
- 定时 `exit` 参数开启 在底层立即终止整个进程，不会等待非守护线程也不执行 Python 清理代码；线上生产默认保持 `exit` 参数关闭 只落盘告警，重启交给外部守护策略。
- 本文退出码（`os.abort` 为 3、定时 `exit` 参数开启 为 1）均在 Windows Python 3.13.10 实测；不同操作系统对中止信号的退出码表达可能不同，跨平台优先断言非零退出。

