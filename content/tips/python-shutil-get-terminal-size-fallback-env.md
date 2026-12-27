---
title: Python 终端尺寸实测：shutil 逐维回退与 os 非 TTY 报错
slug: python-shutil-get-terminal-size-fallback-env
summary: 实测终端尺寸获取的环境变量优先级、逐维独立回退与非 TTY 精确报错字段。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-24'
publishedAt: '2026-08-24'
tags:
- python
- shutil
- terminal
- stdlib
- cli
---

本篇实测 Python 标准库里获取终端窗口宽高的两层接口：带回退链的安全封装 `shutil.get_terminal_size` 与直接查询底层控制台的 `os.get_terminal_size`，把环境变量覆盖、逐维独立回退、零值与负数忽略、非 TTY 精确报错字段以及返回类型结构一次性讲清楚。

写命令行表格自动列宽、进度条、帮助信息折行或日志对齐工具时，本地交互终端里跑得好好的布局，一旦放进 CI 流水线、管道另一侧或重定向到普通文件，就会突然按默认宽度折行，甚至直接抛出 `OSError` 中断任务。根因是脚本的标准输出已经不再是交互终端句柄，操作系统控制台查询无从谈起。Python 在 `shutil` 与 `os` 两个模块分别提供了定位完全不同的入口：前者内置「环境变量优先、真实终端其次、兜底参数最后」的三级回退链，后者则只做一次硬查询、查不到就抛异常。理解这层分工，是避免在非交互环境踩坑的起点。

很多人误以为只要给 `shutil.get_terminal_size` 传了自定义回退值，环境变量失效时就会整整齐齐地回退到一对固定数字，或者把 `COLUMNS` 设成 `0` 就能拿到 0 列。我们在 Python 3.13.10 Windows 上用纯内存环境变量控制和普通临时文件描述符做了矩阵实测：列宽与行高是分开独立求值的。当 `COLUMNS` 为合法数字 `'100'` 而 `LINES` 是不可解析文本时，在自定义回退 `(77, 33)` 下拿到的不是 `(77, 33)`，而是混合元组 `(100, 33)`；当 `COLUMNS` 为 `'0'` 时这一维会被当成无效尺寸丢弃，单独回退到列回退值 `77`。环境变量解析遵循 `int()` 特征：空白与正号能过，负数与浮点样式被忽略。

返回值的结构与错误字段也有不少反直觉细节。`shutil.get_terminal_size` 返回的是 `os.terminal_size` 类型实例，虽然能像二元元组一样解包、按下标访问并读取 `.columns` 与 `.lines` 属性，但它是 C 层实现的序列类型而不是 Python `collections.namedtuple` 生成的类，实例上既没有 `_fields` 也没有 `_asdict` 属性。硬查询 `os.get_terminal_size` 用 `inspect.signature` 取签名会抛 `ValueError`；非 TTY 下抛出的 `OSError` 同时带 `errno` 为 `9` 与 `winerror` 为 `6`。结论均由布尔断言锁定。

## 操作与核心参数

下面这段核心代码自包含演示安全回退链与硬查询的差异：先在 `try` 块内成对设置或清除 `COLUMNS`、`LINES`，跑出六组固定整数元组，并断言 `.columns`、`.lines` 与下标一致。

后半段用普通文件描述符和标准输入、标准输出验证 `os.get_terminal_size` 在非 TTY 下抛出 `errno` 为 `9`、`winerror` 为 `6` 的 `OSError`，并核对反射差异，`finally` 恢复原环境变量。

