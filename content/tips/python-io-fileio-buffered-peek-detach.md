---
title: Python io 实测：FileIO、peek 与 detach 的所有权陷阱
slug: python-io-fileio-buffered-peek-detach
summary: 实测 FileIO 与缓冲层协作：写完需 seek 再读，peek 不保证长度，detach 后 close 也报错。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-14'
publishedAt: '2026-08-14'
tags:
- python
- io
- fileio
- bufferedio
- rawiobase
---

本文在 Python 3.13.10 的真实临时文件与自定义 RawIOBase 上实测 io.FileIO、BufferedReader、BufferedWriter、BufferedRandom 之间的偏移、缓冲、peek、detach 与所有权契约。

日常写代码常用 open 一把梭，一旦为了协议组包、二进制解析、零拷贝缓冲复用或自定义流适配而手动组合 io 模块的原始流与缓冲层，很多被 open 隐藏的细节就会浮出水面：以 w+b 打开文件写完立刻 read 得到空字节，并不是数据没写进去，而是无缓冲 FileIO 严格按操作系统文件偏移读写；给 BufferedRandom 包上一层以后 br.tell() 是 3，底层 raw.tell() 却已经到了 16，两者根本不在同一个坐标系里；向 peek 要 3 字节，有时返回 6 字节，有时只返回 2 字节；调用 detach 拿回底层流之后，连最无害的 close 都会抛出 ValueError。还有一处常被忽略：br.tell() 在不可寻址的自定义流上也会抛 UnsupportedOperation。

本篇全部结论都在 Windows NTFS 临时目录的真实文件与每次最多吐 2 字节的自定义 RawIOBase 子类上跑通并硬断言。我们重点追踪两条线：一条是「位置与可见性」，即逻辑读写位置、底层文件描述符偏移、用户态缓冲存量和磁盘文件大小在每一步分别等于多少；另一条是「所有权与异常类型」，即构造包装器失败、正常 close、detach 之后、多包装器共享文件描述符时，究竟谁负责关底层句柄，抛出的到底是 ValueError、OSError、UnsupportedOperation 还是 NotImplementedError。所有场景都在 try/finally 与临时目录上下文里闭合，避免 Windows 下未释放句柄拖垮目录清理。

边界方面先交代清楚：内存流 StringIO 与 BytesIO 的通用换行和 seek 规则已有专文讲解，本文只在二进制 CRLF 对照处顺带说明二进制模式不做换行转换，不展开内存流 API；open 的文本编码与 universal newline 文本细节也只作一句话划界。管道与 socket 的非阻塞 IO 不在本文范围，文中的自定义流是纯内存 RawIOBase，因此所有短读次数、调用次数与字节结果都是完全确定的整数，不存在操作系统调度带来的偶发抖动。

## 操作与核心参数

下面这段 coreCode 在临时目录里演示同一份 16 字节文件从无缓冲写到缓冲随机读写的关键转折，最后干净释放全部句柄并删除临时目录。开头用 io.FileIO 写 16 字节后立刻 read，观察位置在文件尾导致的空读，再 seek(0) 验证文件内容确实完整；随后把同一个文件包成 buffer_size 为 64 的 BufferedRandom，对比读 3 字节后的逻辑 tell 与底层 raw.tell、peek 前后的位置不变性，再执行 detach 并捕获包装器继续 read 时的 ValueError 消息。

脚本后半段对照 open 二进制 buffering=0 返回的真实类型名，以及 6 字节混合 CRLF 文件在 buffering=8 下的 peek 长度与 readlines 切分结果。全部事实都先用 assert 校验再打印，标准输出固定为 6 行可读文本，标准错误为空。注意 detach 之后脚本只关闭交还给你的 raw，绝不再对包装器 br 调 close，这正是后文要反复验证的所有权分界。

```python
import io, os, tempfile

with tempfile.TemporaryDirectory() as td:
    p = os.path.join(td, 'demo.bin')
    f = io.FileIO(p, 'w+b')
    n = f.write(b'0123456789abcdef')
    pos_w, eof_r = f.tell(), f.read(4)
    f.seek(0)
    head = f.read(4)
    f.close()
    raw = io.FileIO(p, 'r+b')
    br = io.BufferedRandom(raw, buffer_size=64)
    br.seek(0)
    first3 = br.read(3)
    logic_t, raw_t = br.tell(), raw.tell()
    pk = br.peek(5)
    after_pk_t = br.tell()
    inner = br.detach()
    assert inner is raw and not raw.closed
    try:
        br.read(1)
        detach_msg = 'NO_ERR'
    except ValueError as e:
        detach_msg = str(e)
    raw.close()
    with open(p, 'rb', buffering=0) as unbuf:
        raw_type = type(unbuf).__name__
    p2 = os.path.join(td, 'crlf.bin')
    with open(p2, 'wb') as w:
        w.write(b'a\r\nb\nc')
    with open(p2, 'rb', buffering=8) as r:
        pk_len = len(r.peek(3))
        l1 = r.readline()
        r.seek(0)
        lines = r.readlines()
    assert (n, pos_w, eof_r, head) == (16, 16, b'', b'0123')
    assert (first3, logic_t, raw_t, after_pk_t) == (b'012', 3, 16, 3) and pk.startswith(b'345')
    assert detach_msg == 'raw stream has been detached' and raw_type == 'FileIO'
    assert pk_len == 6 and l1 == b'a\r\n' and lines == [b'a\r\n', b'b\n', b'c']
print('fileio_unbuffered=' + repr((pos_w, eof_r, head)))
print('bufferedrandom_offsets=' + repr((logic_t, raw_t, after_pk_t)))
print('peek_no_advance_starts=' + repr(pk[:3].decode('ascii')))
print('detach_error=' + detach_msg)
print('buffering0_type_and_peek_len=' + raw_type + ',' + str(pk_len))
print('binary_readlines=' + repr(lines))
```

