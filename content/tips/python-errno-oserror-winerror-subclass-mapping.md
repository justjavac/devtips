---
title: errno 常量、OSError 子类工厂与 winerror 实测
slug: python-errno-oserror-winerror-subclass-mapping
summary: OSError 按 errno 映射子类；winerror 只在部分报错路径有值，跨平台勿写死数字。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-18'
publishedAt: '2026-09-18'
tags:
- python
- errno
- oserror
- windows
---

本文在 Windows 的 Python 3.13.10 上系统实测 errno 常量表、OSError 构造器的子类工厂分派机制、异常对象上 errno 与 winerror 的来源差异以及目录文件误用时的跨平台异常类型分歧。

写跨平台脚本时，大家最熟悉的习惯是捕获 FileNotFoundError 或打印异常文本，但只依赖异常类名、硬编码数字或字符串文本都会在 Windows 与 Linux 之间踩空。先看常量数值：Windows 上 `errno.ENOTEMPTY` 是 `41`（Linux 常见 39），`errno.ECONNREFUSED` 直接采用 Winsock 码 `10061`，`ENOTCONN` 是 `10057`，`ECONNRESET` 是 `10054`。最容易忽略的是数字 `111`：它在 Linux 常对应连接拒绝，而在 Windows 本机 `errno.errorcode[111]` 反查得到的是 `'EIDRM'`，`errno.EIDRM` 就是 111。因此在 Windows 上写死 `errno` 等于 111 判断连接拒绝永远落空，还会撞上别的符号；正确做法是引用 `errno.ECONNREFUSED` 常量或直接捕获 `ConnectionRefusedError` 类型。

第二个核心机制是 `OSError` 的工厂模式：调用 `OSError(errno_num, msg)` 时，CPython 在 `__new__` 阶段按第一个参数查表返回具体子类实例——`ENOENT` 得 `FileNotFoundError`、`EACCES` 得 `PermissionError`、`EISDIR` 得 `IsADirectoryError`、`EPIPE` 得 `BrokenPipeError`。正因为底层错误最终也按 errno 映射，类型与 `errno` 保持对应。但映射并不覆盖全部码：实测 `ENOTEMPTY`（41）和 `ENOTCONN`（10057）都落回精确基类 `OSError`（`type(e) is OSError`），内置异常里也没有 `DirectoryNotEmptyError`。另外只传一个字符串 `OSError('boom')` 时，`errno`、`strerror`、`filename` 全为 `None`，只能靠宽泛的 `except OSError` 捕获。

第三组发现聚焦 Windows 独有的 `.winerror` 字段——它不是任何 Windows 异常都有值。内置 `open()` 和 `os.open()` 打开缺失文件走的是 CRT 运行时路径：`.errno` 为 2 而 `.winerror` 是 **`None`**，`str(e)` 以 `[Errno 2]` 开头；直接 `open(目录, 'rb')` 在 Windows 上报的是 `PermissionError`（`errno=13`）而**不是** Unix 的 `IsADirectoryError`，`winerror` 同样为 `None`。相反，`os.mkdir`、`os.rmdir` 等直接调用 Win32 API 的函数会填入真实 Win32 码：目录已存在时 `errno` 为 17 而 `winerror` 为 183，非空目录删除时 `errno` 为 41 而 `winerror` 为 145，此时 `str(e)` 前缀自动变成 `[WinError 183]`。套接字拒绝连接则把 Winsock 码同时填进两字段，`errno` 与 `winerror` 都是 `10061`。分清这三条来源路径，排障日志和跨平台分支才不会写错。

## 操作与核心参数

下面代码在独立临时目录和本地环回端口上运行，前半部分列出 `OSError` 工厂分派出的真实子类名与反查结果，中间用辅助函数统一捕获六类文件/目录失败并打印类型名、`errno`、`winerror` 和字符串前缀标签，最后实测连接本机未监听端口的拒绝异常；结束后自动清理临时目录。

