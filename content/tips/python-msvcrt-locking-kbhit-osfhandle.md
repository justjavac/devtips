---
title: Python msvcrt 文件字节锁、文本换行扩展与句柄转换实测
slug: python-msvcrt-locking-kbhit-osfhandle
summary: msvcrt 锁按当前偏移与 fd 生效，O_TEXT 写换行会扩成 CRLF 且返回原字节数
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-26'
publishedAt: '2026-08-26'
tags:
- python
- msvcrt
- windows
- filelock
- c-runtime
---

在 Windows 上用 Python 操控底层文件描述符、字节区间锁与 Win32 句柄转换时，msvcrt 是标准库里最贴近 C 运行时的入口，但常量归属、换行翻译和解锁定位规则处处反直觉。

很多开发者第一次写文件锁时会顺手写出 msvcrt.LK_NBLCK 配 msvcrt.O_BINARY 的组合，结果直接撞上 AttributeError：msvcrt 里只定义了 LK_* 这一组锁模式常量，文件翻译模式常量 O_BINARY 与 O_TEXT 其实在 os 模块上，数值分别是 32768 和 16384，正确调用姿势是 msvcrt.setmode(fd, os.O_BINARY)。文本模式还有一个更隐蔽的坑：对含一个换行符的 3 字节内容调用 os.write，函数返回 3，磁盘上的 fstat 大小却是 4，因为 CRT 文本层把换行符扩展成了两个字符，而返回给调用方的仍是原始缓冲区字节数。本文后面会用独立的临时文件对照实验，把写返回值、磁盘字节数与读回字节逐一摆开对照，让你看清为什么按字节切分的二进制协议文件必须显式切二进制模式。

msvcrt.locking 做的是细粒度字节区间锁，而不是常见的「给整个文件加一把锁」。它从当前文件指针位置起算锁区间，加锁成功返回 None 且文件指针位置保持不变；不同 fd 的重叠区间互斥并抛 errno 为 13 的 PermissionError，不重叠甚至首尾相接的区间可以并存。最容易踩的解锁陷阱是：解锁同样按当前文件偏移定位，业务读写把指针挪走之后直接调 LK_UNLCK 会解错区间并报错，而且解锁失败并不会把原来的锁释放掉。不仅如此，锁的归属绑定在具体 fd 上，换另一个 fd 去尝试释放同一段字节区间也会被拒绝，这些反直觉边界都会在进阶实验里用第三描述符交叉验证给你看。

本文所有结论都在 Python 3.13.10 Windows 上用独立临时文件与两个以上独立打开的文件描述符反复实跑验证：basic 脚本覆盖常量精确值、公开函数清单、模式转换三组数字、句柄转换异常字段与非交互键盘命中返回类型；adv 脚本专门压测半开区间相接边界、部分重叠、跨描述符解锁、同描述符多区间独立解锁、所有权移交与 finally 清理无残留闭环。全程不碰带内部重试的阻塞式锁、不调用任何控制台阻塞读字符函数，也不打印或硬编码比较不稳定的 Win32 句柄数值，所有文件和锁都在受控的临时目录与 finally 块里干净收尾。

## 操作与核心参数

这段核心代码在临时目录里演示 msvcrt 四个核心面：五个 LK_* 常量值与 O_BINARY、O_TEXT 在 os 上的归属；二进制与文本模式写 b'a\nb' 的写入数、磁盘大小、读回对照；两个 fd 的重叠冲突、不重叠并存与解锁重锁；以及 get_osfhandle 对有效与已关闭 fd 的差异和 kbhit 类型，锁与句柄均在 finally 中释放。

```python
import os, tempfile, msvcrt
def show(name, cond): assert cond, name; print(name + '=True')
def lock(held, fd, off, n): os.lseek(fd, off, os.SEEK_SET); msvcrt.locking(fd, msvcrt.LK_NBLCK, n); held.append((fd, off, n))
def unlock(held, fd, off, n): os.lseek(fd, off, os.SEEK_SET); msvcrt.locking(fd, msvcrt.LK_UNLCK, n); held.remove((fd, off, n))
lk = sorted((k, getattr(msvcrt, k)) for k in ('LK_UNLCK', 'LK_LOCK', 'LK_NBLCK', 'LK_RLCK', 'LK_NBRLCK'))
show('lk_values_exact', lk == [('LK_LOCK', 1), ('LK_NBLCK', 2), ('LK_NBRLCK', 4), ('LK_RLCK', 3), ('LK_UNLCK', 0)])
show('mode_consts_on_os_only', os.O_BINARY == 32768 and os.O_TEXT == 16384 and not hasattr(msvcrt, 'O_BINARY'))
with tempfile.TemporaryDirectory() as td:
    res = {}
    for tag, mode in (('bin', os.O_BINARY), ('txt', os.O_TEXT)):
        fd = os.open(os.path.join(td, tag + '.dat'), os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o666)
        try:
            prev = msvcrt.setmode(fd, mode)
            w = os.write(fd, b'a\nb'); sz = os.fstat(fd).st_size; os.lseek(fd, 0, os.SEEK_SET)
            res[tag] = (type(prev) is int, w, sz, os.read(fd, 32))
        finally:
            os.close(fd)
    show('binary_write_disk_read_all_3', res['bin'] == (True, 3, 3, b'a\nb'))
    show('text_write_3_disk_4_read_back', res['txt'] == (True, 3, 4, b'a\nb'))
    p = os.path.join(td, 'lock.dat')
    with open(p, 'wb') as f: f.write(b'0123456789abcdef')
    fd1, fd2 = os.open(p, os.O_RDWR), os.open(p, os.O_RDWR); held = []
    try:
        lock(held, fd1, 0, 4)
        try:
            lock(held, fd2, 0, 4); overlap_ok = False
        except PermissionError as e:
            overlap_ok = (e.errno == 13 and getattr(e, 'winerror', None) is None)
        show('overlap_denied_eacces_13', overlap_ok and len(held) == 1)
        lock(held, fd2, 8, 4)
        show('disjoint_8_to_12_coexists', os.lseek(fd2, 0, os.SEEK_CUR) == 8 and len(held) == 2)
        unlock(held, fd1, 0, 4); lock(held, fd2, 0, 4)
        show('relock_after_unlock_ok', held == [(fd2, 8, 4), (fd2, 0, 4)])
        h = msvcrt.get_osfhandle(fd1)
        show('osfhandle_positive_int', type(h) is int and h > 0)
    finally:
        for fd, off, n in list(reversed(held)):
            try: os.lseek(fd, off, os.SEEK_SET); msvcrt.locking(fd, msvcrt.LK_UNLCK, n)
            except OSError: pass
        os.close(fd1); os.close(fd2)
    fd3 = os.open(p, os.O_RDWR); os.close(fd3)
    try:
        msvcrt.get_osfhandle(fd3); closed_ok = False
    except OSError as e:
        closed_ok = e.errno == 9 and getattr(e, 'winerror', None) is None
    show('closed_fd_errno_9_no_winerror', closed_ok)
kb = msvcrt.kbhit()
show('kbhit_returns_plain_int', type(kb) is int and not isinstance(kb, bool))
```