```python
import inspect, os, shutil, tempfile
def put(d):
    for k, v in d.items():
        if v is None:
            os.environ.pop(k, None)
        else:
            os.environ[k] = v
def ose(fd, default_call=False):
    try:
        os.get_terminal_size() if default_call else os.get_terminal_size(fd)
        return False
    except OSError as e:
        return type(e).__name__ == 'OSError' and e.errno == 9 and e.winerror == 6
saved = {k: os.environ.get(k) for k in ('COLUMNS', 'LINES')}
try:
    def g(c, l, fb=(77, 33)):
        put({'COLUMNS': c, 'LINES': l})
        return shutil.get_terminal_size(fallback=fb)
    t1 = g('123', '45')
    assert tuple(t1) == (123, 45) and type(t1) is os.terminal_size and isinstance(t1, tuple)
    assert (t1.columns, t1.lines, t1[0], t1[1]) == (123, 45, 123, 45)
    c2 = tuple(g('100', 'not_a_number'))
    c3 = tuple(g('0', '50'))
    c4 = tuple(g('bad_c', 'bad_l'))
    put({'COLUMNS': None, 'LINES': None})
    c5 = tuple(shutil.get_terminal_size())
    c6 = tuple(shutil.get_terminal_size(fallback=(77, 33)))
    assert (c2, c3, c4, c5, c6) == ((100, 33), (77, 50), (77, 33), (80, 24), (77, 33))
    with tempfile.TemporaryDirectory() as td:
        fd = os.open(os.path.join(td, 'plain.txt'), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            ok_file = ose(fd)
        finally:
            os.close(fd)
    assert ok_file and ose(0) and ose(None, True)
    assert str(inspect.signature(shutil.get_terminal_size)) == '(fallback=(80, 24))'
    try:
        inspect.signature(os.get_terminal_size)
        sig_err = False
    except ValueError:
        sig_err = True
    assert sig_err and '/' in os.get_terminal_size.__text_signature__
finally:
    put(saved)
print('both_env=' + str(tuple(t1)))
print('partial_bad_lines=' + str(c2) + ' zero_columns=' + str(c3))
print('bad_both=' + str(c4) + ' no_env_default=' + str(c5))
print('no_env_custom=' + str(c6))
print('os_get_terminal_size_errno9_winerror6=True')
print('terminal_size_and_signature_checks=True')
```

| 本机实测结果与边界 | 默认行为与解析规则 | 本机实测结果与边界 |
|---|---|---|
| `shutil.get_terminal_size(fallback=(80, 24))` | `fallback` 是唯一参数，位置或关键字传参均可，默认元组 `(80, 24)` | 签名文本精确为 `(fallback=(80, 24))`，参数种类为普通位置或关键字参数 |
| `COLUMNS` 与 `LINES` 环境变量 | 分别控制列宽与行高，各自独立经 `int()` 解析，仅采纳正整数 | 两个都有效时压过自定义回退；一个非法时只回退对应那一维而不牵连另一维 |
| `COLUMNS` 与 `LINES` 零值负数空串 | 非正整数值不视为有效终端尺寸，交给下一级终端查询或回退补位 | `COLUMNS` 为 `0`、`-5` 或空串都触发列回退，但合法的另一维仍保留 |
| `COLUMNS` 与 `LINES` 零值负数空串组合 | 遵循 `int()` 十进制解析习惯：空白与正负号可识别，浮点与小数点不行 | 带空白的 `' 120 '` 得 `120`，`'+40'` 得 `40`；`'12.5'` 与 `'0x50'` 均被忽略 |
| 环境变量首尾空白、正负号与小数格式解析规则 | 作为最终兜底序列传入，内部据此构造 `os.terminal_size` 实例 | 列表 `[90, 40]` 可用；无终端时 `(0, 0)` 原样返回；传 `None` 抛 `TypeError` |
| `os.get_terminal_size` 与 `fd` 参数 | C 内置硬查询函数，`fd` 仅限位置参数，静态默认值标记无法直接表示 | 签名串含 `/` 且 `inspect.signature` 抛 `ValueError`；非 TTY 抛 `OSError` |
| 返回值类型 `os.terminal_size` | `tuple` 子类（C struct sequence），宽在前高在后，支持属性、下标与解包 | `.columns` 等于 `ts[0]`、`.lines` 等于 `ts[1]`，有 `n_fields` 但无 `_fields` 属性 |

## CI 重定向与本地终端共用的表格排版器

假设你在维护一个发布流水线里使用的命令行报表工具：开发同学在本机 Windows Terminal 里直接运行时，希望表格宽度跟随终端窗口自动伸缩、进度条按当前列数重绘；而在 GitHub Actions 或 Jenkins 里标准输出被重定向进日志收集管道，程序又必须稳定输出不折行、不越界的固定宽度文本，不能因为读不到控制台句柄直接崩溃退出。如果把尺寸获取写成直接调用 `os.get_terminal_size(1)`，在 CI 里第一行日志还没打印就会撞上 `OSError`；如果硬编码死宽度 `80`，在宽屏显示器上看长路径又太浪费横向空间。合理的结构就是把 `shutil.get_terminal_size` 作为统一入口，并显式传入贴合业务的最小可读版面，例如列数不低于一百列的回退元组。