```python
import errno
import os
import shutil
import socket
import tempfile

for code in (errno.ENOENT, errno.EACCES, errno.EEXIST, errno.ENOTDIR, errno.EISDIR, errno.EPIPE, errno.ENOTEMPTY):
    inst = OSError(code, 'msg')
    print('factory:', code, type(inst).__name__, 'errno=', inst.errno, 'winerror=', inst.winerror)
print('reverse:', errno.errorcode[errno.ENOENT], errno.errorcode.get(999999, 'UNKNOWN'), errno.errorcode[10061])

def probe(label, fn):
    try:
        fn()
        print(label, 'NO_ERROR')
    except OSError as e:
        s = str(e)
        tag = 'WinError' if s.startswith('[WinError') else ('Errno' if s.startswith('[Errno') else 'other')
        print(label, type(e).__name__, 'errno=', e.errno, 'winerror=', e.winerror, 'tag=', tag, 'isdir_exc=', isinstance(e, IsADirectoryError))

td = tempfile.mkdtemp()
try:
    sub = os.path.join(td, 'sub')
    os.mkdir(sub)
    with open(os.path.join(sub, 'f'), 'w') as f:
        f.write('x')
    probe('open_missing', lambda: open(os.path.join(td, 'none.txt'), 'rb'))
    probe('open_dir_win', lambda: open(td, 'rb'))
    probe('mkdir_exist', lambda: os.mkdir(sub))
    probe('rmdir_missing', lambda: os.rmdir(os.path.join(td, 'no_dir')))
    probe('rmdir_nonempty', lambda: os.rmdir(sub))
    probe('mkdir_no_parent', lambda: os.mkdir(os.path.join(td, 'no_parent', 'child')))
finally:
    shutil.rmtree(td, ignore_errors=True)

s = socket.socket()
s.bind(('127.0.0.1', 0))
port = s.getsockname()[1]
s.close()
c = socket.socket()
c.settimeout(5)
try:
    c.connect(('127.0.0.1', port))
    print('connect_unexpectedly_succeeded')
except ConnectionRefusedError as e:
    print('connect_refused:', type(e).__name__, 'errno=', e.errno, 'winerror=', e.winerror, 'const_match=', e.errno == errno.ECONNREFUSED)
finally:
    c.close()
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `errno` 模块常量如 `errno.ENOENT`、`errno.ECONNREFUSED` | 提供平台相关的整数错误码常量，全部为普通 int 类型 | Windows 上 ENOENT=2、ENOTEMPTY=41、ECONNREFUSED=10061，Winsock 码直接并入 errno |
| `errno.errorcode` 反向字典与 `.get()` | 整数错误码到符号名字符串的映射字典，共 101 项 | 10061 反查得 WSAECONNREFUSED；未知码用 get 传默认值避免 KeyError |
| `os.strerror(code)` 错误描述函数 | 根据整数错误码返回非空描述字符串 str | 返回纯描述文本不含错误码前缀；Win32 路径文本随系统语言本地化而 CRT 路径常为英文 |
| `OSError(errno, strerror, filename, winerror, filename2)` | 按位置参数构造系统错误异常，参数可逐个省略 | 两参触发工厂子类映射但 winerror 为 None；四参把 winerror 放进第四槽、五参填 filename2 |
| `OSError` 子类属性 `errno`、`winerror`、`strerror` | 分别记录 CRT errno、Win32 错误码和纯描述消息 | CRT open 失败 winerror 为 None；os.mkdir 失败 errno 17 与 winerror 183 并存 |
| `filename` 与 `filename2` 属性 | 记录出错的目标路径；双路径操作额外记录第二路径 | 文件类操作常填 filename；套接字错误 filename 为 None；os.rename 同时填两个路径 |
| 内建子类如 `FileNotFoundError`、`PermissionError` 等 | 由工厂按 errno 分派的具体子类，全部继承自 OSError | ENOTEMPTY 与非映射码落回普通 OSError；BrokenPipeError 等属于 ConnectionError 分支 |

## 跨平台自动化清理与日志告警中的错误归因场景

设想你在维护一套同时运行在 Linux 服务器与 Windows 构建机上的自动化清理和探活 Agent：清理模块负责删除工作目录的临时构建树，探活模块定时连业务端口并上报结构化故障原因。第一版在 Windows 上连续误报：作者以为非空目录删除有专属的 `DirectoryNotEmptyError` 子类可抓，结果真实抛出的是普通 `OSError`，清理任务直接异常退出；有人写 `if e.errno == 111` 判断端口拒绝连接，在 Windows 上从不命中；还有人用正则从 `str(e)` 里抠错误码、按英文消息文本匹配分支，换到中文本地化系统镜像后规则全部失效。

按本文结论重构归因层后，判断逻辑可以非常干净。目录清理分三类精确处理：目标不存在抛 `FileNotFoundError`（`.errno == errno.ENOENT` 即 2）；`os.rmdir` 遇到非空目录时判断条件写成捕获 `OSError` 后检查 `e.errno == errno.ENOTEMPTY`（本机为 41），需要确认 Win32 来源再补充核对 `e.winerror == 145`；只读文件写打开失败抛 `PermissionError` 且 `.winerror` 为 `None`，说明这是 CRT 层 `EACCES`（13）。核心原则是**先用异常子类粗分，再用 `errno` 常量精确比对，最后把 `winerror` 作为 Windows 附加诊断字段**，绝不把 `winerror` 数字如 183 当 `errno` 用。

探活与日志部分同样如此。连接未监听端口抛 `ConnectionRefusedError`，Windows 下 `errno` 和 `winerror` 同为 `10061`；若二次包装时用 `OSError(e.errno, e.strerror)` 新建异常，虽然类型仍是 `ConnectionRefusedError`，但 `winerror` 和 `filename` 都会丢成 `None`。因此结构化日志推荐记录五元组：`type(e).__name__`、`e.errno`（附 `errno.errorcode.get` 符号名）、`e.winerror`（允许为 `None`）、`e.filename`（网络异常它为 `None`，输出前判空）以及双路径操作（如 `os.rename`）才有的 `e.filename2`。至于 `str(e)`，只保留给人类阅读，不写代码去解析它。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import builtins
import errno
import os
import shutil
import socket
import tempfile


def safe(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def rm_rf(td):
    for root, dirs, files in os.walk(td):
        for f in files:
            try:
                os.chmod(os.path.join(root, f), 0o666)
            except OSError:
                pass
    shutil.rmtree(td, ignore_errors=True)


def check_errno_const_values_win():
    pairs = [
        (errno.ENOENT, 2), (errno.EACCES, 13), (errno.EEXIST, 17),
        (errno.ENOTDIR, 20), (errno.EISDIR, 21), (errno.ENOTEMPTY, 41),
        (errno.EPIPE, 32), (errno.ENOTCONN, 10057), (errno.ECONNREFUSED, 10061),
        (errno.ECONNRESET, 10054), (errno.EIDRM, 111),
    ]
    return all(type(v) is int and v == n for v, n in pairs) and errno.WSAECONNREFUSED == 10061


def check_errno_errorcode_and_strerror():
    s = os.strerror(errno.ENOENT)
    return (
        isinstance(errno.errorcode, dict)
        and errno.errorcode[errno.ENOENT] == 'ENOENT'
        and errno.errorcode[errno.EEXIST] == 'EEXIST'
        and errno.errorcode[errno.ENOTEMPTY] == 'ENOTEMPTY'
        and errno.errorcode.get(999999, 'FALLBACK') == 'FALLBACK'
        and type(s) is str and len(s) > 0
    )


def check_oserror_factory_known_subclasses():
    msg = 'msg'
    cases = [
        (errno.ENOENT, 'FileNotFoundError'),
        (errno.EACCES, 'PermissionError'),
        (errno.EEXIST, 'FileExistsError'),
        (errno.ENOTDIR, 'NotADirectoryError'),
        (errno.EISDIR, 'IsADirectoryError'),
        (errno.EPIPE, 'BrokenPipeError'),
        (errno.ECONNREFUSED, 'ConnectionRefusedError'),
        (errno.ECONNRESET, 'ConnectionResetError'),
    ]
    for code, name in cases:
        inst = OSError(code, msg)
        if not (type(inst).__name__ == name and isinstance(inst, OSError) and type(inst) is not OSError):
            return False
        if not (inst.errno == code and inst.strerror == msg and inst.winerror is None and inst.args == (code, msg)):
            return False
    return True


def check_oserror_factory_fallback_plain_oserror():
    cases = [(errno.ENOTEMPTY, 41), (errno.ENOTCONN, 10057), (999999, 999999)]
    for code, expect_num in cases:
        inst = OSError(code, 'x')
        if not (type(inst) is OSError and inst.errno == expect_num and inst.winerror is None and isinstance(inst, OSError)):
            return False
    return not hasattr(builtins, 'DirectoryNotEmptyError')


def check_oserror_ctor_arity_and_attrs():
    e1 = OSError('boom')
    one_ok = (
        type(e1) is OSError and e1.errno is None and e1.strerror is None
        and e1.filename is None and e1.winerror is None and e1.args == ('boom',) and str(e1) == 'boom'
    )
    e2 = OSError(2, 'custom msg')
    two_ok = (
        type(e2) is FileNotFoundError and e2.errno == 2 and e2.strerror == 'custom msg'
        and e2.args == (2, 'custom msg') and e2.winerror is None and str(e2) == '[Errno 2] custom msg'
    )
    e3 = OSError(13, 'msg3', 'fname.txt')
    three_ok = type(e3) is PermissionError and e3.filename == 'fname.txt' and e3.errno == 13 and e3.filename2 is None
    return one_ok and two_ok and three_ok


def check_open_missing_crt_errno_no_winerror():
    td = tempfile.mkdtemp()
    try:
        p = os.path.join(td, 'sub', 'nope.txt')
        out = {}
        try:
            open(p, 'rb')
        except FileNotFoundError as e:
            out['open_ok'] = (
                type(e) is FileNotFoundError and e.errno == errno.ENOENT and e.winerror is None
                and e.filename == p and isinstance(e.strerror, str) and len(e.strerror) > 0
                and str(e).startswith('[Errno 2]') and 'WinError' not in str(e)
            )
        os_open_ok = False
        try:
            fd = os.open(p, os.O_RDONLY)
            os.close(fd)
        except FileNotFoundError as e:
            os_open_ok = type(e) is FileNotFoundError and e.errno == 2 and e.winerror is None and e.filename == p
        return out.get('open_ok', False) and os_open_ok
    finally:
        rm_rf(td)


def check_eacces_cases_dir_and_readonly_file():
    td = tempfile.mkdtemp()
    try:
        dir_open_ok = False
        try:
            open(td, 'rb')
        except PermissionError as e:
            dir_open_ok = (
                type(e) is PermissionError and isinstance(e, PermissionError)
                and not isinstance(e, IsADirectoryError) and e.errno == errno.EACCES and e.errno == 13
                and e.winerror is None and e.filename == td and str(e).startswith('[Errno 13]')
            )
        ro = os.path.join(td, 'ro.txt')
        with open(ro, 'w') as f:
            f.write('ro')
        os.chmod(ro, 0o444)
        ro_open_ok = False
        try:
            open(ro, 'w')
        except PermissionError as e:
            ro_open_ok = type(e) is PermissionError and e.errno == 13 and e.winerror is None and e.filename == ro
        finally:
            os.chmod(ro, 0o666)
        return dir_open_ok and ro_open_ok
    finally:
        rm_rf(td)


def check_mkdir_existing_win32_183_eexist17():
    td = tempfile.mkdtemp()
    try:
        d = os.path.join(td, 'd_exist')
        os.mkdir(d)
        ok = False
        try:
            os.mkdir(d)
        except FileExistsError as e:
            ok = (
                type(e) is FileExistsError and e.errno == errno.EEXIST and e.errno == 17
                and type(e.winerror) is int and e.winerror == 183
                and e.filename == d and e.filename2 is None
                and str(e).startswith('[WinError 183]') and isinstance(e.strerror, str) and len(e.strerror) > 0
            )
        return ok and os.path.isdir(d)
    finally:
        rm_rf(td)


def check_rmdir_nonempty_145_errno41_plain_oserror():
    td = tempfile.mkdtemp()
    try:
        sub = os.path.join(td, 'nonempty')
        os.mkdir(sub)
        with open(os.path.join(sub, 'inner.txt'), 'w') as f:
            f.write('x')
        ok = False
        try:
            os.rmdir(sub)
        except OSError as e:
            ok = (
                type(e) is OSError and type(e) is not FileExistsError
                and e.errno == errno.ENOTEMPTY and e.errno == 41 and e.winerror == 145
                and e.filename == sub and str(e).startswith('[WinError 145]')
            )
        return ok and os.path.isdir(sub)
    finally:
        rm_rf(td)


def check_socket_closed_localhost_refused():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]
    s.close()
    c = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    c.settimeout(5)
    try:
        try:
            c.connect(('127.0.0.1', port))
            return False
        except ConnectionRefusedError as e:
            rebuilt = OSError(e.errno, 'x')
            return (
                type(e) is ConnectionRefusedError and isinstance(e, ConnectionError)
                and e.errno == errno.ECONNREFUSED and e.errno == 10061
                and e.winerror == 10061 and e.filename is None
                and str(e).startswith('[WinError 10061]')
                and type(rebuilt) is ConnectionRefusedError and rebuilt.winerror is None
            )
    finally:
        c.close()


results = [
    ('errno_const_values_win', safe(check_errno_const_values_win)),
    ('errno_errorcode_and_strerror', safe(check_errno_errorcode_and_strerror)),
    ('oserror_factory_known_subclasses', safe(check_oserror_factory_known_subclasses)),
    ('oserror_factory_fallback_plain_oserror', safe(check_oserror_factory_fallback_plain_oserror)),
    ('oserror_ctor_arity_and_attrs', safe(check_oserror_ctor_arity_and_attrs)),
    ('open_missing_crt_errno_no_winerror', safe(check_open_missing_crt_errno_no_winerror)),
    ('eacces_cases_dir_and_readonly_file', safe(check_eacces_cases_dir_and_readonly_file)),
    ('mkdir_existing_win32_183_eexist17', safe(check_mkdir_existing_win32_183_eexist17)),
    ('rmdir_nonempty_145_errno41_plain_oserror', safe(check_rmdir_nonempty_145_errno41_plain_oserror)),
    ('socket_closed_localhost_refused', safe(check_socket_closed_localhost_refused)),
]
assert len(results) == 10 and all(v is True for _, v in results)
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
errno_const_values_win=true
errno_errorcode_and_strerror=true
oserror_factory_known_subclasses=true
oserror_factory_fallback_plain_oserror=true
oserror_ctor_arity_and_attrs=true
open_missing_crt_errno_no_winerror=true
eacces_cases_dir_and_readonly_file=true
mkdir_existing_win32_183_eexist17=true
rmdir_nonempty_145_errno41_plain_oserror=true
socket_closed_localhost_refused=true
```