| 实测行为与使用边界 | 所在模块与精确取值 | 实测行为与使用边界 |
|---|---|---|
| `LK_NBLCK` 非阻塞排他写锁模式 | msvcrt 公开整型常量，值为 2，非阻塞排他写锁模式 | 冲突时立即抛 PermissionError 不等待；成功返回 None，锁区间从当前文件指针位置起算 |
| `LK_UNLCK` 释放字节区间锁模式 | msvcrt 公开整型常量，值为 0，用于释放字节区间锁 | 先 lseek 回原加锁起点再调用；偏移不对或非属主 fd 会报错且原锁仍然保留 |
| `LK_LOCK` 与 `LK_RLCK` 阻塞锁 | msvcrt 整型常量，值分别为 1 和 3，属于阻塞式锁模式 | CRT 内部带重试等待机制，无人值守脚本可能卡住数秒；自控退避建议改用非阻塞模式 |
| `LK_NBRLCK` 非阻塞读锁常量值 | msvcrt 整型常量，值为 4，非阻塞读锁对应的常量编号 | 本机确认常量名与整数值属于 LK_* 五常量集合；本篇加锁矩阵实测只用非阻塞写锁与解锁 |
| `os.O_BINARY` 二进制模式常量 | 定义在 os 模块上，整数值为 32768，不在 msvcrt 上 | 传给 msvcrt.setmode 后字节透明不换行扩展，写 3 字节 fstat 为 3、读回也是 3 |
| `os.O_TEXT` 文本翻译模式常量 | 定义在 os 模块上，整数值为 16384，也是 os.open 默认模式 | 写入 LF 会转成 CRLF 落盘使磁盘多 1 字节，setmode 返回先前模式整数供事后恢复 |
| `msvcrt.get_osfhandle` 转换函数 | 输入 CRT 文件描述符 fd，返回 Win32 句柄整数值 | 有效 fd 返回正 int；fd 已关闭时抛 OSError 且 errno 为 9、winerror 为 None |
| `msvcrt.kbhit` 键盘命中检查函数 | 无参数键盘命中检查函数，直接透传 C 层整型结果 | 非交互管道环境返回 int 类型 0 而不是 bool；判断按键用真值，写 is True 会失效 |

## 多进程分片写同一数据文件的槽位加锁场景

设想一个只在 Windows 上运行的本地采集程序：两个或多个进程同时往同一个预分配的固定宽度数据文件里写各自的槽位记录，每个槽位固定 4096 字节，进程 i 负责第 i 号槽位，不能互相覆盖对方正在写入的字节段。这种场景最忌讳用整文件互斥锁把所有写入串行化，也忌讳用普通文本模式随手写数据，所以底层方案选择 os.open 配合 os.O_RDWR 打开文件、msvcrt.locking 按槽位区间加非阻塞排他写锁，再用 os.lseek 加 os.write 精确写入指定区段。进程之间不共享 Python 层的文件对象，而是各自持有一个独立的 CRT 文件描述符 fd，内核为每个打开描述符维护独立的文件读写位置，这样进程 A 把指针移到槽位 3 不会把进程 B 在槽位 7 的位置带偏。调试或定位某次锁失败时，也只需要看各自 fd 的偏移和区间端点，不必去猜全局文件状态。

开工前先把文件格式定成纯字节协议：用固定结构体打包二进制记录并显式 setmode 切到 os.O_BINARY。为什么这一步不能省？实测表明在默认文本模式下写含换行符的字节流，os.write 报告写入 3 字节时磁盘已经变成 4 字节，读回又被折叠回 3 字节——写入方按返回值累加偏移去切下一槽位时，落盘位置就会和预期偏移错开，槽位边界彻底乱套。切到 O_BINARY 后 write 返回值、fstat 大小与读回长度严格一致，槽位起点 slot_index 乘槽位大小的算术关系才成立。文件本身也先按总槽位数一次性预分配填满固定字节并关闭初始化句柄，保证后续测试与写入期间 st_size 稳定不被截断或追加改变。