| 实测行为与易踩边界 | 核心职责与参数要点 | 实测行为与易踩边界 |
|---|---|---|
| io.FileIO | RawIOBase 的直接子类，直接包装文件描述符做无缓冲二进制读写 | w+b 写完 tell 为末尾偏移，不 seek 直接读返回空字节；buffering=0 的 open 二进制结果就是它 |
| BufferedReader 与 BufferedWriter | 分别要求底层 raw 可写或可读，构造时立即检查模式能力 | read(n) 会循环吸收底层短读直到凑满或 EOF；writer 缓冲未 flush 时磁盘大小不变 |
| io.BufferedRandom | 要求底层同时可读写，适合 r+b 或 w+b 随机读写与原地覆写 | 预读会让底层偏移远大于逻辑 tell；seek 到中间 write 是原地覆盖而非追加 |
| readinto(b) 与 read1(n) | readinto 把字节直接写进调用者的 bytearray 或 memoryview 切片；read1 最多做一次底层填充 | readinto 返回实际读入数，连续调用沿流当前偏移推进；read1 遇到慢短读源可以一次只回少量字节 |
| peek(n) | 预看当前位置后续字节，承诺不推进逻辑读位置 | 返回长度由缓冲存量和一次底层填充决定：实测既能多于 n 也能少于 n，绝不能假定等于 n |
| detach() | 解除包装层与底层流的关系，返回原 raw 对象 | 返回对象保持打开且 is 原 raw；此后包装器的读写、tell、再次 detach 乃至 close 都抛 ValueError |
| io.UnsupportedOperation | 流不支持某操作（如不可 seek 或模式不匹配）时抛出的异常 | 同时继承 OSError 与 ValueError；不可 seek 流上 seek 和 tell 都会抛它 |
| closefd=False | FileIO 包装已打开 fd 时声明不拥有底层描述符所有权 | 流对象 close 后 fd 仍能通过 fstat；默认 closefd=True 会连同底层 fd 一起关闭 |

## 二进制协议组包器的复用缓冲与句柄所有权管理

设想你在写一个解析本地二进制帧文件的采集器：帧头有固定魔数和长度字段，解析前想先看一眼后续若干字节判断帧类型，解析正文时希望把数据直接读进循环复用的 bytearray 池以压低每帧分配开销；帧文件还可能混有自定义换行的原始记录，你需要按字节切分又不想改动 CRLF；另外工具里有一段实验性解析器希望在遇到不兼容格式时「脱掉缓冲外壳」直接拿原始文件流交给另一个原生接口处理。这个场景几乎把 io 三层协作里的每一个暗坑都占全了。

落地时第一步是选对打开模式和缓冲参数。若只需要顺序读入复用缓冲，使用 open(path, 'rb', buffering=...) 得到 BufferedReader 或显式用 io.FileIO(path, 'rb') 包一层 io.BufferedReader(raw, buffer_size=64 * 1024) 即可；只有确实需要边读边在当前位置覆写帧头字段时才用 'r+b' 加 BufferedRandom，因为 BufferedRandom 构造时就强制要求底层可读写。绝不能用 'w+b' 写完帧头后不 seek 就 read 校验——FileIO 的写后位置在 16 这类末尾偏移，紧接着 read(4) 实测就是 b''，必须先 f.seek(0) 回到目标偏移。要用复用缓冲读固定 4 字节魔数时，预分配 bytearray(4) 调 readinto，并检查返回值等于 4；返回小于请求长度说明到 EOF 或底层短读尚未补齐，按协议截断处理，不能当成完整帧头。

第二步是把 peek 当成「窥视缓冲存量」而不是「精确预读 N 字节」。在 buffering=8 的 6 字节文件上 peek(3) 实测返回了全部 6 字节，在每次只给 2 字节的自定义源上 peek(4) 又只给了 b'ab'。因此做魔数匹配时正确写法是 pk = stream.peek(8) 之后先判断 len(pk) 是否已经达到魔数长度，再对 pk[:len(magic)] 做比较；如果 peek 结果暂时短于魔数但底层仍可能有数据，就退回到普通 read 累积或带超时的读取循环，绝不用 `len(pk) == 8` 直接下结论。peek 最大的好处是不推进逻辑位置——我们实测 peek 前后 tell 不变、随后 read 仍能读到 peek 见过的那批字节——所以「先看后消费」的语义成立，错的只是对返回长度的硬假设。