具体落地时建议分三步走。第一步在程序入口处读取一次尺寸并缓存为不可变整数元组，用 `cols, lines = shutil.get_terminal_size(fallback=(110, 30))` 显式按「先列后行」解包，列宽计算只用 `cols`，不要只调用无参默认版本后才发现 CI 里恒为 80。第二步给排版层写纯函数测试：用上下文管理器在测试进程内临时设置 `COLUMNS` 与 `LINES`，跑完一组断言立刻在 `finally` 中恢复原值，分别覆盖双变量有效、单边非法、零值或负数、两个都未设置四种组合，断言返回的是精确整数元组而不是只判断大于零，这样混合回退 `(100, 33)` 这种真实行为才能变成已知契约。第三步针对调试现场排查宽度诡异的问题：当运维反馈「明明在真实终端里运行，表格却固定变成导出时的宽度」时，先让其在 shell 中检查是否 `export` 过 `COLUMNS` 或 `LINES`，因为环境变量优先级高于真实控制台查询，子进程会优先读到环境变量里的旧值。

如果业务还要求在非 TTY 重定向时把日志里的颜色控制序列一并关掉，可以把尺寸获取与流类型判断配合起来：尺寸用安全回退链拿整数，颜色开关另行根据输出流是否具备终端属性决定。这样职责清晰，既不会因为管道环境抛异常而中断报表生成，也不会因为把回退宽度当成真实窗口尺寸而在日志里误判用户屏幕大小。测试这套封装时不要在 CI 主进程里裸改 `os.environ` 后直接调用外部子进程而忘了恢复，否则会顺带影响后续子进程读到的环境快照。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import os
import shutil
import sys
import tempfile
from contextlib import contextmanager


@contextmanager
def env_pair(c, l):
    keys = ('COLUMNS', 'LINES')
    saved = {k: os.environ.get(k) for k in keys}
    try:
        for k, v in zip(keys, (c, l)):
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        yield
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def safe(fn):
    try:
        return fn() is True
    except Exception:
        return False


def check_sig():
    sig = inspect.signature(shutil.get_terminal_size)
    p = sig.parameters['fallback']
    with env_pair('9', '8'):
        a = shutil.get_terminal_size(fallback=(77, 33))
        b = shutil.get_terminal_size((77, 33))
    return (str(sig) == '(fallback=(80, 24))' and p.default == (80, 24)
            and p.kind is inspect.Parameter.POSITIONAL_OR_KEYWORD
            and tuple(a) == (9, 8) and tuple(a) == tuple(b))


def check_namedtuple():
    with env_pair('123', '45'):
        ts = shutil.get_terminal_size(fallback=(77, 33))
        cols, lines = ts
        return (type(ts) is os.terminal_size and type(ts).__name__ == 'terminal_size'
                and isinstance(ts, tuple) and tuple(ts) == (123, 45)
                and ts.columns == 123 and ts.lines == 45 and ts[0] == 123 and ts[1] == 45
                and (cols, lines) == (123, 45) and ts.n_fields == 2
                and not hasattr(ts, '_fields') and not hasattr(ts, '_asdict')
                and repr(ts) == 'os.terminal_size(columns=123, lines=45)')


def check_both_env():
    with env_pair('123', '45'):
        t1 = tuple(shutil.get_terminal_size(fallback=(77, 33)))
        t2 = tuple(shutil.get_terminal_size(fallback=(10, 5)))
    return t1 == (123, 45) and t2 == (123, 45)


def check_partial_bad_lines():
    with env_pair('100', 'not_a_number'):
        ts = shutil.get_terminal_size(fallback=(77, 33))
        return tuple(ts) == (100, 33) and ts.columns == 100 and ts.lines == 33


def check_both_bad_given_fallback():
    with env_pair('bad_c', 'bad_l'):
        a = tuple(shutil.get_terminal_size(fallback=(77, 33)))
        b = tuple(shutil.get_terminal_size(fallback=(64, 25)))
    return a == (77, 33) and b == (64, 25)


def check_zero_columns():
    with env_pair('0', '50'):
        ts = shutil.get_terminal_size(fallback=(77, 33))
        return tuple(ts) == (77, 50) and ts.columns != 0 and ts.columns == 77 and ts.lines == 50


def check_no_env_defaults():
    with env_pair(None, None):
        a = tuple(shutil.get_terminal_size())
        b = tuple(shutil.get_terminal_size(fallback=(77, 33)))
    return a == (80, 24) and b == (77, 33)


def oserr_fields(e):
    return (isinstance(e, OSError) and type(e).__name__ == 'OSError'
            and e.errno == 9 and type(e.errno) is int
            and e.winerror == 6 and type(e.winerror) is int)