![errno 常量、OSError 子类工厂与 winerror 实测 终端实测输出截图](/images/python-errno-oserror-winerror-subclass-mapping-output.png)

前两行锁定常量数值与符号反查。`errno_const_values_win=true` 验证了本机 Windows 上 ENOENT=2、EACCES=13、EEXIST=17、ENOTDIR=20、EISDIR=21、ENOTEMPTY=41、EPIPE=32，以及网络码 ENOTCONN=10057、ECONNREFUSED=10061、ECONNRESET=10054，全部为普通 `int`，`WSAECONNREFUSED` 与 `ECONNREFUSED` 同为 10061，而 111 对应的是 `errno.EIDRM`。`errno_errorcode_and_strerror=true` 确认 `errno.errorcode` 是 `dict`，`[errno.ENOENT]` 给出 `'ENOENT'`、`[errno.EEXIST]` 给出 `'EEXIST'`、`[errno.ENOTEMPTY]` 给出 `'ENOTEMPTY'`，未知码 999999 经 `.get` 安全回退为默认值而不抛 `KeyError`，`os.strerror` 返回非空 `str`。

第 3 到第 5 行剖析 `OSError` 工厂与构造参数槽位。`oserror_factory_known_subclasses=true` 用 8 组真实码验证两参构造的分派结果：2、13、17、20、21、32、10061、10054 分别精确得到 `FileNotFoundError`、`PermissionError`、`FileExistsError`、`NotADirectoryError`、`IsADirectoryError`、`BrokenPipeError`、`ConnectionRefusedError`、`ConnectionResetError`；每个对象 `isinstance(inst, OSError)` 为 True 而 `type` 不是基类本身，`.errno`、`.strerror`、`.args` 与传入参数一致，但手动构造的实例 `.winerror` 全是 `None`。`oserror_factory_fallback_plain_oserror=true` 则确认 `ENOTEMPTY`（41）、`ENOTCONN`（10057）和未知码 `999999` 都返回精确基类 `OSError`（`type(inst) is OSError`），并断言内置模块里没有 `DirectoryNotEmptyError` 属性。`oserror_ctor_arity_and_attrs=true` 对照参数个数：单参 `OSError('boom')` 的 `errno`、`strerror`、`filename`、`winerror` 全为 `None` 且 `str(e)` 就是 `'boom'`；两参 `(2, 'custom msg')` 得到 `FileNotFoundError`，`str(e)` 精确等于 `'[Errno 2] custom msg'`；三参 `(13, 'msg3', 'fname.txt')` 额外把 `.filename` 设为 `'fname.txt'`、`.filename2` 保持 `None`。