第三步是严格管理 detach 与异常清理路径。需要把底层流交出去时，把 detach() 的返回值保存为新的唯一属主变量，并立即停止使用包装器对象：实测 detach 后调 read、tell、再次 detach 乃至 close 全都抛 ValueError，消息统一是 raw stream has been detached。尤其不要在函数末尾的 finally 里无条件写 `wrapper.close()`——如果中途已经把底层 detach 出去了，这个 close 会额外抛出 ValueError，把 try 块里原本要抛出的业务异常掩盖掉，Windows 上甚至会让人误以为文件被占用。推荐写成：记录 detached 标志或在 detach 后把包装器引用置为 None，finally 里只关闭当前仍归你所有的那个对象（未 detach 时关包装器会连带关底层；已 detach 时关返回的 raw）。构造包装器也要防失败泄漏：实测给只读 raw 包 BufferedWriter 抛 UnsupportedOperation 时 raw 仍然是打开的，若调用者不关掉它，退出 TemporaryDirectory 时就会撞上 WinError 32。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import io
import os
import tempfile

results = {}
errors = {}


def record(key, fn):
    try:
        ok = bool(fn())
        if not ok:
            errors[key] = 'condition returned False'
    except Exception as exc:
        ok = False
        errors[key] = type(exc).__name__ + ': ' + str(exc)
    results[key] = ok


def err_pair(fn):
    try:
        fn()
        return ('NO_ERR', '')
    except Exception as e:
        return (type(e).__name__, str(e))


def t_const_hier():
    mro_names = tuple(c.__name__ for c in io.UnsupportedOperation.__mro__[1:3])
    return (
        io.DEFAULT_BUFFER_SIZE == 8192
        and isinstance(io.DEFAULT_BUFFER_SIZE, int)
        and issubclass(io.FileIO, io.RawIOBase)
        and issubclass(io.FileIO, io.IOBase)
        and issubclass(io.BufferedReader, io.BufferedIOBase)
        and issubclass(io.BufferedRandom, io.BufferedIOBase)
        and issubclass(io.BufferedWriter, io.BufferedIOBase)
        and mro_names == ('OSError', 'ValueError')
        and issubclass(io.UnsupportedOperation, OSError)
        and issubclass(io.UnsupportedOperation, ValueError)
    )


def t_fileio_pos(td):
    p = os.path.join(td, 'data.bin')
    f = io.FileIO(p, 'w+b')
    try:
        flags = (f.readable(), f.writable(), f.seekable())
        n = f.write(b'0123456789abcdef')
        t1 = f.tell()
        r = f.read(4)
        t2 = f.tell()
        name_ok = isinstance(f.name, str) and f.name == p
        fileno_ok = isinstance(f.fileno(), int) and f.fileno() >= 0
        return name_ok and fileno_ok and flags == (True, True, True) and n == 16 and t1 == 16 and r == b'' and t2 == 16
    finally:
        f.close()


def t_seek_readall(td):
    p = os.path.join(td, 'data.bin')
    with io.FileIO(p, 'r+b') as f:
        s0 = f.seek(0)
        r4 = f.read(4)
        t4 = f.tell()
        rest = f.readall()
        eof1 = f.read(4)
        eof2 = f.readall()
        return (
            s0 == 0 and r4 == b'0123' and t4 == 4
            and len(rest) == 12 and rest == b'456789abcdef'
            and eof1 == b'' and eof2 == b''
        )


def t_readinto(td):
    p = os.path.join(td, 'data.bin')
    f = io.FileIO(p, 'r+b')
    try:
        f.seek(0)
        arr = bytearray(5)
        n1 = f.readinto(arr)
        mv_back = bytearray(b'.........')
        n2 = f.readinto(memoryview(mv_back)[2:7])
        pos = f.tell()
        f.close()
        closed_err = err_pair(lambda: f.fileno())
        return (
            n1 == 5 and bytes(arr) == b'01234'
            and n2 == 5 and bytes(mv_back) == b'..56789..'
            and pos == 10
            and closed_err[0] == 'ValueError' and 'closed file' in closed_err[1]
        )
    finally:
        if not f.closed:
            f.close()


def t_open0_closefd(td):
    p = os.path.join(td, 'data.bin')
    f0 = open(p, 'rb', buffering=0)
    try:
        tname = type(f0).__name__
    finally:
        f0.close()
    txt_err = err_pair(lambda: open(p, 'r', buffering=0))
    raw_fd = os.open(p, os.O_RDONLY)
    fnc = io.FileIO(raw_fd, 'rb', closefd=False)
    try:
        fnc.close()
        still_open = True
        try:
            os.fstat(raw_fd)
        except OSError:
            still_open = False
    finally:
        fnc.close()
        os.close(raw_fd)
    return tname == 'FileIO' and txt_err[0] == 'ValueError' and still_open