运行时加锁流程固定为四步：先算好本槽位偏移 off 和长度 n，调 os.lseek 把 fd 指到 off；调用 msvcrt.locking(fd, msvcrt.LK_NBLCK, n)，只有成功返回后才把 (fd, off, n) 追加进自己的 held 列表；如果抛出 PermissionError 且 errno 等于 errno.EACCES（数值 13），说明另一进程正持有重叠区间，捕获后在应用层按自己的退避策略稍后重试，绝不去解锁一把根本没拿到的锁；写入完成后先 lseek 回 off 再调 LK_UNLCK，解锁成功才把该项从 held 移除。外层再用 try/finally 做兜底：无论业务循环中哪一步抛异常，finally 里遍历 held 剩余项逐项 lseek 回各自记录的 off 执行 LK_UNLCK（每项解锁包一层 try/except OSError 忽略重复解锁），清空列表后再统一 os.close 所有 fd。我们在 adv 脚本里专门验证了这套 held 记账法：两段或多段锁可以挂在同一个 fd 上互不干扰地单独释放，跨 fd 解锁和错偏移解锁都会被拒绝且原锁不丢，内层 finally 清理完毕后第三 fd 能立即把所有原区间全部重新锁上，证明没有一把锁漏解残留，临时目录也不会因为句柄未关或锁未解而清理失败。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import errno
import os
import tempfile
import msvcrt

results = []


def record(key, fn):
    try:
        ok = fn() is True
    except Exception:
        ok = False
    results.append((key, ok))


def lock_range(held, fd, off, n):
    os.lseek(fd, off, os.SEEK_SET)
    r = msvcrt.locking(fd, msvcrt.LK_NBLCK, n)
    held.append((fd, off, n))
    return r


def unlock_range(held, fd, off, n):
    os.lseek(fd, off, os.SEEK_SET)
    r = msvcrt.locking(fd, msvcrt.LK_UNLCK, n)
    if (fd, off, n) in held:
        held.remove((fd, off, n))
    return r


def cleanup_all(held, fds):
    for fd, off, n in list(reversed(held)):
        try:
            os.lseek(fd, off, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, n)
        except OSError:
            pass
    held.clear()
    for fd in fds:
        try:
            os.close(fd)
        except OSError:
            pass


def c_lk_consts():
    d = {k: v for k, v in vars(msvcrt).items() if k.startswith('LK_')}
    expected = [('LK_LOCK', 1), ('LK_NBLCK', 2), ('LK_NBRLCK', 4), ('LK_RLCK', 3), ('LK_UNLCK', 0)]
    return sorted(d.items()) == expected and len(d) == 5 and all(type(v) is int for v in d.values())


def c_mode_ns():
    if hasattr(msvcrt, 'O_BINARY') or hasattr(msvcrt, 'O_TEXT'):
        return False
    try:
        _ = msvcrt.O_BINARY
        return False
    except AttributeError:
        pass
    return os.O_BINARY == 32768 and os.O_TEXT == 16384 and type(os.O_BINARY) is int and type(os.O_TEXT) is int


def c_public_names():
    names = sorted(n for n in dir(msvcrt) if not n.startswith('_') and not n.isupper())
    expected = ['GetErrorMode', 'SetErrorMode', 'get_osfhandle', 'getch', 'getche', 'getwch', 'getwche',
                'heapmin', 'kbhit', 'locking', 'open_osfhandle', 'putch', 'putwch', 'setmode', 'ungetch', 'ungetwch']
    return names == expected and all(callable(getattr(msvcrt, n)) for n in expected)


def c_kbhit():
    kb = msvcrt.kbhit()
    return type(kb) is int and not isinstance(kb, bool) and kb == 0 and (not kb)


def c_binary_mode():
    with tempfile.TemporaryDirectory() as td:
        fd = os.open(os.path.join(td, 'b.dat'), os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o666)
        try:
            prev = msvcrt.setmode(fd, os.O_BINARY)
            w = os.write(fd, b'a\nb')
            sz = os.fstat(fd).st_size
            pos = os.lseek(fd, 0, os.SEEK_SET)
            rb = os.read(fd, 32)
            return type(prev) is int and prev == os.O_TEXT and w == 3 and sz == 3 and pos == 0 and rb == b'a\nb' and len(rb) == 3
        finally:
            os.close(fd)


def c_text_mode():
    with tempfile.TemporaryDirectory() as td:
        fd = os.open(os.path.join(td, 't.dat'), os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o666)
        try:
            prev = msvcrt.setmode(fd, os.O_TEXT)
            w = os.write(fd, b'a\nb')
            sz = os.fstat(fd).st_size
            os.lseek(fd, 0, os.SEEK_SET)
            rb = os.read(fd, 32)
            msvcrt.setmode(fd, os.O_BINARY)
            os.lseek(fd, 0, os.SEEK_SET)
            raw = os.read(fd, 32)
            return (type(prev) is int and w == 3 and sz == 4 and rb == b'a\nb' and len(rb) == 3
                    and raw == b'a\r\nb' and raw.hex() == '610d0a62' and os.fstat(fd).st_size == 4)
        finally:
            os.close(fd)


def c_setmode_roundtrip():
    with tempfile.TemporaryDirectory() as td:
        fd = os.open(os.path.join(td, 'rt.dat'), os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o666)
        try:
            prev = msvcrt.setmode(fd, os.O_BINARY)
            mid = msvcrt.setmode(fd, os.O_TEXT)
            back = msvcrt.setmode(fd, prev)
            w = os.write(fd, b'x\ny')
            sz = os.fstat(fd).st_size
            return prev == 16384 and mid == 32768 and back == 16384 and w == 3 and sz == 4
        finally:
            os.close(fd)


def c_osfhandle_ok():
    with tempfile.TemporaryDirectory() as td:
        fd = os.open(os.path.join(td, 'h.dat'), os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o666)
        try:
            h = msvcrt.get_osfhandle(fd)
            return type(h) is int and isinstance(h, int) and not isinstance(h, bool) and h > 0
        finally:
            os.close(fd)