第 6、7 行对比 CRT 文件路径上的缺失与权限拒绝。`open_missing_crt_errno_no_winerror=true` 同时实测内置 `open()` 和 `os.open()` 打开不存在的嵌套文件：两者都抛 `FileNotFoundError`、`errno` 为 2，但 `.winerror` 都是 `None`，`.filename` 等于完整传入路径，`.strerror` 是非空字符串，`str(e)` 以 `[Errno 2]` 开头且不含 `WinError`——说明内置 `open` 和 `os.open` 在这台机器上都走 CRT `_open` 报错链。`eacces_cases_dir_and_readonly_file=true` 把两种 `EACCES`（13）放在一起对照：直接对目录路径 `open(td, 'rb')` 在 Windows 上抛精确类型 `PermissionError`，而 `isinstance(e, IsADirectoryError)` 为 **`False`**，`errno` 13、`winerror` 为 `None`；对权限设为只读的文件以 `'w'` 模式打开同样报 `PermissionError`、`errno` 13、`winerror` 为 `None`（脚本在清理前已恢复写权限）。

最后三行转向 Win32 API 直调与 Winsock 套接字路径。`mkdir_existing_win32_183_eexist17=true` 中重复创建已存在目录抛 `FileExistsError`，`.errno` 是 17 而 `.winerror` 是整数 183，`str(e)` 以 `[WinError 183]` 开头，`filename` 指向该目录。`rmdir_nonempty_145_errno41_plain_oserror=true` 删除非空目录得到的是精确基类 `OSError`，`.errno` 为 41（`ENOTEMPTY`）、`.winerror` 为 145，串起了「Win32 145 映射为 CRT 41，再经工厂映射为基类 OSError」的两级链。`socket_closed_localhost_refused=true` 在环回随机端口关闭后立即连接，捕获到 `ConnectionRefusedError`（同时属于 `ConnectionError`），`.errno` 与 `.winerror` 都是 `10061`，`.filename` 为 `None`，`str(e)` 以 `[WinError 10061]` 开头；用其 `errno` 重建的异常类型仍是 `ConnectionRefusedError` 但 `winerror` 变回 `None`。