def t_brandom(td):
    p = os.path.join(td, 'data.bin')
    raw = io.FileIO(p, 'r+b')
    br = io.BufferedRandom(raw, buffer_size=64)
    detached = False
    try:
        br.seek(0)
        a3 = br.read(3)
        lt = br.tell()
        rt = raw.tell()
        pk = br.peek(5)
        pt = br.tell()
        br.seek(4)
        buf6 = bytearray(6)
        nri = br.readinto(buf6)
        br.write(b'ZZ')
        pos_w = br.tell()
        br.flush()
        with open(p, 'rb') as chk:
            disk = chk.read()
        inner = br.detach()
        detached = True
        ok_inner = inner is raw and not raw.closed
        return (
            a3 == b'012' and lt == 3 and rt == 16
            and pk.startswith(b'345') and pt == 3
            and nri == 6 and bytes(buf6) == b'456789'
            and pos_w == 12 and disk == b'0123456789ZZcdef'
            and ok_inner
        )
    finally:
        if detached:
            raw.close()
        else:
            try:
                br.close()
            except ValueError:
                pass
            if not raw.closed:
                raw.close()


def t_breader_crlf(td):
    p2 = os.path.join(td, 'crlf.bin')
    with open(p2, 'wb') as w:
        w.write(b'a\r\nb\nc')
    with open(p2, 'rb', buffering=8) as r:
        pk3 = r.peek(3)
        t_after = r.tell()
        l1 = r.readline()
        rest = r.read()
        r.seek(0)
        all_lines = r.readlines()
        eof_tell = r.tell()
        eof_more = r.read(1)
    return (
        len(pk3) == 6 and pk3[:3] == b'a\r\n' and t_after == 0
        and l1 == b'a\r\n' and rest == b'b\nc'
        and all_lines == [b'a\r\n', b'b\n', b'c']
        and eof_tell == 6 and eof_more == b''
    )


def t_bwriter_and_modes(td):
    p3 = os.path.join(td, 'bw.bin')
    rw3 = io.FileIO(p3, 'w+b')
    bw = io.BufferedWriter(rw3, buffer_size=128)
    bw.write(b'abc')
    t_unflushed = bw.tell()
    raw_t = rw3.tell()
    sz0 = os.path.getsize(p3)
    bw.close()
    close_ok = os.path.getsize(p3) == 3 and rw3.closed and bw.closed and open(p3, 'rb').read() == b'abc'

    outcomes = []
    specs = [
        ('rb', 'w', lambda rf: io.BufferedWriter(rf, buffer_size=16)),
        ('wb', 'r', lambda rf: io.BufferedReader(rf, buffer_size=16)),
        ('rb', 'rand', lambda rf: io.BufferedRandom(rf, buffer_size=16)),
    ]
    for idx, (mode, tag, factory) in enumerate(specs):
        fp = os.path.join(td, 'm_' + tag + str(idx) + '.bin')
        if mode == 'rb':
            with open(fp, 'wb') as prep:
                prep.write(b'12345678')
        raw_tmp = io.FileIO(fp, mode)
        try:
            inst_box = []
            err = err_pair(lambda: inst_box.append(factory(raw_tmp)))
            if inst_box:
                inst_box[0].close()
            outcomes.append((err[0], not raw_tmp.closed))
        finally:
            if not raw_tmp.closed:
                raw_tmp.close()
    expected = [('UnsupportedOperation', True)] * 3
    return t_unflushed == 3 and raw_t == 0 and sz0 == 0 and close_ok and outcomes == expected


def t_detach_errors(td):
    p = os.path.join(td, 'data.bin')
    rb = io.FileIO(p, 'rb')
    br = io.BufferedReader(rb)
    raw_back = br.detach()
    errs = [
        err_pair(lambda: br.read(1)),
        err_pair(lambda: br.tell()),
        err_pair(lambda: br.detach()),
        err_pair(lambda: br.close()),
    ]
    expected_err = [('ValueError', 'raw stream has been detached')] * 4
    raw_still_open = not raw_back.closed
    pos_raw = raw_back.read(3)
    raw_back.close()
    return errs == expected_err and raw_still_open and pos_raw == b'012' and raw_back.closed


with tempfile.TemporaryDirectory() as td:
    record('buffer_const_and_hierarchy', t_const_hier)
    record('fileio_unbuffered_position', lambda: t_fileio_pos(td))
    record('fileio_seek_readall_eof', lambda: t_seek_readall(td))
    record('readinto_and_closed_fileno', lambda: t_readinto(td))
    record('open_buffering0_and_closefd_false', lambda: t_open0_closefd(td))
    record('bufferedrandom_peek_overwrite', lambda: t_brandom(td))
    record('bufferedreader_peek_binary_crlf', lambda: t_breader_crlf(td))
    record('bufferedwriter_tell_and_mode_check', lambda: t_bwriter_and_modes(td))
    record('detach_valueerror_messages', lambda: t_detach_errors(td))
    td_path = td

ok_cleanup = not os.path.exists(td_path)
results['tempdir_cleaned_after_close'] = ok_cleanup
if not ok_cleanup:
    errors['tempdir_cleaned_after_close'] = 'tempdir still exists'

bad = [(k, errors.get(k, results[k])) for k in results if results[k] is not True]
if bad or len(results) != 10:
    for item in bad:
        print('FAILED ' + item[0] + ' ' + str(item[1]))
    raise SystemExit(1)