def check_file_fd_oserror():
    with tempfile.TemporaryDirectory() as td:
        fd = os.open(os.path.join(td, 'plain.bin'), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            try:
                os.get_terminal_size(fd)
                return False
            except OSError as e:
                return oserr_fields(e)
        finally:
            os.close(fd)


def check_stdio_oserror():
    ok = True
    for args in ((), (0,)):
        try:
            os.get_terminal_size(*args)
            ok = False
        except OSError as e:
            ok = ok and oserr_fields(e)
    return ok


def check_os_sig_meta():
    try:
        inspect.signature(os.get_terminal_size)
        return False
    except ValueError:
        pass
    ts = os.get_terminal_size.__text_signature__
    return isinstance(ts, str) and ts == '($module, fd=<unrepresentable>, /)' and '/' in ts and 'fd=' in ts


def main():
    outer = {k: os.environ.get(k) for k in ('COLUMNS', 'LINES')}
    try:
        results = [
            ('sig_and_default_fallback_param', safe(check_sig)),
            ('terminal_size_struct_seq_fields', safe(check_namedtuple)),
            ('both_env_override_fallback', safe(check_both_env)),
            ('bad_lines_independent_column_env', safe(check_partial_bad_lines)),
            ('both_env_bad_uses_given_fallback', safe(check_both_bad_given_fallback)),
            ('zero_columns_ignored_lines_kept', safe(check_zero_columns)),
            ('no_env_default_vs_custom_fallback', safe(check_no_env_defaults)),
            ('file_fd_os_get_terminal_size_errno', safe(check_file_fd_oserror)),
            ('stdio_fd_os_get_terminal_size_errno', safe(check_stdio_oserror)),
            ('os_builtin_signature_value_error', safe(check_os_sig_meta)),
        ]
    finally:
        for k, v in outer.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
    keys = [k for k, _ in results]
    bad = [k for k, v in results if v is not True]
    if len(results) != 10 or len(set(keys)) != 10 or bad:
        sys.stderr.write('failed checks: ' + ','.join(bad) + '\n')
        sys.exit(1)
    sys.stdout.write(''.join(f'{k}=true\n' for k in keys))


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
sig_and_default_fallback_param=true
terminal_size_struct_seq_fields=true
both_env_override_fallback=true
bad_lines_independent_column_env=true
both_env_bad_uses_given_fallback=true
zero_columns_ignored_lines_kept=true
no_env_default_vs_custom_fallback=true
file_fd_os_get_terminal_size_errno=true
stdio_fd_os_get_terminal_size_errno=true
os_builtin_signature_value_error=true
```

![Python 终端尺寸实测：shutil 逐维回退与 os 非 TTY 报错 终端实测输出截图](/images/python-shutil-get-terminal-size-fallback-env-output.png)

先看基础脚本的前三个断言。`sig_and_default_fallback_param=true` 确认 `shutil.get_terminal_size` 的签名就是 `(fallback=(80, 24))`，唯一参数的默认值精确等于元组 `(80, 24)`，且参数种类是普通的「位置或关键字」参数，因此在设置好测试环境后传关键字形式与位置形式的调用结果完全一致。`terminal_size_struct_seq_fields=true` 固定了返回值结构：在 `COLUMNS` 与 `LINES` 分别为字符串 `'123'` 和 `'45'` 时，`tuple(ts)` 精确等于 `(123, 45)`，`type(ts) is os.terminal_size` 为真，实例同时满足 `isinstance(ts, tuple)`，`.columns` 等于 `ts[0]`、`.lines` 等于 `ts[1]`，解包得到的 `(cols, lines)` 顺序是列在前、行在后；同时它的 `n_fields` 等于 `2`，`repr` 文本是 `os.terminal_size(columns=123, lines=45)`，却没有 Python 命名元组常见的 `_fields` 和 `_asdict` 属性。`both_env_override_fallback=true` 进一步把回退参数分别换成 `(77, 33)` 和 `(10, 5)`，两次返回值都仍是 `(123, 45)`，铁证了环境变量优先级高于传入的回退参数，回退值只在后面环节失效时才登场。在真实终端里这一优先级同样成立：即便标准输出连在交互控制台上，只要导出了合法的 `COLUMNS` 和 `LINES`，读到的依然是环境变量数字而非窗口查询返回值，这也是部分远程登录或复用会话里尺寸「卡住不变」的常见来源。

第四到第六行揭示「逐维独立回退」这个最容易被写错的核心规则。`bad_lines_independent_column_env=true` 对应输入 `COLUMNS` 为 `'100'`、`LINES` 为 `'not_a_number'`：返回元组精确是 `(100, 33)` 而不是整对回退的 `(77, 33)`。这说明函数内部不是把两个环境变量绑在一起解析成一个二元组再统一做成败判定，而是分别求列数和行数：列维度拿到合法的 `100` 就直接锁定，行维度解析失败后去查询真实标准输出终端，在非 TTY 管道下查询失败才单独取回退元组的第二项 `33`，最终拼出宽度来自环境、高度来自回退的混合结果。`both_env_bad_uses_given_fallback=true` 把两维都设成不可解析文本，验证回退确实随你传入的参数走：传 `(77, 33)` 得 `(77, 33)`，改传 `(64, 25)` 就精确得 `(64, 25)`，证明回退值是如实透传而不是写死的常量。`zero_columns_ignored_lines_kept=true` 则锁定 `COLUMNS` 为 `'0'`、`LINES` 为 `'50'` 的情形，结果精确为 `(77, 50)`：宽度 `0` 被拒绝采纳并回退到列回退值 `77`，有效的行高 `50` 原样保留。

第七行解释为什么无 TTY 脚本里默认宽度总是 80。`no_env_default_vs_custom_fallback=true` 先删掉 `COLUMNS` 和 `LINES`，在 runner 的标准输出管道（非 TTY）下调用无参 `shutil.get_terminal_size()`，精确返回 `(80, 24)`；再传入自定义回退 `(77, 33)` 则返回 `(77, 33)`。也就是说「80 列 24 行」并不是偷偷探测到了某个隐藏控制台，而仅仅是签名里那个默认 `fallback` 参数的值。第八、九两行把安全封装与底层硬查询的差异落到实处：`file_fd_os_get_terminal_size_errno=true` 用一个新建普通磁盘文件的真实文件描述符调用 `os.get_terminal_size(fd)`，`stdio_fd_os_get_terminal_size_errno=true` 分别调用不传参的默认形式（默认查询标准输出）和显式传标准输入 `0` 的形式。三者全部抛出 `OSError`，类型名精确为 `'OSError'`，并且每个异常对象的 `.errno` 都是整数 `9`、`.winerror` 都是整数 `6`。在 Windows 上 `errno` 为 `9` 对应 C 运行时 `EBADF`，`winerror` 为 `6` 对应系统错误 `ERROR_INVALID_HANDLE`，两个字段同时填齐，不是只有其中一个。临时文件句柄都在临时目录清理前显式 `os.close`，不会在 Windows 上留下文件占用锁。

最后一行 `os_builtin_signature_value_error=true` 记录了一个冷门但稳定的反射差异：`os.get_terminal_size` 是用 C 实现的内置函数，虽然挂着字符串形式的 `__text_signature__` 属性（内容精确为 `($module, fd=<unrepresentable>, /)`，结尾斜杠表明 `fd` 是仅限位置参数），但因为默认值位置写着无法静态还原为 Python 对象的 `<unrepresentable>` 标记，`inspect.signature` 解析这段签名文本时会直接抛出 `ValueError`（典型提示为内置函数具有无效签名）。这提醒我们两件事：第一，给内置 C 函数写自省或自动文档生成工具时，不能假设 `inspect.signature` 永远成功，要捕获 `ValueError`；第二，`fd` 带位置限制标记，想传标准输入或普通文件句柄时按位置传参即可。而日常业务代码里只要目标是「尽量拿到可用尺寸、拿不到也不崩」，首选始终是外层包了环境变量与 `OSError` 捕获保护的 `shutil.get_terminal_size`，而不是裸调 `os.get_terminal_size` 再到处补丁式捕获异常。对于跨平台维护者还要补一句平台差异视角：上述 `errno` 为 `9` 与 `winerror` 为 `6` 是在 Windows 捕获非控制台句柄时由底层库同时填写的两个整数错误码字段，写跨平台代码时不应把 `winerror` 当成 POSIX 系统上也存在的通用属性来硬断言，而业务可移植逻辑只需依赖 `except OSError` 这一层类型约定即可；这也正说明为什么日常排版工具直接交给 `shutil.get_terminal_size` 比自己解释底层错误码省心。

## 常见报错与排查对照

下面把围绕 `shutil.get_terminal_size` 与 `os.get_terminal_size` 最常见的报错、布局错乱与反射误解整理成对照表，按现象定位原因后即可直接套用处理方法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| CI 日志里表格恒为 80 列宽 | 非 TTY 查询失败且无环境变量时，无参调用走默认回退 `(80, 24)` | 按业务版面显式传入 `fallback`，例如回退到 `(110, 30)` 控制换行 |
| 非交互管道里抛 `OSError` 崩溃 | 直接调用了不带回退保护的 `os.get_terminal_size` 查询非终端句柄 | 改用 `shutil.get_terminal_size`；确需硬查询时捕获 `OSError` 并核对错误码 |
| 只有行高发生回退而列宽保持不变 | 误以为环境变量必须成对有效，实际是逐维独立解析回退 | 按单维理解优先级，断言时用精确元组而不是只测某一维 |
| `COLUMNS` 设为 `0` 未生效 | 零宽度会被当成无效尺寸忽略，转而使用真实终端或回退列值 | 测试时预期回退列值；回退参数本身给 `(0, 0)` 则会原样保留 |
| `inspect.signature` 抛 `ValueError` | 对 C 内置函数 `os.get_terminal_size` 直接调用签名反射 | 捕获 `ValueError` 并读取 `__text_signature__`，位置传参不要按关键字传 `fd` |
| 访问 `_fields` 或 `_asdict` 报错 | 把 C 层 `os.terminal_size` 当成 Python `namedtuple` 子类使用 | 改用 `.columns`、`.lines`、`tuple(ts)` 或下标访问，不要依赖 `_fields` |
| 真实交互终端里仍读到固定旧列宽 | 父 shell 曾导出过 `COLUMNS` 或 `LINES` 覆盖终端查询 | 检查并取消导出环境变量，测试脚本务必用 `try/finally` 恢复环境 |

## 解析边界与回退参数的逐维精确契约

进阶脚本把镜头拉近到环境变量字符串解析与回退参数本身的边界：单设一维、零值出现在另一维、负数与空串、首尾空格与正号、浮点样式与十六进制样式，以及 `fallback` 传列表、传 `(0, 0)` 或负值元组、传 `None` 时的真实反应。

同时用一个嵌套两层的环境变量上下文管理器实测「先保存原值、退出逐层恢复」是否严格无泄漏。所有测试仍在非 TTY 捕获环境下进行，结果全部为固定整数元组或异常类型断言，不依赖当前机器屏幕尺寸，也不污染调用进程后续步骤。

```python
import os
import shutil
import sys
from contextlib import contextmanager


@contextmanager
def env_pair(c, l):
    keys = ('COLUMNS', 'LINES')
    saved = {k: os.environ.get(k) for k in keys}
    try:
        for k, v in zip(keys, (c, l)):
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        yield
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def safe(fn):
    try:
        return fn() is True
    except Exception:
        return False


def check_only_columns():
    with env_pair('120', None):
        ts = shutil.get_terminal_size(fallback=(77, 33))
        return tuple(ts) == (120, 33) and ts.columns == 120 and ts.lines == 33


def check_only_lines():
    with env_pair(None, '41'):
        ts = shutil.get_terminal_size(fallback=(77, 33))
        return tuple(ts) == (77, 41) and ts.columns == 77 and ts.lines == 41


def check_zero_lines():
    with env_pair('88', '0'):
        ts = shutil.get_terminal_size(fallback=(77, 33))
        return tuple(ts) == (88, 33) and ts.lines != 0 and ts.columns == 88


def check_negative_and_empty():
    with env_pair('-5', '40'):
        a = tuple(shutil.get_terminal_size(fallback=(77, 33)))
    with env_pair('', '40'):
        b = tuple(shutil.get_terminal_size(fallback=(77, 33)))
    return a == (77, 40) and b == (77, 40)


def check_space_and_plus():
    with env_pair(' 120 ', '+40'):
        ts = shutil.get_terminal_size(fallback=(77, 33))
    return tuple(ts) == (120, 40) and ts.columns == 120 and ts.lines == 40


def check_float_and_hex_ignored():
    with env_pair('12.5', '40'):
        a = tuple(shutil.get_terminal_size(fallback=(77, 33)))
    with env_pair('0x50', '40'):
        b = tuple(shutil.get_terminal_size(fallback=(77, 33)))
    return a == (77, 40) and b == (77, 40)


def check_fallback_list():
    with env_pair(None, None):
        ts = shutil.get_terminal_size(fallback=[90, 40])
        return type(ts) is os.terminal_size and tuple(ts) == (90, 40) and ts.columns == 90 and ts.lines == 40


def check_fallback_zero_neg_verbatim():
    with env_pair(None, None):
        a = tuple(shutil.get_terminal_size(fallback=(0, 0)))
        b = tuple(shutil.get_terminal_size(fallback=(-1, -2)))
    return a == (0, 0) and b == (-1, -2)


def check_fallback_none_typeerror():
    count = 0
    for call in (lambda: shutil.get_terminal_size(fallback=None), lambda: shutil.get_terminal_size(None)):
        try:
            call()
        except TypeError as e:
            if 'sequence' in str(e):
                count += 1
        except Exception:
            pass
    return count == 2


def check_scoped_restore():
    outer_snap = {k: os.environ.get(k) for k in ('COLUMNS', 'LINES')}
    inner_after = None
    with env_pair('11', '22'):
        with env_pair('33', '44'):
            inside = tuple(shutil.get_terminal_size(fallback=(77, 33)))
        after = (os.environ.get('COLUMNS'), os.environ.get('LINES'))
        inner_after = (inside == (33, 44) and after == ('11', '22'))
    end_snap = {k: os.environ.get(k) for k in ('COLUMNS', 'LINES')}
    return inner_after is True and end_snap == outer_snap


def main():
    outer = {k: os.environ.get(k) for k in ('COLUMNS', 'LINES')}
    try:
        results = [
            ('only_columns_set_lines_fallback', safe(check_only_columns)),
            ('only_lines_set_columns_fallback', safe(check_only_lines)),
            ('zero_lines_ignored_columns_kept', safe(check_zero_lines)),
            ('negative_and_empty_env_ignored', safe(check_negative_and_empty)),
            ('whitespace_and_plus_env_parsed', safe(check_space_and_plus)),
            ('float_and_hex_env_ignored', safe(check_float_and_hex_ignored)),
            ('fallback_list_sequence_accepted', safe(check_fallback_list)),
            ('fallback_zero_neg_used_verbatim', safe(check_fallback_zero_neg_verbatim)),
            ('fallback_none_raises_type_error', safe(check_fallback_none_typeerror)),
            ('scoped_env_restore_exact_prior', safe(check_scoped_restore)),
        ]
    finally:
        for k, v in outer.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
    keys = [k for k, _ in results]
    bad = [k for k, v in results if v is not True]
    if len(results) != 10 or len(set(keys)) != 10 or bad:
        sys.stderr.write('failed adv checks: ' + ','.join(bad) + '\n')
        sys.exit(1)
    sys.stdout.write(''.join(f'{k}=true\n' for k in keys))


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
only_columns_set_lines_fallback=true
only_lines_set_columns_fallback=true
zero_lines_ignored_columns_kept=true
negative_and_empty_env_ignored=true
whitespace_and_plus_env_parsed=true
float_and_hex_env_ignored=true
fallback_list_sequence_accepted=true
fallback_zero_neg_used_verbatim=true
fallback_none_raises_type_error=true
scoped_env_restore_exact_prior=true
```

前三行把逐维回退的单边组合补齐。`only_columns_set_lines_fallback=true` 只设置 `COLUMNS` 为 `'120'`、显式移除 `LINES`，自定义回退 `(77, 33)` 下返回精确元组 `(120, 33)`，说明列数直接采用环境变量而行数在环境变量缺失且终端查询失败后单独取回退第二项；`only_lines_set_columns_fallback=true` 做镜像测试，只设 `LINES` 为 `'41'` 得到 `(77, 41)`，方向感一目了然。`zero_lines_ignored_columns_kept=true` 验证零值忽略在另一维上同样成立：`COLUMNS` 为 `'88'`、`LINES` 为 `'0'` 得到 `(88, 33)`，行高 `0` 没有被当成合法高度返回，而是替换为回退行值 `33`。这三行与基础脚本的 `(100, 33)`、`(77, 50)` 拼在一起，构成完整的对称证据链：任何一维的规则互不串扰，只要本维环境变量解析不出正整数且当前标准输出不是可查询终端，那一维就落到 `fallback` 的对应位置分量上。

第四到第六行是字符串解析规则的精细刻度。`negative_and_empty_env_ignored=true` 测试 `COLUMNS` 为 `'-5'` 与空字符串两种情况，行高固定 `'40'`，两次结果都是 `(77, 40)`——负数 `-5` 虽然 `int()` 能解析出来，但因为不满足正整数尺寸条件依然被忽略，空串则在 `int()` 转换阶段就失败，二者殊途同归走列回退。这纠正了「只要不是 0 就能用」的粗糙猜测：有效条件是正整数而非仅仅非零。`whitespace_and_plus_env_parsed=true` 设置带首尾空白的 `' 120 '` 和带显式正号的 `'+40'`，结果精确是 `(120, 40)`，完全符合 Python 内置 `int()` 对十进制字符串先剥离首尾空白、再接受可选符号的行为。`float_and_hex_env_ignored=true` 则验证 `'12.5'` 和 `'0x50'` 放在 `COLUMNS` 里都返回 `(77, 40)`：`int('12.5')` 因小数点抛 `ValueError`，`int('0x50')` 在未指定基数 `16` 时同样抛 `ValueError`，解析失败的这一维安静落入回退，不会把异常抛给外层调用者。

第七到第九行专门解剖 `fallback` 参数自己的待遇，也是与前面环境变量规则反差最大的一组。`fallback_list_sequence_accepted=true` 在非 TTY 无环境变量下把 `fallback` 传成列表 `[90, 40]`，返回精确元组 `(90, 40)` 且类型仍是 `os.terminal_size`（`.columns` 与 `.lines` 分别等于 `90`、`40`），说明它不要求参数必须是 `tuple` 实例，只要是合适长度的序列就能用来构造返回值。`fallback_zero_neg_used_verbatim=true` 更加出乎意料：无环境变量非 TTY 下分别传 `(0, 0)` 与 `(-1, -2)` 作为回退元组，返回结果精确就是 `(0, 0)` 和 `(-1, -2)`！为什么环境变量里的 `'0'` 和 `'-5'` 被忽略，放进回退参数里却原样保留？因为正数过滤只发生在解析环境变量和终端查询那一层；回退参数是链条最后一环的兜底原料，函数直接用它构造 `os.terminal_size` 并返回，不再替你审查回退值本身是否大于零。因此给生产代码传回退值时应当自觉传合法正整数对，不要把脏兜底值喂进去。在实际封装时，如果你希望连回退值本身也保证是正整数，可以在外层再做一道 `max(20, int(fb[0]))` 之类的业务下限保护，但那是应用层的职责，不能反过来期待标准库替你截断 `fallback` 里的数字。`fallback_none_raises_type_error=true` 对关键字形式和位置形式的 `None` 各测一次，两者都抛出 `TypeError`，且异常消息里包含 `'sequence'` 字样——底层构造器收到 `None` 时无法当作序列解包。

最后一行 `scoped_env_restore_exact_prior=true` 验证的是测试与库代码的卫生纪律。测试里外层上下文先把两个变量临时设为 `'11'` 与 `'22'`，内层再改成 `'33'` 与 `'44'` 并断言内层尺寸为 `(33, 44)`；内层退出后立刻检查两个变量的当前字符串，必须精确回到 `'11'` 和 `'22'`，而不是内层进入前的全局空值或某种默认值；最外层退出后再把两个键的当前值与进入外层前的完整快照字典做相等比较。结果两个条件同时成立，说明「记录本层进入前原值、`finally` 中按原值是 `None` 就 `pop` 删除、非 `None` 就赋回原字符串」这一模式在嵌套调用下严格幂等。对于写 pytest 夹具或封装 CLI 配置库的开发者，这个模式比事后统一 `os.environ.pop` 安全得多：在测试进程或交互式内核里，粗暴删光环境变量本身也是一种污染环境的行为。另外两处环境快照对比都没有依赖外层进程原本是否设置了 `COLUMNS`，因此无论这台机器环境干净与否、还是从其他测试套件串行跑进来，这条断言的结论都恒定成立，不会因为外部环境不同而出现偶发红测。综合全部二十个断言可以看到，`shutil.get_terminal_size` 非常适合做 CLI 默认尺寸入口，而你要在代码评审里守住的只有三条：传符合业务下限的回退值、按先列后行顺序读取、测试时完整恢复原环境变量。再补充一个工程观察：这套规则全部基于进程级环境变量与标准输出句柄状态，不需要网络、不需要管理员权限，也不读取注册表或修改控制台模式，因此在受限容器、CI 沙箱或普通用户权限的构建机上都表现一致；把这几组精确元组写成单元测试的固定期望，比断言「宽度大于零」之类宽泛不等式能更早抓住封装层改错参数顺序的回归。

## 注意事项与适用边界

- 返回的 `os.terminal_size` 顺序固定是列在前、行在后，解包请写 `cols, lines = ts`，不要按屏幕坐标习惯写成先行后列。
- `os.get_terminal_size` 的 `fd` 是仅限位置参数，在非 TTY 管道或普通文件上会抛出 `errno` 为 `9`、`winerror` 为 `6` 的 `OSError`，业务层优先用 `shutil` 封装。
- 环境变量 `COLUMNS` 与 `LINES` 一旦被父 shell 导出就会压过真实终端宽度；自动化测试修改它们时必须用 `try/finally` 恢复原值或删除状态。
- 回退参数 `fallback` 本身是最后兜底序列，传 `(0, 0)` 或负值元组在无终端时会被原样保留，业务调用方应主动传正整数回退对。