## 常见报错与排查对照

下表整理了 Windows 与跨平台场景下文件、目录和套接字报错的高频误判点。定位时建议同时核对异常精确类型、`errno`、`winerror` 三要素，而不要只看错误文本。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| FileNotFoundError 但 winerror 为 None | 内置 open 或 os.open 走 CRT 层设置 errno=2，未填 Win32 字段 | 判断缺失用 e.errno == errno.ENOENT 或捕获 FileNotFoundError，不要强依赖 winerror 非空 |
| open 目录抛 PermissionError 而非 IsADirectoryError | Windows CRT 对目录读打开返回拒绝访问并映射为 EACCES(13) | 跨平台先判 os.path.isdir 或同时处理 PermissionError 与 IsADirectoryError |
| except 非空目录专属异常失败 | Python 没有 DirectoryNotEmptyError，ENOTEMPTY 落回普通 OSError | 捕获 OSError 后判断 e.errno == errno.ENOTEMPTY（Windows 为 41） |
| 硬编码 errno 等于 111 在 Windows 抓不到拒绝连接 | Windows ECONNREFUSED 是 Winsock 10061，111 在本机是 EIDRM | 改用 errno.ECONNREFUSED 常量或直接捕获 ConnectionRefusedError |
| 手动 OSError 或单参 OSError 拿不到预期字段 | OSError('msg') 不填 errno，手动两参构造 winerror 与 filename 为 None | 抛错时带上 errno 常量与路径，优先直接 raise 对应内建子类并保留原异常 |
| 把 winerror 数字当 errno 传入 OSError | 例如把 183 当第一参数传入，183 不在 CRT errno 映射表中 | 第一参数永远传 e.errno，Win32 码仅放在第四位置参数或用于平台诊断 |
| 解析 str(e) 提取错误码或判断语言文本 | str(e) 前缀在 [Errno N] 与 [WinError N] 间切换，描述随系统语言本地化 | 结构化日志读取 type(e).__name__、errno、winerror、filename、filename2 属性 |

## 反查字典别名冲突、双路径 filename2 与异常重建陷阱

进阶脚本把视角推进到属性组合、反查字典内部结构和异常重建的信息丢失规律：同一个 `ENOENT=2` 对应三种不同 `winerror` 组合、同文件误用的 `NotADirectoryError(20/267)`、Win32 码误传 `errno` 槽位、101 项 `errorcode` 的完整 `getattr` 闭环与 `WSA` 别名覆盖，以及 `os.rename` 的 `filename2` 双路径语义。