for k in results:
    print(k + '=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
buffer_const_and_hierarchy=true
fileio_unbuffered_position=true
fileio_seek_readall_eof=true
readinto_and_closed_fileno=true
open_buffering0_and_closefd_false=true
bufferedrandom_peek_overwrite=true
bufferedreader_peek_binary_crlf=true
bufferedwriter_tell_and_mode_check=true
detach_valueerror_messages=true
tempdir_cleaned_after_close=true
```

![Python io 实测：FileIO、peek 与 detach 的所有权陷阱 终端实测输出截图](/images/python-io-fileio-buffered-peek-detach-output.png)

`buffer_const_and_hierarchy=true` 先把类型版图与异常继承固定下来：io.DEFAULT_BUFFER_SIZE 实测等于整数 8192；FileIO 同时是 RawIOBase 和 IOBase 的子类，BufferedReader、BufferedWriter、BufferedRandom 都是 BufferedIOBase 的子类。最关键的是 io.UnsupportedOperation 的直接基类顺序 __mro__[1:3] 精确为 OSError 和 ValueError——它是标准库里少见的双重继承异常，所以后续 adv 里按任一种内置异常捕获都能命中它。

`fileio_unbuffered_position=true` 复现了「w+b 写完接着读为空」的经典疑惑。向 FileIO(p, 'w+b') 写入 b'0123456789abcdef' 返回写入字节数 16，此时 f.tell() 是 16，紧接着 f.read(4) 返回 b'' 且 tell 仍是 16。原因在于 FileIO 是无缓冲原始流，read 和 write 直接作用在操作系统文件偏移上：写完偏移已经在第 16 字节即 EOF，内核不会因为你切换了读写方向就帮你跳回开头。随后 `fileio_seek_readall_eof=true` 验证显式 f.seek(0) 返回 0 后，read(4) 读到 b'0123'、位置变 4，readall() 一次读出剩余 12 字节 b'456789abcdef'，再到 EOF 调 read(4) 与 readall() 都得到 b''。判断「写没写进去」和「当前读位置在哪」必须分开看。

`readinto_and_closed_fileno=true` 展示复用内存缓冲时的精确落点。位置 0 处对 bytearray(5) 调 readinto 返回 5 并填入 b'01234'；不再 seek 直接对长度为 9 个点号的 bytearray 的 memoryview[2:7] 切片调第二次 readinto，又返回 5，原切片外的两个点和第 7 个下标之后的点保持不变，整个缓冲区变成 b'..56789..'——因为流偏移已经从 5 接着走到 10，而 memoryview 切片只暴露下标 2 到 6 那段可写内存给底层写入。文件关闭后再调 fileno() 抛 ValueError（消息含 closed file 字样），描述符不再可用。`open_buffering0_and_closefd_false=true` 则确认 open(p, 'rb', buffering=0) 的对象类型名正是 FileIO，而文本模式 'r' 配 buffering=0 抛 ValueError：文本解码层不能脱离缓冲独立工作。closefd=False 时关闭 Python 流对象后 os.fstat 仍能访问原 fd，最后由调用者自行 os.close 收尾。

`bufferedrandom_peek_overwrite=true` 把坐标系差异和原地覆写一次讲透。用 buffer_size=64 包住 16 字节文件的 'r+b' FileIO 后，br.seek(0) 再 read(3) 得到 b'012'，逻辑 br.tell() 是 3，而底层 raw.tell() 已经是 16——包装器一次预读把整块文件拉进了内存缓冲。此时 peek(5) 返回内容以 b'345' 开头且 br.tell() 保持 3；seek(4) 后 readinto 六字节数组填入 b'456789'，再 write(b'ZZ') 后位置到 12，flush 后整盘文件变成 b'0123456789ZZcdef'。算一下下标：0 到 9 是十个数字字符，下标 10 是 a、下标 11 是 b，写入正好覆盖这两个位置，后面的 cdef 原样保留，证明 'r+b' 下 BufferedRandom.write 是当前偏移覆写而非末尾追加。这也正是为什么不能绕过包装器直接操作 raw 偏移后再混用 br。

`bufferedreader_peek_binary_crlf=true` 同时验证 peek 超长与二进制换行原样保留：6 字节 b'a\r\nb\nc' 文件配 buffering=8 时 peek(3) 的 len 是 6 而非 3，pk3 前三字节是 b'a\r\n'，tell 仍为 0；readline() 返回 b'a\r\n'（回车符原样保留），read() 读出 b'b\nc'，seek(0) 后 readlines() 给出 [b'a\r\n', b'b\n', b'c'] 三个元素，行尾分隔符包含在每行内、最后一行没有换行符也算一行，结束时 tell 为总长 6、再 read(1) 得 b''。`bufferedwriter_tell_and_mode_check=true` 对比写缓冲期 bw.tell() 为 3、rw3.tell() 和 getsize 却都是 0，close 自动落盘并关底层后大小变 3；同时三种构造模式不匹配全部抛 UnsupportedOperation 且 raw 保持打开。最后 `detach_valueerror_messages=true` 验证 detach 后 read、tell、再次 detach 和 close 四种调用全部抛出 ValueError，且 str(e) 一字不差都是 raw stream has been detached（不是 closed file 消息），`tempdir_cleaned_after_close=true` 确认所有句柄闭合后临时目录顺利删除。

## 常见报错与排查对照

排障时建议先分清报错发生在「构造包装器」「读写定位」「detach 之后」还是「底层未实现方法」这四个阶段，因为 io 模块在不同阶段抛出的异常类完全不同。下表把本机实测到的异常类名与精确消息原样列入，遇到 ValueError 时先看清消息是 raw stream has been detached 还是普通的已关闭文件提示，处理路径会完全不同。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| w+b 写完立刻 read 返回 b'' | 无缓冲 FileIO 写后真实文件偏移在末尾 EOF，不自动回卷 | 读取前显式调用 seek(0) 或目标偏移，并用 tell 核对当前位置 |
| br.read 报 raw stream has been detached | 底层流已通过 detach 交出，包装器进入已分离状态 | 改用 detach 返回的 raw 对象读写，不再复用原包装器引用 |
| detach 后在 finally 调 close 又抛 ValueError | detach 已转移所有权，包装器的 close 对已分离状态同样报同一消息 | 记录 detached 标志或置空包装器引用，只关闭返回的 raw |
| 构造 BufferedReader 抛 UnsupportedOperation | 底层 raw 为只写模式或 readable 返回 False；异常同时继承 OSError 与 ValueError | 核对 raw 打开模式与 readable 标志，并在构造失败的 finally 中关闭仍打开的 raw |
| br.tell 在自定义流上抛 seek 消息异常 | tell 内部通过 seek 当前位置查询偏移，底层不支持 seek 时同样抛 UnsupportedOperation | 先判断 stream.seekable() 为 True 再调用 tell 或 seek |
| 裸 RawIOBase.read(n) 返回长度小于 n | RawIOBase.read 默认只发起一次 readinto 调用，允许短读且不循环填满 | 外层包 BufferedReader，或自己循环 readall 直到返回 b'' |
| Text 模式 open 配 buffering=0 报 ValueError | 文本解码层必须依赖缓冲流协作，非缓冲模式仅允许二进制原始流 | 需要 FileIO 时用 rb 或 r+b 二进制模式打开再做显式编码解码 |
| TemporaryDirectory 退出报 WinError 32 | 包装器构造失败或 detach 后遗留的 raw 句柄未关闭，Windows 锁定文件 | 用 try/finally 追踪每个打开对象的实际属主并显式关闭后再删目录 |

## 自定义 RawIOBase 短读循环与分离所有权进阶对照

进阶脚本用两个极简自定义类把缓冲层的行为逼到极限：ShortRaw 继承 RawIOBase，只实现 readable 返回 True 和每次最多写 2 字节进目标缓冲的 readinto，并统计底层被调用的精确次数；EmptyRaw 则完全空继承，用来对照基类默认方法抛出的异常与包装器构造期预检的差异。脚本同时验证 UnsupportedOperation 能被 OSError 与 ValueError 分别捕获、closefd=True 的真实描述符关闭效果，以及不可寻址流上 seek 和 tell 各自精确的报错消息。

```python
import io
import os
import tempfile

results = {}
errors = {}


def record(key, fn):
    try:
        ok = bool(fn())
        if not ok:
            errors[key] = 'condition returned False'
    except Exception as exc:
        ok = False
        errors[key] = type(exc).__name__ + ': ' + str(exc)
    results[key] = ok


class ShortRaw(io.RawIOBase):
    def __init__(self, data, step):
        self.data = data
        self.pos = 0
        self.step = step
        self.calls = 0

    def readable(self):
        return True

    def readinto(self, b):
        self.calls += 1
        if self.pos >= len(self.data):
            return 0
        n = min(len(b), self.step, len(self.data) - self.pos)
        b[:n] = self.data[self.pos:self.pos + n]
        self.pos += n
        return n


class EmptyRaw(io.RawIOBase):
    pass


def err_info(fn):
    try:
        fn()
        return ('NO_ERR', '')
    except Exception as e:
        return (type(e).__name__, str(e))


def t_mro_catch_both():
    a = b = False
    try:
        raise io.UnsupportedOperation('x')
    except OSError as e1:
        a = isinstance(e1, ValueError) and isinstance(e1, OSError)
    try:
        raise io.UnsupportedOperation('y')
    except ValueError as e2:
        b = isinstance(e2, OSError)
    mro = [c.__name__ for c in io.UnsupportedOperation.__mro__[:4]]
    return a and b and mro == ['UnsupportedOperation', 'OSError', 'ValueError', 'Exception']


def t_closefd_true(td):
    p = os.path.join(td, 'cft.bin')
    with open(p, 'wb') as w:
        w.write(b'xy')
    raw_fd = os.open(p, os.O_RDONLY)
    f = io.FileIO(raw_fd, 'rb', closefd=True)
    f.close()
    closed_under = False
    try:
        os.fstat(raw_fd)
    except OSError:
        closed_under = True
    return closed_under and f.closed


def t_short_read_raw_vs_br():
    sr1 = ShortRaw(b'abcdefghij', 2)
    raw_once = sr1.read(10)
    sr2 = ShortRaw(b'abcdefghij', 2)
    brd = io.BufferedReader(sr2, buffer_size=16)
    try:
        buf10 = brd.read(10)
        calls = sr2.calls
    finally:
        brd.close()
    return raw_once == b'ab' and len(raw_once) == 2 and buf10 == b'abcdefghij' and calls == 5 and sr2.closed


def t_rawio_readall():
    sr = ShortRaw(b'abcdefghij', 2)
    got = sr.readall()
    return got == b'abcdefghij' and sr.calls == 6 and not sr.closed


def t_nonseek_tell_seek():
    sr = ShortRaw(b'abcdefghij', 2)
    brd = io.BufferedReader(sr, buffer_size=16)
    try:
        seekable = brd.seekable()
        se = err_info(lambda: brd.seek(0))
        te = err_info(lambda: brd.tell())
        return (
            seekable is False
            and se == ('UnsupportedOperation', 'File or stream is not seekable.')
            and te == ('UnsupportedOperation', 'seek')
        )
    finally:
        brd.close()


def t_peek_short_raw():
    sr3 = ShortRaw(b'abcdefghij', 2)
    brd3 = io.BufferedReader(sr3, buffer_size=16)
    try:
        pk2 = brd3.peek(4)
        calls_pk = sr3.calls
        after = brd3.read(2)
        return pk2 == b'ab' and calls_pk == 1 and after == b'ab' and sr3.calls == 1
    finally:
        brd3.close()


def t_empty_raw():
    er = EmptyRaw()
    flags = (er.readable(), er.writable(), er.seekable())
    er_err = err_info(lambda: er.read(5))
    br_err = err_info(lambda: io.BufferedReader(EmptyRaw()))
    bw_err = err_info(lambda: io.BufferedWriter(EmptyRaw()))
    return (
        flags == (False, False, False)
        and er_err[0] == 'NotImplementedError'
        and br_err[0] == 'UnsupportedOperation'
        and bw_err[0] == 'UnsupportedOperation'
    )


def t_read1_single_fill():
    sr1 = ShortRaw(b'abcdefghij', 2)
    br = io.BufferedReader(sr1, buffer_size=16)
    try:
        b1 = br.read1(16)
        c1 = sr1.calls
        b2 = br.read(8)
        c2 = sr1.calls
        return b1 == b'ab' and c1 == 1 and b2 == b'cdefghij' and c2 == 5
    finally:
        br.close()


def t_close_after_detach_reader(td):
    p = os.path.join(td, 'cd.txt.bin')
    with open(p, 'wb') as w:
        w.write(b'hello')
    raw = io.FileIO(p, 'rb')
    br = io.BufferedReader(raw, buffer_size=16)
    inner = br.detach()
    cerr = err_info(lambda: br.close())
    still_open = not inner.closed and not raw.closed
    rest = inner.read()
    inner.close()

    p2 = os.path.join(td, 'norm.bin')
    with open(p2, 'wb') as w:
        w.write(b'12345678')
    raw2 = io.FileIO(p2, 'rb')
    br2 = io.BufferedReader(raw2, buffer_size=4)
    br2.read(2)
    br2.close()
    tell_err = err_info(lambda: br2.tell())
    normal_ok = br2.closed and raw2.closed and tell_err[0] == 'ValueError'
    return cerr == ('ValueError', 'raw stream has been detached') and still_open and rest == b'hello' and inner.closed and normal_ok


with tempfile.TemporaryDirectory() as td:
    record('unsupported_operation_catchable_both', t_mro_catch_both)
    record('closefd_true_closes_fd', lambda: t_closefd_true(td))
    record('short_raw_read_vs_buffered_loop', t_short_read_raw_vs_br)
    record('rawio_readall_loops_until_eof', t_rawio_readall)
    record('nonseekable_seek_and_tell_errors', t_nonseek_tell_seek)
    record('peek_short_raw_one_call', t_peek_short_raw)
    record('rawio_base_defaults_exceptions', t_empty_raw)
    record('read1_single_fill_semantics', t_read1_single_fill)
    record('close_after_detach_raw_survives', lambda: t_close_after_detach_reader(td))
    td_adv = td

results['adv_tempdir_cleaned'] = not os.path.exists(td_adv)

bad = [(k, errors.get(k, results[k])) for k in results if results[k] is not True]
if bad or len(results) != 10:
    for item in bad:
        print('FAILED ' + item[0] + ' ' + str(item[1]))
    raise SystemExit(1)
for k in results:
    print(k + '=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
unsupported_operation_catchable_both=true
closefd_true_closes_fd=true
short_raw_read_vs_buffered_loop=true
rawio_readall_loops_until_eof=true
nonseekable_seek_and_tell_errors=true
peek_short_raw_one_call=true
rawio_base_defaults_exceptions=true
read1_single_fill_semantics=true
close_after_detach_raw_survives=true
adv_tempdir_cleaned=true
```

`unsupported_operation_catchable_both=true` 和 `closefd_true_closes_fd=true` 先把异常捕获与描述符所有权的边界钉牢。直接抛出带消息的 UnsupportedOperation 后，分别写 except OSError 和 except ValueError 都能捕获，且在 OSError 分支里 isinstance(e, ValueError) 同样为 True；它的完整 MRO 前四位依次是 UnsupportedOperation、OSError、ValueError、Exception。这解释了为什么包装器构造失败和不可 seek 错误都叫同一个异常类：它既被视作 IO 系统错误，也被视作流状态值错误。若你的全局重试逻辑统一 catch OSError 做网络式重试，就可能把「流模式写错」这种永远不该重试的编程错误也卷进重试循环。closefd=True 对照组则确认包装器 close 后原 fd 再调 os.fstat 直接抛 OSError，与 basic 里的 closefd=False 形成闭环。正常未分离时关闭 BufferedReader 也会连带关闭底层 raw，之后调包装器 tell 抛 ValueError。

`short_raw_read_vs_buffered_loop=true` 与 `rawio_readall_loops_until_eof=true` 揭示了 RawIOBase 与 BufferedReader 在短读上的核心分工。对同一个数据为 b'abcdefghij'、每次 readinto 最多给 2 字节的 ShortRaw，直接调裸 sr.read(10) 只返回 b'ab'，长度为 2，尽管后面明明还有 8 字节数据——RawIOBase 默认的 read 实现只调用一次子类的 readinto，把「读多少」限制在子类这一趟能提供的数量内。改用 sr.readall() 则会一直循环直到 readinto 返回 0，最终拿全 b'abcdefghij'，代价是总共调了 6 次 readinto（5 次各给 2 字节数据，第 6 次返回 0 标记 EOF）。而把同样的 ShortRaw 包进 buffer_size=16 的 BufferedReader 后调 brd.read(10)，返回完整 10 字节 b'abcdefghij'，且底层 readinto 调用次数恰好是 5——它循环吸收了前五次短读凑满请求后立即返回，连第 6 次 EOF 探测都省掉了，同时关闭 brd 时底层 sr2.closed 也变成 True。

`read1_single_fill_semantics=true` 补上了常被混淆的第三个读取接口。BufferedReader.read1(n) 的契约是尽量读缓冲已有数据，必要时最多做一次底层 raw 填充就返回，不保证像 read(n) 那样循环填满 n 字节。实测对每次给 2 字节的 ShortRaw 调 read1(16) 只拿回 b'ab'，底层调用次数增量为 1；紧接着再调 read(8) 拿回了剩余的 b'cdefghij'，全程底层总调用次数仍为 5。如果你在交互式设备或管道类流上希望「有数据就先处理一批、不要傻等凑满缓冲区」，read1 与 read 的这个差异就是正确选择依据；反过来如果你在读固定长度协议头，就必须用 read 或循环 readinto 补齐。

`nonseekable_seek_and_tell_errors=true` 给出了最容易在日志里踩爆的精确报错。ShortRaw 没有实现 seek 与 seekable，继承来的默认 seekable 为 False，包成 BufferedReader 后 brd.seekable() 是 False。此时调 brd.seek(0) 抛 UnsupportedOperation，异常类名加冒号加 str(e) 精确等于 UnsupportedOperation 后跟消息 File or stream is not seekable.；更隐蔽的是调 brd.tell() 也抛 UnsupportedOperation，而它的 str(e) 只有一个单词 seek，拼起来就是 UnsupportedOperation:seek。原因是 tell 并非只读一个内存变量那么简单，它需要通过 seek 当前相对位置向底层查询逻辑偏移。因此给自定义流写调试日志或指标时，无脑把 `pos = s.tell()` 拼进日志字符串会在不可寻址流上直接抛出第二个异常，必须先判 seekable。

`peek_short_raw_one_call=true` 补齐了 peek「可能少于 n」的那一半证据：在 ShortRaw 上 peek(4) 返回 b'ab'，底层 readinto 只被调用了 1 次；紧接着 brd.read(2) 仍然返回 b'ab'，且 sr3.calls 保持 1 不变，说明这 2 字节仍留在缓冲里等着被正常读走，peek 既没消费它们也没触发多余填充。最后 `rawio_base_defaults_exceptions=true` 区分了三个看似相近却完全不同的异常：空继承的 EmptyRaw 实例 readable、writable、seekable 全为 False；直接调它的 read(5) 抛 NotImplementedError，因为基类默认 readinto 未实现；而把这个对象传给 BufferedReader 或 BufferedWriter 构造器时，还没走到 readinto 就被预检拒绝并抛 UnsupportedOperation。`close_after_detach_raw_survives=true` 与 `adv_tempdir_cleaned=true` 最后确认 BufferedReader detach 后 close 报错但交出的 raw 仍能完整读出 b'hello' 并由我们手动关闭，整个临时目录无任何残留句柄。

## 注意事项与适用边界

- 构造缓冲包装器抛 UnsupportedOperation 时底层 raw 不会替你关闭；若没放进 finally 兜底关闭，Windows 上残留句柄会让临时目录清理报 WinError 32 权限错误。
- detach 之后绝不要再在统一的 finally 或 with 收尾里无条件调用包装器的 close：实测它会抛 ValueError 且消息是 raw stream has been detached，容易掩盖 try 块里的原始异常。
- 判断 peek 结果做协议魔数校验时只比较返回切片与有效长度，不要写 len(peek(n)) 等于 n 的假设；缓冲预读多时它会返回比 n 更多的字节，底层短读时又会更少。
- 不要把同一个 fd 同时交给两个默认 closefd=True 的 FileIO 包装：一方关闭后描述符编号可能被系统复用，另一方再 close 会误关无关资源；共享生存期时用 closefd=False 明确唯一属主。