def c_osfhandle_closed():
    with tempfile.TemporaryDirectory() as td:
        fd = os.open(os.path.join(td, 'hc.dat'), os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o666)
        os.close(fd)
        try:
            msvcrt.get_osfhandle(fd)
            return False
        except OSError as e:
            return type(e) is OSError and e.errno == 9 and e.errno == errno.EBADF and getattr(e, 'winerror', None) is None


def c_lock_pos_unchanged():
    with tempfile.TemporaryDirectory() as td:
        p = os.path.join(td, 'lk.dat')
        with open(p, 'wb') as f:
            f.write(b'0123456789abcdef')
        fd = os.open(p, os.O_RDWR)
        held = []
        try:
            os.lseek(fd, 4, os.SEEK_SET)
            pb = os.lseek(fd, 0, os.SEEK_CUR)
            r = lock_range(held, fd, 4, 4)
            pa = os.lseek(fd, 0, os.SEEK_CUR)
            u = unlock_range(held, fd, 4, 4)
            return pb == 4 and pa == 4 and r is None and u is None and held == [] and os.fstat(fd).st_size == 16
        finally:
            cleanup_all(held, [fd])


for key, fn in [
    ('lk_constants_exact', c_lk_consts),
    ('mode_consts_on_os_not_msvcrt', c_mode_ns),
    ('public_functions_list_exact', c_public_names),
    ('kbhit_int_zero_noninteractive', c_kbhit),
    ('binary_mode_three_counts_match', c_binary_mode),
    ('text_mode_crlf_expand_and_fold', c_text_mode),
    ('setmode_prev_mode_roundtrip', c_setmode_roundtrip),
    ('osfhandle_valid_positive_int', c_osfhandle_ok),
    ('osfhandle_closed_errno9_no_winerror', c_osfhandle_closed),
    ('lock_nblck_ret_none_cursor_kept', c_lock_pos_unchanged),
]:
    record(key, fn)

assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
lk_constants_exact=true
mode_consts_on_os_not_msvcrt=true
public_functions_list_exact=true
kbhit_int_zero_noninteractive=true
binary_mode_three_counts_match=true
text_mode_crlf_expand_and_fold=true
setmode_prev_mode_roundtrip=true
osfhandle_valid_positive_int=true
osfhandle_closed_errno9_no_winerror=true
lock_nblck_ret_none_cursor_kept=true
```

![Python msvcrt 文件字节锁、文本换行扩展与句柄转换实测 终端实测输出截图](/images/python-msvcrt-locking-kbhit-osfhandle-output.png)

`lk_constants_exact=true` 和 `mode_consts_on_os_not_msvcrt=true` 先把最容易混淆的两个命名空间钉死。msvcrt 上以 LK_ 开头的公开常量只有 5 个且值全部是纯 int：LK_LOCK 为 1、LK_NBLCK 为 2、LK_NBRLCK 为 4、LK_RLCK 为 3、LK_UNLCK 为 0；按字典序 sorted 后得到的精确顺序是 LK_LOCK、LK_NBLCK、LK_NBRLCK、LK_RLCK、LK_UNLCK，注意 LK_NBLCK 排在 LK_NBRLCK 前面是因为逐字符比较到第 5 位时 L 的码位小于 R，而不是按数值大小排。与此同时 hasattr 检查确认 msvcrt 模块上既没有 O_BINARY 也没有 O_TEXT，直接读 msvcrt.O_BINARY 属性确实抛出 AttributeError；真正的常量挂在 os 模块上，os.O_BINARY 精确等于 32768、os.O_TEXT 精确等于 16384 且类型都是 int。记住口诀：锁模式常量找 msvcrt.LK_，翻译模式常量找 os.O_，再把 os 上的常量传给 msvcrt.setmode。

`public_functions_list_exact=true` 与 `kbhit_int_zero_noninteractive=true` 给出了模块功能边界和键盘检查的真实返回类型。脚本对 dir(msvcrt) 过滤掉下划线开头和大写常量名后排序，得到精确 16 个公开函数名列表并逐一确认可调用：其中混着 GetErrorMode、SetErrorMode 这种大写驼峰命名和 locking、setmode、kbhit 等全小写 C 风格命名；列表里的 getch、getche、getwch、getwche、ungetch、ungetwch 以及 putch、putwch 属于控制台字符读写族，依赖真实控制台句柄，在管道重定向或无人值守环境下可能抛错或行为受限，所以本篇脚本刻意一个都没调用。kbhit 本身在非交互运行环境中瞬间返回，实测 type(kb) 精确为 int、isinstance(kb, bool) 为 False、数值等于 0 且布尔上下文为假——它把 C 语言 _kbhit 的 int 原样透传回来，即使按键命中时返回的也是非零 int 而不是 Python 的 True，因此用 is True 判断「有按键」永远为 False，正确写法是 if msvcrt.kbhit(): 或 kb != 0。

`binary_mode_three_counts_match=true` 和 `text_mode_crlf_expand_and_fold=true` 是全文最直观的铁证对照。两组测试都在独立临时文件上用原始缓冲区 b'a\nb'（只有字符 a、一个 LF 换行和字符 b，共 3 字节）写入。切到 os.O_BINARY（32768）后，os.write 返回 3、os.fstat 的 st_size 是 3、lseek 回 0 后 os.read 读回 b'a\nb' 且长度为 3，三个数字严丝合缝。切到 os.O_TEXT（16384）后写同样的 3 字节：os.write 返回值依然是 3，但磁盘文件大小 st_size 变成了 4！脚本随后在不关文件的情况下先把模式切到 O_BINARY 再定位到 0 读原始字节，拿到精确为 b'a\r\nb'（十六进制 610d0a62，长度 4）的落盘内容；而在保持文本模式时定位到 0 读回，拿到的又是 b'a\nb'、长度 3。原因在于 CRT 的文本层在 _write 里把每个换行符展开成 CRLF 写入操作系统文件，返回给调用者的却只是输入缓冲区长度 3；_read 在文本模式下又把磁盘上的 CRLF 折叠回 LF 交还 Python，所以「写 3、盘 4、读回 3」不是文件系统抖动，而是确定性的 C 运行时换行翻译规则。

`setmode_prev_mode_roundtrip=true` 与 `osfhandle_valid_positive_int=true` 验证了模式保存恢复和句柄转换的正向行为。setmode 的返回值不是 None 而是「先前的模式整数」：本机通过 os.open 新建文件描述符时默认处于文本模式，所以第一次 setmode 切到 O_BINARY 时返回的 prev 精确为 16384（即 os.O_TEXT），随后再切到 O_TEXT 返回 32768（先前的 O_BINARY），第三次用 prev 恢复后又返回 16384；更重要的是恢复 prev 之后再写入 b'x\ny'，磁盘大小确实变成 4 字节，证明文件描述符的运行时翻译模式被真实改回而不是返回值造假。get_osfhandle 对正常打开的 fd 返回 Win32 原生句柄的整数值，测试同时确认 type(h) 精确为 int、不是 bool 子类且数值大于 0。Windows 句柄数值由内核分配、每次运行都可能不同，因此脚本只断言类型和正值范围，绝不把句柄数值硬编码比较或打印到输出里，保证输出逐字节稳定。

`osfhandle_closed_errno9_no_winerror=true` 和 `lock_nblck_ret_none_cursor_kept=true` 则揭示了 CRT 错误字段与锁操作的基础契约。对已 os.close 关闭的文件描述符再调 get_osfhandle，抛出的是精确的 OSError 类型（type(e) is OSError，不是 PermissionError 等其他子类），其 errno 属性精确等于整数 9、与 errno.EBADF 常量一致，而 getattr(e, 'winerror', None) 精确为 None。这点在 Windows 排错中非常关键：经过 Microsoft CRT 层自检 fd 有效性产生的错误只设置 C 运行时 errno（EBADF 为 9），不会填写 Win32 扩展错误码 winerror，所以异常处理逻辑不要只盯着 winerror 做判断。锁基础契约方面，脚本在偏移 4 处对 16 字节文件用 LK_NBLCK 加 4 字节区间锁：返回值 r 精确为 None（不是 True），调用前用 lseek 读到的当前位置是 4，加锁后再读当前位置仍然是 4（加锁本身不挪动文件读写指针），随后在同一偏移解锁返回也是 None，文件 st_size 依然保持 16 字节，同时验证了我们的辅助函数只在加锁真正成功后才把区间登记进 held 列表。

## 常见报错与排查对照

下表汇总了使用 msvcrt 文件锁、换行模式转换、句柄查询和键盘命中检查时在 Windows Python 3.13.10 上最容易遇到的八类异常或反常现象，按触发原因给出可直接落地的处理姿势。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 读取 msvcrt.O_BINARY 抛 AttributeError | 文件翻译模式常量定义在 os 模块而不在 msvcrt 模块上 | 改用 os.O_BINARY（32768）或 os.O_TEXT（16384）传给 msvcrt.setmode |
| 文本模式写 3 字节 fstat 却变成 4 | O_TEXT 模式把 LF 展开成 CRLF 落盘，write 只返回原缓冲长度 | 按字节偏移写协议数据前显式 setmode 切 O_BINARY，避免隐式换行转换 |
| 写入已带 CRLF 的文本后磁盘出现双 CR | O_TEXT 对已有回车换行里的换行再次插回车，生成双回车加换行 | 需要精确 CRLF 时用 O_BINARY 自行拼接字节，不要交给文本模式代转 |
| 非阻塞加锁立即抛 PermissionError | 目标字节区间与另一 fd 已持有区间重叠，errno 为 13 且 winerror 为 None | 确认 errno 等于 EACCES 后做应用层退避重试，不要对失败请求做解锁 |
| 调用 LK_UNLCK 报错且原锁仍在 | 解锁前未 lseek 回原加锁起点，或误用另一个 fd 调用解锁 | 按 held 记录的 fd、偏移、长度三要素先 lseek 再解锁同一区间 |
| 写 kbhit() is True 永远进不了分支 | kbhit 透传 C 层 int 结果，命中按键也返回非零整数而非布尔 True | 改用真值判断 if msvcrt.kbhit(): 或显式比较数值是否不为 0 |
| 脚本在 locking 加锁调用上卡住数秒 | 误用了带 CRT 自动重试等待机制的阻塞锁模式 LK_LOCK 或 LK_RLCK | 改用 LK_NBLCK 配合自写超时上限与退避间隔循环，掌控重试节奏 |
| 跨平台部署 import msvcrt 直接失败 | msvcrt 是 Windows 专属标准库扩展模块，其他平台不存在 | 在 Windows 平台分支内延迟导入，外部用跨平台锁库封装统一接口 |

## 字节区间重叠边界、跨描述符解锁与清理闭环实测

进阶脚本在 16 字节临时文件上用三个独立 os.open 得到的 fd 深压字节区间锁的边界规则：部分重叠是否同样互斥、首尾相接的半开区间能否并存、非属主 fd 解锁与当前偏移不对时解锁会发生什么、同一 fd 持有两段锁时能否只解一段、锁所有权在不同 fd 之间如何移交，外加文本模式重复 CRLF 扩展实验和一套验证 finally 清理后零锁残留的闭环测试。全程只用 LK_NBLCK 与 LK_UNLCK，瞬间返回无等待。

```python
import errno
import os
import tempfile
import msvcrt