```python
import errno
import os
import shutil
import socket
import tempfile


def safe(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def rm_rf(td):
    for root, dirs, files in os.walk(td):
        for f in files:
            try:
                os.chmod(os.path.join(root, f), 0o666)
            except OSError:
                pass
    shutil.rmtree(td, ignore_errors=True)


def grab(fn):
    try:
        fn()
    except OSError as e:
        return e
    return None


def check_winerror_distinguishes_same_enoent2():
    td = tempfile.mkdtemp()
    try:
        p_open = os.path.join(td, 'missing_leaf.txt')
        p_mkdir = os.path.join(td, 'missing_parent', 'child_dir')
        p_rmdir = os.path.join(td, 'missing_rmdir')
        e_open = grab(lambda: open(p_open, 'rb'))
        e_mkdir = grab(lambda: os.mkdir(p_mkdir))
        e_rmdir = grab(lambda: os.rmdir(p_rmdir))
        e_list = grab(lambda: os.listdir(p_mkdir))
        all_fnf = all(type(e) is FileNotFoundError and e.errno == 2 for e in (e_open, e_mkdir, e_rmdir, e_list))
        files_ok = e_open.filename == p_open and e_mkdir.filename == p_mkdir and e_rmdir.filename == p_rmdir and e_list.filename == p_mkdir
        triples = [(e_open.errno, e_open.winerror), (e_mkdir.errno, e_mkdir.winerror), (e_rmdir.errno, e_rmdir.winerror)]
        distinct = len(set(triples)) == 3
        w_ok = e_open.winerror is None and e_mkdir.winerror == 3 and e_rmdir.winerror == 2 and e_list.winerror == 3
        return all_fnf and files_ok and distinct and w_ok
    finally:
        rm_rf(td)


def check_listdir_and_chdir_on_file_enotdir20():
    td = tempfile.mkdtemp()
    try:
        p_f = os.path.join(td, 'plain.txt')
        with open(p_f, 'w') as f:
            f.write('x')
        e_ls = grab(lambda: os.listdir(p_f))
        e_cd = grab(lambda: os.chdir(p_f))
        ok_ls = (
            type(e_ls) is NotADirectoryError and e_ls.errno == errno.ENOTDIR and e_ls.errno == 20
            and e_ls.winerror == 267 and e_ls.filename == p_f and e_ls.filename2 is None
            and str(e_ls).startswith('[WinError 267]')
        )
        ok_cd = type(e_cd) is NotADirectoryError and e_cd.errno == 20 and e_cd.winerror == 267 and e_cd.filename == p_f
        return ok_ls and ok_cd and os.getcwd() != p_f
    finally:
        rm_rf(td)


def check_winerror_vs_errno_str_prefix():
    td = tempfile.mkdtemp()
    try:
        e_open = grab(lambda: open(os.path.join(td, 'none.txt'), 'rb'))
        e_mk = grab(lambda: os.mkdir(td))
        man = OSError(10061, 'x')
        s1_ok = e_open is not None and str(e_open).startswith('[Errno 2]') and 'WinError' not in str(e_open)
        s2_ok = e_mk is not None and str(e_mk).startswith('[WinError 183]') and '[Errno' not in str(e_mk)
        man_ok = type(man) is ConnectionRefusedError and man.winerror is None and str(man) == '[Errno 10061] x'
        return s1_ok and s2_ok and man_ok and isinstance(e_open.strerror, str) and isinstance(e_mk.strerror, str)
    finally:
        rm_rf(td)


def route_os(fn):
    try:
        fn()
    except FileNotFoundError:
        return 'fnf'
    except PermissionError:
        return 'perm'
    except OSError:
        return 'oserr'
    return 'other'


def route_isdir_then_os(fn):
    try:
        fn()
    except IsADirectoryError:
        return 'isdir'
    except PermissionError:
        return 'perm'
    except OSError:
        return 'oserr'
    return 'other'


def check_except_clause_routing():
    def manual_boom():
        raise OSError('manual boom')
    td = tempfile.mkdtemp()
    try:
        sub = os.path.join(td, 'sub')
        os.mkdir(sub)
        with open(os.path.join(sub, 'k'), 'w') as f:
            f.write('1')
        p_f = os.path.join(td, 'f.txt')
        with open(p_f, 'w') as f:
            f.write('x')
        r1 = route_os(lambda: open(os.path.join(td, 'missing'), 'rb')) == 'fnf'
        r2 = route_os(lambda: open(td, 'rb')) == 'perm'
        r3 = route_os(lambda: os.mkdir(sub)) == 'oserr'
        r4 = route_os(lambda: os.rmdir(sub)) == 'oserr'
        r5 = route_os(lambda: os.listdir(p_f)) == 'oserr'
        r6 = route_os(manual_boom) == 'oserr'
        i1 = route_isdir_then_os(lambda: open(td, 'rb')) == 'perm'
        i2 = route_isdir_then_os(lambda: open(os.path.join(td, 'missing'), 'rb')) == 'oserr'
        hier = (
            IOError is OSError and issubclass(BrokenPipeError, ConnectionError)
            and issubclass(ConnectionRefusedError, ConnectionError) and issubclass(ConnectionResetError, ConnectionError)
            and not issubclass(FileNotFoundError, PermissionError) and not issubclass(NotADirectoryError, PermissionError)
        )
        return all([r1, r2, r3, r4, r5, r6, i1, i2, hier])
    finally:
        rm_rf(td)


def check_manual_oserror_errno_none_and_explicit_raise():
    def raise_msg():
        raise OSError('boom')

    def raise_two():
        raise OSError(errno.ENOENT, os.strerror(errno.ENOENT), 'logical.txt')

    def raise_sub():
        raise FileNotFoundError(errno.ENOENT, 'custom text', 'explicit.txt')

    e_msg = grab(raise_msg)
    e_two = grab(raise_two)
    e_sub = grab(raise_sub)
    return (
        type(e_msg) is OSError and e_msg.errno is None and e_msg.strerror is None
        and errno.errorcode.get(e_msg.errno, 'NO_CODE') == 'NO_CODE'
        and type(e_two) is FileNotFoundError and e_two.errno == 2 and e_two.filename == 'logical.txt' and e_two.winerror is None
        and type(e_sub) is FileNotFoundError and e_sub.strerror == 'custom text' and e_sub.filename == 'explicit.txt'
    )


def check_winerror_passed_as_errno_pitfall():
    td = tempfile.mkdtemp()
    try:
        d = os.path.join(td, 'd')
        os.mkdir(d)
        orig = grab(lambda: os.mkdir(d))
        good = OSError(orig.errno, orig.strerror)
        bad = OSError(orig.winerror, 'wrong slot')
        return (
            orig.errno == 17 and orig.winerror == 183 and type(orig) is FileExistsError
            and type(good) is FileExistsError and good.errno == 17 and good.winerror is None
            and type(bad) is OSError and not isinstance(bad, FileExistsError)
            and bad.errno == 183 and errno.errorcode.get(183) is None and bad.winerror is None
        )
    finally:
        rm_rf(td)


def check_errorcode_reverse_roundtrip_wsa():
    ukeys = [k for k in dir(errno) if k.startswith('E') and k.isupper()]
    e_consts_ok = len(ukeys) == 88 and all(isinstance(getattr(errno, k), int) for k in ukeys)
    ec = errno.errorcode
    shape_ok = (
        len(ec) == 101
        and all(isinstance(k, int) and isinstance(v, str) and (v.startswith('E') or v.startswith('WSA')) for k, v in ec.items())
        and all(getattr(errno, n, None) == c for c, n in ec.items())
    )
    wsa_ok = ec[10061] == 'WSAECONNREFUSED' and ec[10035] == 'WSAEWOULDBLOCK' and ec[2] == 'ENOENT' and ec[41] == 'ENOTEMPTY'
    hardcode_ok = ec[111] == 'EIDRM' and errno.EIDRM == 111 and errno.ENOTSUP == 129 and errno.EOPNOTSUPP == 10045 and errno.EAGAIN == 11 and errno.EWOULDBLOCK == 10035
    return e_consts_ok and shape_ok and wsa_ok and hardcode_ok


def check_socket_refused_attrs_and_linux_hardcode():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]
    s.close()
    c = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    c.settimeout(5)
    try:
        try:
            c.connect(('127.0.0.1', port))
            return False
        except ConnectionRefusedError as e:
            return (
                e.errno == 10061 and e.winerror == 10061 and e.errno != 111
                and e.filename is None and e.filename2 is None
                and str(e).startswith('[WinError 10061]') and len(e.strerror) > 0
                and errno.errorcode.get(e.errno) == 'WSAECONNREFUSED'
                and isinstance(e, ConnectionError) and isinstance(e, OSError)
            )
    finally:
        c.close()


def check_rename_two_paths_filename2():
    td = tempfile.mkdtemp()
    try:
        src_f = os.path.join(td, 'src.txt')
        with open(src_f, 'w') as f:
            f.write('data')
        dst_dir = os.path.join(td, 'dst_dir')
        os.mkdir(dst_dir)
        miss_src = os.path.join(td, 'missing_src.txt')
        new_dst = os.path.join(td, 'new_dst.txt')
        e_miss = grab(lambda: os.rename(miss_src, new_dst))
        e_coll = grab(lambda: os.rename(src_f, dst_dir))
        miss_ok = (
            type(e_miss) is FileNotFoundError and e_miss.errno == 2 and e_miss.winerror == 2
            and e_miss.filename == miss_src and e_miss.filename2 == new_dst and str(e_miss).startswith('[WinError 2]')
        )
        coll_ok = (
            type(e_coll) is FileExistsError and e_coll.errno == 17 and e_coll.winerror == 183
            and e_coll.filename == src_f and e_coll.filename2 == dst_dir and os.path.isfile(src_f)
        )
        e5 = OSError(2, 'm', 'A', 2, 'B')
        five_ok = e5.filename == 'A' and e5.filename2 == 'B' and e5.winerror == 2 and e5.errno == 2
        return miss_ok and coll_ok and five_ok
    finally:
        rm_rf(td)


def check_factory_rebuild_preserves_type_drops_winerror():
    td = tempfile.mkdtemp()
    try:
        sub = os.path.join(td, 'sub')
        os.mkdir(sub)
        with open(os.path.join(sub, 'k'), 'w') as f:
            f.write('x')
        f1 = os.path.join(td, 'file1.txt')
        with open(f1, 'w') as f:
            f.write('x')
        origs = [
            grab(lambda: open(os.path.join(td, 'missing'), 'rb')),
            grab(lambda: os.mkdir(sub)),
            grab(lambda: os.rmdir(sub)),
            grab(lambda: os.listdir(f1)),
        ]
        for orig in origs:
            if orig is None:
                return False
            rebuilt = OSError(orig.errno, orig.strerror)
            if not (
                type(rebuilt) is type(orig) and rebuilt.errno == orig.errno
                and rebuilt.winerror is None and rebuilt.args == (orig.errno, orig.strerror)
                and rebuilt.filename is None
            ):
                return False
        return True
    finally:
        rm_rf(td)


results = [
    ('adv_winerror_distinguishes_same_enoent2', safe(check_winerror_distinguishes_same_enoent2)),
    ('adv_listdir_and_chdir_on_file_enotdir20', safe(check_listdir_and_chdir_on_file_enotdir20)),
    ('adv_winerror_vs_errno_str_prefix', safe(check_winerror_vs_errno_str_prefix)),
    ('adv_except_clause_routing', safe(check_except_clause_routing)),
    ('adv_manual_oserror_errno_none_and_explicit_raise', safe(check_manual_oserror_errno_none_and_explicit_raise)),
    ('adv_winerror_passed_as_errno_pitfall', safe(check_winerror_passed_as_errno_pitfall)),
    ('adv_errorcode_reverse_roundtrip_wsa', safe(check_errorcode_reverse_roundtrip_wsa)),
    ('adv_socket_refused_attrs_and_linux_hardcode', safe(check_socket_refused_attrs_and_linux_hardcode)),
    ('adv_rename_two_paths_filename2', safe(check_rename_two_paths_filename2)),
    ('adv_factory_rebuild_preserves_type_drops_winerror', safe(check_factory_rebuild_preserves_type_drops_winerror)),
]
assert len(results) == 10 and all(v is True for _, v in results)
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_winerror_distinguishes_same_enoent2=true
adv_listdir_and_chdir_on_file_enotdir20=true
adv_winerror_vs_errno_str_prefix=true
adv_except_clause_routing=true
adv_manual_oserror_errno_none_and_explicit_raise=true
adv_winerror_passed_as_errno_pitfall=true
adv_errorcode_reverse_roundtrip_wsa=true
adv_socket_refused_attrs_and_linux_hardcode=true
adv_rename_two_paths_filename2=true
adv_factory_rebuild_preserves_type_drops_winerror=true
```