results = []


def record(key, fn):
    try:
        ok = fn() is True
    except Exception:
        ok = False
    results.append((key, ok))


def lock_range(held, fd, off, n):
    os.lseek(fd, off, os.SEEK_SET)
    r = msvcrt.locking(fd, msvcrt.LK_NBLCK, n)
    held.append((fd, off, n))
    return r


def unlock_range(held, fd, off, n):
    os.lseek(fd, off, os.SEEK_SET)
    r = msvcrt.locking(fd, msvcrt.LK_UNLCK, n)
    if (fd, off, n) in held:
        held.remove((fd, off, n))
    return r


def cleanup_all(held, fds):
    for fd, off, n in list(reversed(held)):
        try:
            os.lseek(fd, off, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, n)
        except OSError:
            pass
    held.clear()
    for fd in fds:
        try:
            os.close(fd)
        except OSError:
            pass


def is_perm_eacces(fn):
    try:
        fn()
        return False
    except OSError as e:
        return (type(e) is PermissionError and isinstance(e, OSError)
                and e.errno == 13 and e.errno == errno.EACCES and getattr(e, 'winerror', None) is None)


def try_foreign_unlock(fd, off, n):
    os.lseek(fd, off, os.SEEK_SET)
    msvcrt.locking(fd, msvcrt.LK_UNLCK, n)


def make_fds(td, count=3):
    p = os.path.join(td, 'shared.dat')
    with open(p, 'wb') as f:
        f.write(b'0123456789abcdef')
    return [os.open(p, os.O_RDWR) for _ in range(count)]


def a_overlap_conflict():
    with tempfile.TemporaryDirectory() as td:
        fds = make_fds(td, 2)
        held = []
        try:
            lock_range(held, fds[0], 0, 4)
            return is_perm_eacces(lambda: lock_range(held, fds[1], 0, 4)) and len(held) == 1
        finally:
            cleanup_all(held, fds)


def a_partial_overlap_conflict():
    with tempfile.TemporaryDirectory() as td:
        fds = make_fds(td, 2)
        held = []
        try:
            lock_range(held, fds[0], 0, 4)
            return is_perm_eacces(lambda: lock_range(held, fds[1], 2, 4)) and len(held) == 1
        finally:
            cleanup_all(held, fds)


def a_disjoint_coexist():
    with tempfile.TemporaryDirectory() as td:
        fds = make_fds(td, 3)
        held = []
        try:
            r1 = lock_range(held, fds[0], 0, 4)
            r2 = lock_range(held, fds[1], 8, 4)
            pos2 = os.lseek(fds[1], 0, os.SEEK_CUR)
            blocked = is_perm_eacces(lambda: lock_range(held, fds[2], 9, 2))
            return r1 is None and r2 is None and pos2 == 8 and blocked and len(held) == 2
        finally:
            cleanup_all(held, fds)


def a_adjacent_half_open():
    with tempfile.TemporaryDirectory() as td:
        fds = make_fds(td, 3)
        held = []
        try:
            lock_range(held, fds[0], 0, 4)
            r2 = lock_range(held, fds[1], 4, 4)
            pos2 = os.lseek(fds[1], 0, os.SEEK_CUR)
            byte4_blocked = is_perm_eacces(lambda: lock_range(held, fds[2], 4, 1))
            return r2 is None and pos2 == 4 and byte4_blocked and len(held) == 2
        finally:
            cleanup_all(held, fds)


def a_cross_fd_unlock_denied():
    with tempfile.TemporaryDirectory() as td:
        fds = make_fds(td, 3)
        held = []
        try:
            lock_range(held, fds[1], 8, 4)
            cross_denied = is_perm_eacces(lambda: try_foreign_unlock(fds[0], 8, 4))
            still_held = is_perm_eacces(lambda: lock_range(held, fds[2], 8, 2))
            return cross_denied and still_held and len(held) == 1
        finally:
            cleanup_all(held, fds)


def a_wrong_offset_unlock_denied():
    with tempfile.TemporaryDirectory() as td:
        fds = make_fds(td, 3)
        held = []
        try:
            lock_range(held, fds[0], 0, 4)
            def wrong_unlock():
                os.lseek(fds[0], 8, os.SEEK_SET)
                msvcrt.locking(fds[0], msvcrt.LK_UNLCK, 4)
            wrong_denied = is_perm_eacces(wrong_unlock)
            still_held = is_perm_eacces(lambda: lock_range(held, fds[2], 0, 4))
            ok_unlock = unlock_range(held, fds[0], 0, 4)
            relock = lock_range(held, fds[2], 0, 4)
            return wrong_denied and still_held and ok_unlock is None and relock is None and len(held) == 1
        finally:
            cleanup_all(held, fds)


def a_one_fd_two_ranges_partial_unlock():
    with tempfile.TemporaryDirectory() as td:
        fds = make_fds(td, 3)
        held = []
        try:
            lock_range(held, fds[1], 0, 4)
            lock_range(held, fds[1], 8, 4)
            u = unlock_range(held, fds[1], 0, 4)
            first_free = lock_range(held, fds[0], 0, 4)
            second_still_locked = is_perm_eacces(lambda: lock_range(held, fds[2], 8, 4))
            return u is None and first_free is None and second_still_locked and len(held) == 2
        finally:
            cleanup_all(held, fds)


def a_lock_handoff_roundtrip():
    with tempfile.TemporaryDirectory() as td:
        fds = make_fds(td, 2)
        held = []
        try:
            lock_range(held, fds[0], 0, 4)
            before_blocked = is_perm_eacces(lambda: lock_range(held, fds[1], 0, 4))
            u1 = unlock_range(held, fds[0], 0, 4)
            b_got = lock_range(held, fds[1], 0, 4)
            a_again_blocked = is_perm_eacces(lambda: lock_range(held, fds[0], 1, 2))
            u2 = unlock_range(held, fds[1], 0, 4)
            a_final = lock_range(held, fds[0], 0, 4)
            return (before_blocked and u1 is None and b_got is None and a_again_blocked and u2 is None and a_final is None and len(held) == 1)
        finally:
            cleanup_all(held, fds)


def a_text_crlf_double_cr():
    with tempfile.TemporaryDirectory() as td:
        fd = os.open(os.path.join(td, 'crlf.dat'), os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o666)
        try:
            msvcrt.setmode(fd, os.O_TEXT)
            w = os.write(fd, b'a\r\nb')
            sz = os.fstat(fd).st_size
            os.lseek(fd, 0, os.SEEK_SET)
            rb = os.read(fd, 32)
            msvcrt.setmode(fd, os.O_BINARY)
            os.lseek(fd, 0, os.SEEK_SET)
            raw = os.read(fd, 32)
            return w == 4 and sz == 5 and rb == b'a\r\nb' and len(rb) == 4 and raw == b'a\r\r\nb' and raw.hex() == '610d0d0a62'
        finally:
            os.close(fd)


def a_finally_cleanup_releases_everything():
    with tempfile.TemporaryDirectory() as td:
        fds = make_fds(td, 3)
        held = []
        phase1_ok = False
        try:
            try:
                lock_range(held, fds[0], 0, 3)
                lock_range(held, fds[1], 4, 4)
                lock_range(held, fds[0], 10, 3)
                gap_free = lock_range(held, fds[2], 8, 2)
                g = unlock_range(held, fds[2], 8, 2)
                b1 = is_perm_eacces(lambda: lock_range(held, fds[2], 1, 1))
                b2 = is_perm_eacces(lambda: lock_range(held, fds[2], 5, 1))
                b3 = is_perm_eacces(lambda: lock_range(held, fds[2], 11, 1))
                phase1_ok = gap_free is None and g is None and b1 and b2 and b3 and len(held) == 3
            finally:
                cleanup_all(held, [])
            free_after = (lock_range(held, fds[2], 0, 3) is None
                          and lock_range(held, fds[2], 4, 4) is None
                          and lock_range(held, fds[2], 10, 3) is None)
            return phase1_ok and free_after and len(held) == 3
        finally:
            cleanup_all(held, fds)


for key, fn in [
    ('overlap_nblck_permission_error_eacces', a_overlap_conflict),
    ('partial_overlap_also_conflicts', a_partial_overlap_conflict),
    ('disjoint_ranges_coexist_cursor_kept', a_disjoint_coexist),
    ('adjacent_ranges_half_open_boundary', a_adjacent_half_open),
    ('non_owner_fd_unlock_denied_lock_stays', a_cross_fd_unlock_denied),
    ('wrong_offset_unlock_denied_reseek_works', a_wrong_offset_unlock_denied),
    ('same_fd_partial_range_unlock_isolated', a_one_fd_two_ranges_partial_unlock),
    ('lock_release_then_reacquire_handoff', a_lock_handoff_roundtrip),
    ('text_mode_crlf_input_double_cr_expand', a_text_crlf_double_cr),
    ('finally_held_list_releases_all_ranges', a_finally_cleanup_releases_everything),
]:
    record(key, fn)

assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
overlap_nblck_permission_error_eacces=true
partial_overlap_also_conflicts=true
disjoint_ranges_coexist_cursor_kept=true
adjacent_ranges_half_open_boundary=true
non_owner_fd_unlock_denied_lock_stays=true
wrong_offset_unlock_denied_reseek_works=true
same_fd_partial_range_unlock_isolated=true
lock_release_then_reacquire_handoff=true
text_mode_crlf_input_double_cr_expand=true
finally_held_list_releases_all_ranges=true
```

`overlap_nblck_permission_error_eacces=true` 与 `partial_overlap_also_conflicts=true` 把互斥粒度精确到了字节区间。第一个测试让 fd1 持有偏移 0 起长度 4 的区间（覆盖第 0、1、2、3 字节），fd2 在偏移 0 请求同样 4 字节立即失败；第二个测试让 fd2 改从偏移 2 请求长度 4 的区间（覆盖第 2、3、4、5 字节），虽然只和 fd1 的区间重叠两个字节、后面两个字节完全空闲，结果照样抛出异常。两次异常的类型经断言精确为 PermissionError（同时也是 OSError 子类），errno 精确为 13 并等于 errno.EACCES 常量，winerror 属性为 None，而且失败请求发生后 held 列表长度保持 1 不变——说明辅助函数只在 locking 成功返回 None 后才 append 记录，失败的锁从未被误当成自己持有的锁记账。这说明 msvcrt.locking 既不是整文件锁也不是「整块对齐锁」，只要请求区间与已锁区间存在任意字节交集就会互斥。

`disjoint_ranges_coexist_cursor_kept=true` 与 `adjacent_ranges_half_open_boundary=true` 从反面证明了区间互不重叠时可以真正并行持有。前者在 fd1 仍握着 [0, 4) 区间的同时让 fd2 去锁偏移 8 起长度 4 的区间（覆盖第 8 到 11 字节），中间隔着第 4 到 7 字节：fd2 加锁成功返回 None、锁后当前位置仍为 8，同时脚本开了第三个 fd 尝试锁 [9, 11) 区间确认它抛 PermissionError——这排除了「只是 fd2 自己加锁没报错但其实锁没生效」的假象，证明 fd1 和 fd2 确实同时各自持有一把互不干扰的字节锁。后者更进一步测试首尾相接的临界情况：fd1 持有 [0, 4)，fd2 紧接着锁 [4, 8)（起点正好等于前一段的终点 4），结果加锁成功返回 None 且游标停在 4；随后第三个 fd 尝试锁单字节 [4, 5) 立即被拒绝。这证明区间边界按数学上的半开区间 [off, off+n) 划分：字节 4 属于第二段而不属于第一段，两段区间可以紧挨着拼起来给不同写入者各管一段，槽位相邻切分设计在数学上完全成立。

`non_owner_fd_unlock_denied_lock_stays=true` 和 `wrong_offset_unlock_denied_reseek_works=true` 是整套实验里最值钱的避坑结论。第一组让 fd2 持有 [8, 12)，然后故意让不相干的 fd1 定位到 8 调 LK_UNLCK 4：结果抛 PermissionError（errno 13、winerror 为 None），而且紧接着用第三个 fd 去重叠请求 [8, 10) 依然失败，证明 fd2 的锁根本没有被别的 fd 的解锁尝试解开——锁的归属绑定在具体文件描述符上，谁加锁谁负责解。第二组测试同一个 fd 上的偏移陷阱：fd1 在偏移 0 加锁 [0, 4) 后把文件指针挪到偏移 8，再调 LK_UNLCK 4（实际尝试解锁的是 [8, 12)），同样抛 PermissionError；再检查 fd1 原来那把 [0, 4) 锁，发现它依然牢牢持有着！随后脚本 lseek 把 fd1 指针准确送回起点 0，再次调用 LK_UNLCK 4 才返回 None 成功解锁，并且第三 fd 紧接着就能拿到 [0, 4)。我们的辅助函数把「从 held 移除记录」放在 msvcrt.locking 解锁调用之后执行，所以那两次失败的解锁尝试都没有污染 held 记账，收尾时原锁照样被安全释放。

`same_fd_partial_range_unlock_isolated=true` 与 `lock_release_then_reacquire_handoff=true` 回答了两个工程管理问题：同一个 fd 能不能分段独立解锁，以及锁释放后能不能无缝交接给另一个持有者。前者让同一个 fd2 同时持有 [0, 4) 和 [8, 12) 两段不相交的锁，然后只对 [0, 4) 调解锁：结果另一个 fd（fd1）马上成功锁到了刚放开的 [0, 4)，而第三个 fd 去重叠锁 [8, 12) 依然抛冲突，证明 fd2 身上的第二段锁不受第一段解锁影响。由此得到记账铁律：held 里每一项必须是独立的 (fd, 偏移, 长度) 三元组，即使多个锁挂在同一个 fd 上，清理时也要逐项按各自的偏移 lseek 解锁，绝不能按 fd 去重后只解一次。后者演示完整接力：fd1 持有时 fd2 抢不到；fd1 解锁后 fd2 立刻拿到 [0, 4)；此刻角色反转，fd1 再回头锁 [1, 3) 反而抛 PermissionError；直到 fd2 主动释放后，fd1 才重新成功加锁。整条链证明锁不是绑死在第一次成功者身上的，释放即刻生效、先到先得。

`text_mode_crlf_input_double_cr_expand=true` 和 `finally_held_list_releases_all_ranges=true` 分别补上换行边界与清理可靠性两块拼图。很多人以为文本模式只是简单把 LF 换成 CRLF，往已经转好 CRLF 的字节流上切文本模式「更安全」，实测恰好相反：在 O_TEXT 下写入 b'a\r\nb'（4 字节，自带回车换行），os.write 返回 4，fstat 大小变成 5，切到二进制模式读出的原始磁盘字节是 b'a\r\r\nb'（十六进制 610d0d0a62）；再切回文本模式读回得到 b'a\r\nb'、长度 4。原因是 CRT 文本写出只扫描换行符并在它前面补回车，根本不管前面有没有已有回车，于是原来的回车保留、新插入的回车紧跟其后；而文本读入只把紧邻的 CRLF 折叠成 LF，前面多出来的孤立回车原样保留。所以铁律是要么全程 O_BINARY 自己显式拼换行，要么 O_TEXT 只喂裸 LF，两条路千万别混用。最后清理闭环测试先让三段锁（分布在两个 fd 上）在内层 try/finally 里由清理逻辑全部释放，内层退出后断言 held 已清空，再用第三个仍然打开着的 fd 把原来的三段区间一口气全部重新锁住并全部成功——这直接证明内层清理没有任何一把锁漏解或偏移错配。外层 finally 随后释放这三把验证用锁并关闭全部 fd，TemporaryDirectory 顺利删除临时文件，全程无锁泄漏、无句柄泄漏。

## 注意事项与适用边界

- msvcrt 仅在 Windows 平台存在，跨平台项目须放在平台分支内导入；锁测试只用非阻塞 LK_NBLCK 与 LK_UNLCK，未实测阻塞锁的重试细节。
- 用 os.open 与 os.write 按字节偏移读写文件前务必显式 setmode 到 os.O_BINARY；O_TEXT 下 LF 扩展成 CRLF 会让 write 返回值与磁盘字节数不一致。
- 解锁三要素是同一 fd、原加锁偏移和相同长度，先 lseek 回起点再调 LK_UNLCK；跨 fd 解锁或偏移不对会抛 PermissionError 且原锁继续有效。
- 字节锁冲突抛 PermissionError 时 errno 为 13、winerror 为 None；关闭 fd 调 get_osfhandle 报 OSError 也是 errno 9、winerror 为空，排错优先看 errno。