前四行围绕常量反查、同码异 `winerror` 与异常路由展开。`adv_winerror_distinguishes_same_enoent2=true` 发现三个不同操作——`open` 缺失文件、`os.mkdir` 缺父目录、`os.rmdir` 缺目录——抛出的类型全是 `FileNotFoundError` 且 `errno` 全为 2，但 `winerror` 分别为 `None`、`3`（路径未找到）和 `2`（文件未找到），三组 `(errno, winerror)` 组合两两不同（`os.listdir` 对缺失目录也是 winerror=3）。`adv_listdir_and_chdir_on_file_enotdir20=true` 展示反方向的误用：对普通文件调 `os.listdir` 或 `os.chdir` 都抛 `NotADirectoryError`，`errno` 为 20、`winerror` 为 267、`filename` 指向文件路径、`str(e)` 以 `[WinError 267]` 开头——说明 Windows 有 `NotADirectoryError`，只是它出现在目录级 Win32 函数上而非目录 `open` 上。`adv_winerror_vs_errno_str_prefix=true` 验证格式化规则只看 `winerror` 是否非空：手动 `OSError(10061, 'x')` 尽管是五位数 Winsock 值，`winerror` 为 `None` 时 `str(e)` 精确是 `'[Errno 10061] x'`；而 winerror=183 的真实异常 `str(e)` 以 `[WinError 183]` 开头且不含 `[Errno`。`adv_except_clause_routing=true` 的路由测试确认在 `FileNotFoundError`、`PermissionError`、`OSError` 顺序下，只有缺文件进 `fnf`、开目录进 `perm`，其余 `FileExistsError`、非空 `OSError`、`NotADirectoryError` 和手动单参 `OSError` 都落入通用 `OSError` 分支；继承关系上还核实了 `IOError is OSError` 为 True，`BrokenPipeError` 与两种连接异常都是 `ConnectionError` 子类。

第 5、6 行剖析主动抛出与参数槽位错位的后果。`adv_manual_oserror_errno_none_and_explicit_raise=true` 对比三种 `raise`：`raise OSError('boom')` 得到 `errno` 为 `None` 的普通 `OSError`，对它调 `errno.errorcode.get(e.errno, 'NO_CODE')` 能安全拿到 `'NO_CODE'`；`raise OSError(errno.ENOENT, ..., 'logical.txt')` 借工厂得到 `FileNotFoundError` 并带 `.filename`；直接 `raise FileNotFoundError(errno.ENOENT, 'custom text', 'explicit.txt')` 同样保留 `FileNotFoundError` 类型和自定义文本。`adv_winerror_passed_as_errno_pitfall=true` 用一个真实 `os.mkdir` 冲突证明传参槽位错位有多严重：用 `OSError(orig.errno, orig.strerror)` 重建还能保持 `FileExistsError` 类型，但若误把 `orig.winerror`（183）塞进第一参数 `errno` 槽位，`OSError(183, ...)` 的 `errno` 变成 183，类型退化成普通基类 `OSError`（不再是 `FileExistsError`），`winerror` 仍为 `None`，且 `errno.errorcode.get(183)` 返回 `None`——183 根本不属于 CRT errno 表。

第 7、8 行深入 `errorcode` 字典内部与网络硬编码误区。`adv_errorcode_reverse_roundtrip_wsa=true` 统计出 `E` 开头的大写常量共 **88** 个且全为 `int`，而 `errno.errorcode` 有 **101** 项（多出的项来自 `WSA` 命名空间）：字典所有键为 `int`、所有值以 `'E'` 或 `'WSA'` 开头，且全部 101 项执行 `getattr(errno, 名字) == 码` 都成立（100% 闭环）。然而同一数值多个名字时反查只保留一个代表：10061 反查结果是 `'WSAECONNREFUSED'` 而非 `'ECONNREFUSED'`，10035 反查为 `'WSAEWOULDBLOCK'`；此外实测 `ENOTSUP`（129）不等于 `EOPNOTSUPP`（10045），`EAGAIN`（11）也不等于 `EWOULDBLOCK`（10035），111 反查为 `'EIDRM'`。所以日志代码不能假定反查符号名一定等于你写代码时用的常量名。`adv_socket_refused_attrs_and_linux_hardcode=true` 再次在环回拒绝连接上核对 errno=winerror=10061、`filename` 与 `filename2` 全为 `None`、`errno != 111`、`str(e)` 前缀 `[WinError 10061]`——日志格式化若直接对网络异常的 `filename` 调字符串方法会立刻触发 `AttributeError`，必须先判空。

最后两行聚焦双路径属性与异常重建不变量。`adv_rename_two_paths_filename2=true` 证明双路径系统调用会同时填两个文件名字段：源文件缺失时 `os.rename` 抛 `FileNotFoundError`（errno=2、winerror=2），`.filename` 是源路径而 `.filename2` 是目标路径；把已存在文件重命名到已存在目录路径上时，Windows 抛 `FileExistsError`（errno=17、winerror=183），既不是 `IsADirectoryError` 也不报 `EISDIR`，并同时保留源、目标两个路径（源文件依然存在）。五参构造 `OSError(2, 'm', 'A', 2, 'B')` 进一步钉死位置参数顺序严格是 `errno`、`strerror`、`filename`、`winerror`、`filename2`。`adv_factory_rebuild_preserves_type_drops_winerror=true` 用不变量收尾：对四种真实捕获异常（含 `winerror` 为 183、145、267 的三例）分别执行两参 `OSError(orig.errno, orig.strerror)` 重建，结果的精确类型 `type(rebuilt) is type(orig)` **全部与原异常一致**（含基类 `OSError` 那例），但 `.winerror` 和 `.filename` 统统变回 `None`。这直接给出工程准则：工厂的映射键只有 `errno`，它能复原子类类型却不能复原 `winerror` 与 `filename`；二次包装异常时请用 `raise 新异常 from 原异常` 或传递原对象，不要丢掉原始上下文。

## 注意事项与适用边界

- errno 常量数值跨平台不通用：Windows 的 ENOTEMPTY 为 41、ECONNREFUSED 为 10061，代码里必须引用 errno.XXX 常量名或异常类型，绝不写死 39、111 这类平台数字。
- 在 Windows 上对目录执行 open 抛 PermissionError（EACCES=13）而非 IsADirectoryError；若只想区分目录与文件先调 os.path.isdir，捕获权限错误时注意这一歧义来源。
- winerror 并非在每台 Windows 机器或每种异常上都可移植使用：CRT 路径下它为 None，手动构造异常时它也是 None；日志结构化记录必须允许该字段为 None 并同时记录 errno。
- errno.errorcode 反查可能返回带 WSA 前缀的别名（如 10061 反查得 WSAECONNREFUSED），EAGAIN 与 EWOULDBLOCK 在 Windows 数值不同；不要假定反查名等于源码里写的宏名。

