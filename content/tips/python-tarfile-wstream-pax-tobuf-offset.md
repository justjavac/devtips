---
title: tarfile 头部编解码、PAX 偏移与流式读写模式深坑
slug: python-tarfile-wstream-pax-tobuf-offset
summary: 实测 TarInfo 头块编解码、PAX 层级偏移与 w 和 r 管道流模式的精确边界。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-09'
publishedAt: '2026-08-09'
tags:
- python
- tarfile
- pax
- archive
- stdlib
---

手工打包或解析 tar 归档时，真正决定兼容性的是 512 字节头块格式、`pax_headers` 的两级作用域、偏移字段含义以及流式模式只能单遍前进这四件事，而不是上层一句打包命令。

标准库里现成的 `python-tarfile-safe-filter-data` 专文讲的是解包安全过滤器（`data`、`tar`、`fully_trusted`）与防越界写盘，本篇刻意划清边界：全程只用 `io.BytesIO`、不可 seek 内存 sink 和 `tempfile.TemporaryDirectory()` 里的真实文件做 `gettarinfo` 来源，只通过 `extractfile` 在内存里读字节，**绝不调用 `extract` 或 `extractall` 落盘解包**，并在脚本顶部屏蔽 `DeprecationWarning` 保证 stderr 零字节。下面所有结论都在 Python 3.13.10 Windows 版实测多轮一致。

tar 格式的反直觉细节密度远超一般开发者预期：`TarInfo` 默认修改时间是纪元秒 `0` 而不是当前时间，`tobuf` 算完校验和却不回写原对象的 `chksum` 字段；GNU 头部的 ustar 魔数末尾是空格而 USTAR 与 PAX 是 NUL；成员级 `x` 扩展头让 `m.offset` 指向扩展头块而非主文件头块，全局 `g` 头却不会计入成员 `offset`；`TarFile` 本身实现了 `__iter__` 却没有 `__next__`，直接对它调用 `next()` 会抛 `TypeError`。

最容易让人误判的是 `'r|'` 单遍读取流：`getnames()` 和 `getmember()` 看起来“只是查名字”，实际上会把整条流一路扫描到 EOF 并把全部 `TarInfo` 缓存进内存，随后你遍历成员能拿到名字、也能拿到 `extractfile` 返回的文件对象，却在 `.read()` 时集体撞上 `'seeking backwards is not allowed'` 的 `StreamError`。本文把这条症状链与长文件名三种格式的存储策略、大数值字段溢出编码放在一起逐块字节验证。

## 操作与核心参数

这段核心代码全程在内存操作：用 `tobuf` 对比 USTAR 与 GNU 魔数十六进制并确认原对象 `chksum` 不回写；再写一个带浮点 `mtime` 与成员级 `pax_headers` 的 PAX 归档，重开打印 `offset`、`offset_data` 与原始字符串时间值。

后半段演示两种流模式边界：r 管道流上先调 `getnames()` 再 `.read()` 捕获 `StreamError`；用只含 `write` 的不可 seek sink 做 w 流写入，捕获 `extractfile` 的 `OSError` 并查看关闭后的记录字节数。

```python
import io
import sys
import tarfile
import warnings
sys.stdout.reconfigure(newline='\n')
warnings.filterwarnings("ignore", category=DeprecationWarning)
ti = tarfile.TarInfo("hello.txt")
ti.size, ti.mtime = 5, 1700000000
bu = ti.tobuf(tarfile.USTAR_FORMAT, "utf-8", "surrogateescape")
bg = ti.tobuf(tarfile.GNU_FORMAT, "utf-8", "surrogateescape")
print("magic_ustar_gnu_hex:", bu[257:263].hex(), bg[257:263].hex(), "obj_chksum:", ti.chksum)
bio = io.BytesIO()
with tarfile.open(fileobj=bio, mode="w", format=tarfile.PAX_FORMAT) as tf:
    t1 = tarfile.TarInfo("frac.txt")
    t1.size, t1.mtime = 3, 1234.5
    t1.pax_headers = {"mtime": "1234.50", "vendor.tag": "v1"}
    tf.addfile(t1, io.BytesIO(b"abc"))
    t2 = tarfile.TarInfo("second.txt")
    t2.size, t2.mtime = 4, 10
    tf.addfile(t2, io.BytesIO(b"1234"))
raw = bio.getvalue()
bio.seek(0)
with tarfile.open(fileobj=bio, mode="r:") as tr:
    m1, m2 = tr.getmembers()
    print("tar_bytes:", len(raw), "global_pax_keys:", len(tr.pax_headers))
    print("m1_offsets:", m1.offset, m1.offset_data, "pax_mtime:", m1.pax_headers["mtime"])
    print("m2_offsets:", m2.offset, m2.offset_data, "data:", tr.extractfile(m2).read())
with tarfile.open(fileobj=io.BytesIO(raw), mode="r|") as rs:
    rs.getnames()
    first = next(iter(rs))
    try:
        rs.extractfile(first).read()
    except tarfile.StreamError as e:
        print("r_pipe_after_getnames:", type(e).__name__, str(e))
class Sink:
    def __init__(self): self.buf = bytearray()
    def write(self, b): self.buf.extend(b); return len(b)
sink = Sink()
with tarfile.open(fileobj=sink, mode="w|") as tw:
    t = tarfile.TarInfo("w.txt")
    t.size = 2
    tw.addfile(t, io.BytesIO(b"hi"))
    try:
        tw.extractfile("w.txt")
    except OSError as e:
        print("w_pipe_extract_err:", str(e))
print("w_pipe_sink_bytes:", len(sink.buf))
```

| 实测行为与底层含义 | 定义与默认值 | 实测行为与底层含义 |
|---|---|---|
| `USTAR_FORMAT` / `GNU_FORMAT` / `PAX_FORMAT` | 取值为整数 0、1、2，库默认格式常量为 2 | 决定长名与大数字段策略；Python 3.13 默认 `DEFAULT_FORMAT` 就是 PAX 格式 2 |
| `TarInfo` 新建对象默认字段属性 | `mode` 为 420（`0o644`），`mtime` 为 0 | `uid`、`gid`、`size`、`chksum` 均为 0，`type` 为 `b"0"`，`pax_headers` 为空字典 |
| `tobuf(format, encoding, errors)` | 三参签名，分别默认 2、`utf-8`、`surrogateescape` | 返回至少一个 512 字节头块但不回写 `chksum` 到原对象；超字段数值范围抛 `ValueError` |
| `pax_headers` 构造参数与实例属性 | 全局键经 `tarfile.open` 的 `**kwargs` 传给构造器 | 构造参数生成 `g` 全局块并合并进各成员视图；事后改字典属性不会补写全局块 |
| `offset` 与 `offset_data` | 读写时由 TarFile 维护的字节位置 | `offset` 不含全局 `g` 块但含成员自身 `x` 或 `L` 头，`offset_data` 是真正数据起始处 |
| 流式写模式（首参 w 紧跟管道竖线符号） | 只要求 fileobj 提供 `write` 方法 | 允许非 seek sink；`getnames` 可读内存列表，但 `extractfile` 对任何成员都抛 `OSError` |
| 流式读模式（首参 r 紧跟管道竖线符号） | 单遍前进读取，返回 `generator` 迭代器 | 先 `getnames` 或 `getmember` 会把流扫到 EOF 并缓存元数据，之后读内容抛 `StreamError` |

## 自定义归档索引构建与不可 seek 管道传输场景

真实工程里有两类任务特别容易撞上本篇的机制。第一类是构建自己的备份清单或远程对象索引：你需要在不落盘解包的前提下记录每个文件的字节范围与 PAX 元数据，之后按索引快速抽取。如果你只记录 `m.offset` 并假设那就是主 ustar 头的位置，遇到带成员级 `x` 扩展头或 GNU `L` 长名头的成员就会算错位置——因为 `m.offset` 把该成员自己的扩展头块也算进了起点（在无全局 `g` 头时指向偏移 0 的扩展头），而读数据必须用 `offset_data`，它才是跳过所有前置扩展头与主头块后真正文件内容所在的偏移。例如本机实测 `frac.txt` 的 `m.offset` 为 0、`offset_data` 为 1536，主 ustar 头块其实在偏移 1024。

第二类场景是通过只支持顺序 `write` 的管道或流式 sink 向外输出归档。把自定义 `NonSeekSink`（只实现返回写入字节数的 `write` 方法，故意不实现 `seek` 和 `tell`）传给 `tarfile.open(fileobj=sink, mode=...)` 的 w 管道模式，写入可以正常完成，而且写模式下 `getnames()` 和 `getmembers()` 依然返回内存里累计的 `TarInfo` 列表——这很容易让人误以为接着就能 `extractfile` 校验内容，实际上 `extractfile` 对存在的成员也会立刻抛 `OSError`，消息是 `"bad operation for mode 'w'"`（注意消息里的模式字符串写的是 `'w'`，不带管道竖线）。因此写流模式下要做内容自检，应当用源数据 `BytesIO` 自行核对或在写完之后重新以随机访问模式读取完整字节。

第三类常见事故发生在消费上游流式输入时：上游边传字节你边用 r 管道模式打开 `BytesIO` 或网络之外的本地流，你想先 `getnames()` 看看里面有什么文件，再决定读哪几个。名字列表确实顺利返回了，你也确实能通过 `for m in rs` 或 `next(iter(rs))` 拿到成员对象，但一读 `.read()` 就报 `'seeking backwards is not allowed'`。原因不是文件损坏，而是 `getnames()`、`getmembers()`、`getmember()` 内部都会调用迭代逻辑把流消耗到末尾并把 `TarInfo` 存进 `self.members`，此后迭代器只是重放缓存的元数据，底层流位置却在 EOF。要避免这个问题只有两条干净路径：需要先看目录清单再挑着读时，把上游字节先收集进可 seek 的 `BytesIO` 并用 `'r:'`（随机访问模式）打开；或者坚持单遍流式模式，严格按迭代顺序每 `next` 出一个成员就立刻读完它的 `extractfile` 数据，绝不提前调 `getnames`、`getmember`，也绝不跳读后再回头补读前面的成员。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import io
import sys
import tarfile
import warnings

warnings.filterwarnings('ignore', category=DeprecationWarning)
sys.stdout.reconfigure(newline='\n')


def scan_header_blocks(raw):
    blocks = []
    for off in range(0, len(raw), 512):
        blk = raw[off:off + 512]
        if not blk.strip(b'\x00'):
            break
        tflag = chr(blk[156])
        if blk[257:263] in (b'ustar\x00', b'ustar ') or tflag in ('x', 'g', 'L'):
            nm = blk[:100].split(b'\x00')[0].decode('utf-8')
            blocks.append((off, tflag, nm))
    return blocks


results = []

ok = False
try:
    flags = [tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE, tarfile.SYMTYPE,
             tarfile.LNKTYPE, tarfile.XHDTYPE, tarfile.XGLTYPE, tarfile.GNUTYPE_LONGNAME]
    ok = (tarfile.USTAR_FORMAT == 0 and tarfile.GNU_FORMAT == 1 and tarfile.PAX_FORMAT == 2
          and tarfile.DEFAULT_FORMAT == 2 and tarfile.BLOCKSIZE == 512
          and tarfile.RECORDSIZE == 10240 and tarfile.LENGTH_NAME == 100
          and all(isinstance(x, bytes) and len(x) == 1 for x in flags)
          and flags == [b'0', b'\x00', b'5', b'2', b'1', b'x', b'g', b'L'])
except Exception:
    ok = False
results.append(('format_constants_type_flags', ok))

ok = False
try:
    sro = [c.__name__ for c in tarfile.StreamError.__mro__]
    hro = [c.__name__ for c in tarfile.HeaderError.__mro__]
    subro = [c.__name__ for c in tarfile.SubsequentHeaderError.__mro__]
    subs = [issubclass(x, tarfile.HeaderError) for x in
            (tarfile.InvalidHeaderError, tarfile.EOFHeaderError, tarfile.SubsequentHeaderError)]
    ok = (sro == ['StreamError', 'TarError', 'Exception', 'BaseException', 'object']
          and hro == ['HeaderError', 'TarError', 'Exception', 'BaseException', 'object']
          and subro == ['SubsequentHeaderError', 'HeaderError', 'TarError', 'Exception', 'BaseException', 'object']
          and subs == [True, True, True] and not issubclass(tarfile.StreamError, OSError)
          and issubclass(tarfile.HeaderError, tarfile.TarError))
except Exception:
    ok = False
results.append(('tar_exception_mro_hierarchy', ok))

ok = False
try:
    ti = tarfile.TarInfo('hello.txt')
    dflt_ok = (ti.mode == 420 and ti.mode == 0o644 and ti.uid == 0 and ti.gid == 0 and ti.size == 0
               and ti.mtime == 0 and ti.chksum == 0 and ti.type == b'0'
               and ti.linkname == '' and ti.uname == '' and ti.gname == ''
               and ti.pax_headers == {} and ti.offset == 0 and ti.offset_data == 0)
    ti.size = 5
    ti.mtime = 1700000000
    ti.uid = 1000
    ti.gid = 1000
    ti.uname = 'alice'
    ti.gname = 'users'
    bu = ti.tobuf(tarfile.USTAR_FORMAT, 'utf-8', 'surrogateescape')
    bg = ti.tobuf(tarfile.GNU_FORMAT, 'utf-8', 'surrogateescape')
    bp = ti.tobuf(tarfile.PAX_FORMAT, 'utf-8', 'surrogateescape')
    ok = (dflt_ok and len(bu) == 512 and len(bg) == 512 and len(bp) == 512
          and bu[257:263] == b'ustar\x00' and bg[257:263] == b'ustar ' and bp[257:263] == b'ustar\x00'
          and ti.chksum == 0 and len(ti.tobuf(tarfile.USTAR_FORMAT)) == 512)
except Exception:
    ok = False
results.append(('tarinfo_defaults_tobuf_magic', ok))

ok = False
try:
    ti = tarfile.TarInfo('hello.txt')
    ti.size = 5
    ti.mtime = 1700000000
    ti.uid = 1000
    ti.gid = 1000
    ti.uname = 'alice'
    ti.gname = 'users'
    bu = ti.tobuf(tarfile.USTAR_FORMAT, 'utf-8', 'surrogateescape')
    rt = tarfile.TarInfo.frombuf(bu[:512], 'utf-8', 'surrogateescape')
    rt_ok = (rt.name == 'hello.txt' and rt.size == 5 and rt.mtime == 1700000000 and rt.mode == 420
             and rt.uid == 1000 and rt.gid == 1000 and rt.uname == 'alice' and rt.gname == 'users')
    bad = bytearray(bu[:512])
    bad[0] ^= 0xFF
    chk_err = None
    try:
        tarfile.TarInfo.frombuf(bytes(bad), 'utf-8', 'surrogateescape')
    except Exception as e:
        chk_err = (type(e).__name__, str(e), isinstance(e, tarfile.HeaderError))
    zero_err = None
    try:
        tarfile.TarInfo.frombuf(bytes(512), 'utf-8', 'surrogateescape')
    except Exception as e:
        zero_err = (type(e).__name__, str(e), isinstance(e, tarfile.HeaderError))
    ok = (rt_ok and chk_err == ('InvalidHeaderError', 'bad checksum', True)
          and zero_err == ('EOFHeaderError', 'end of file header', True))
except Exception:
    ok = False
results.append(('frombuf_roundtrip_header_errors', ok))

ok = False
try:
    bio = io.BytesIO()
    with tarfile.open(fileobj=bio, mode='w', format=tarfile.PAX_FORMAT) as tf:
        t1 = tarfile.TarInfo('frac.txt')
        t1.size = 3
        t1.mtime = 1234.5
        t1.pax_headers = {'vendor.tag': 'custom-value', 'mtime': '1234.50'}
        tf.addfile(t1, io.BytesIO(b'abc'))
        t2 = tarfile.TarInfo('second.txt')
        t2.size = 4
        t2.mtime = 10
        tf.addfile(t2, io.BytesIO(b'1234'))
        w_names_ok = tf.getnames() == ['frac.txt', 'second.txt'] and len(tf.getmembers()) == 2
    raw = bio.getvalue()
    hdrs = scan_header_blocks(raw)
    bio.seek(0)
    with tarfile.open(fileobj=bio, mode='r:') as tr:
        ms = tr.getmembers()
        m1, m2 = ms[0], ms[1]
        m1_ok = (m1.name == 'frac.txt' and m1.size == 3 and m1.mtime == 1234.5 and isinstance(m1.mtime, float)
                 and m1.offset == 0 and m1.offset_data == 1536
                 and sorted(m1.pax_headers.items()) == [('mtime', '1234.50'), ('vendor.tag', 'custom-value')]
                 and m1.isreg() and m1.isfile())
        m2_ok = (m2.name == 'second.txt' and m2.size == 4 and m2.mtime == 10
                 and m2.offset == 2048 and m2.offset_data == 2560 and m2.pax_headers == {})
        data_ok = tr.extractfile('frac.txt').read() == b'abc' and tr.extractfile(m2).read() == b'1234'
        tr_pax_ok = tr.pax_headers == {}
    ok = (w_names_ok and len(raw) == 10240 and len(raw) % 512 == 0 and len(raw) % 10240 == 0
          and hdrs == [(0, 'x', '././@PaxHeader'), (1024, '0', 'frac.txt'), (2048, '0', 'second.txt')]
          and m1_ok and m2_ok and data_ok and tr_pax_ok)
except Exception:
    ok = False
results.append(('pax_member_x_layout_offsets', ok))

ok = False
try:
    bio_g = io.BytesIO()
    with tarfile.open(fileobj=bio_g, mode='w', format=tarfile.PAX_FORMAT,
                      pax_headers={'global.tag': 'gval'}) as tf:
        t = tarfile.TarInfo('gm.txt')
        t.size = 2
        t.mtime = 5
        tf.addfile(t, io.BytesIO(b'hi'))
        tf.pax_headers['late.tag'] = 'late_only_dict'
    bio_g.seek(0)
    with tarfile.open(fileobj=bio_g, mode='r:') as tr:
        mg = tr.getmembers()[0]
        ok = (sorted(tr.pax_headers.items()) == [('global.tag', 'gval')]
              and sorted(mg.pax_headers.items()) == [('global.tag', 'gval')]
              and mg.offset == 1024 and mg.offset_data == 1536
              and 'late.tag' not in tr.pax_headers and 'late.tag' not in mg.pax_headers
              and len(tr.getnames()) == 1 and tr.extractfile(mg).read() == b'hi')
except Exception:
    ok = False
results.append(('pax_global_ctor_vs_dict_edit', ok))

ok = False
try:
    b_nr = io.BytesIO()
    with tarfile.open(fileobj=b_nr, mode='w', format=tarfile.USTAR_FORMAT) as tf:
        td_info = tarfile.TarInfo('d/')
        td_info.type = tarfile.DIRTYPE
        tf.addfile(td_info)
        tl = tarfile.TarInfo('lnk_file')
        tl.type = tarfile.SYMTYPE
        tl.linkname = 'real.txt'
        tf.addfile(tl)
        tl2 = tarfile.TarInfo('lnk_dir')
        tl2.type = tarfile.SYMTYPE
        tl2.linkname = 'd/'
        tf.addfile(tl2)
        thl = tarfile.TarInfo('hl_real')
        thl.type = tarfile.LNKTYPE
        thl.linkname = 'real.txt'
        tf.addfile(thl)
        tr_f = tarfile.TarInfo('real.txt')
        tr_f.size = 4
        tr_f.mtime = 0
        tf.addfile(tr_f, io.BytesIO(b'real'))
    b_nr.seek(0)
    with tarfile.open(fileobj=b_nr, mode='r:') as tr:
        m_dir, m_lf, m_ld, m_hl, m_rf = tr.getmembers()
        sym_file_bytes = tr.extractfile(m_lf).read()
        attr_err = False
        try:
            tr.extractfile(m_dir).read()
        except AttributeError:
            attr_err = True
        ok = (tr.extractfile(m_dir) is None and tr.extractfile(m_ld) is None
              and sym_file_bytes == b'real' and tr.extractfile('lnk_file').read() == b'real'
              and m_dir.isdir() and not m_dir.isfile()
              and m_lf.issym() and not m_lf.islnk() and not m_lf.isfile()
              and m_hl.islnk() and not m_hl.issym() and attr_err)
except Exception:
    ok = False
results.append(('extractfile_dir_and_symlinks', ok))

ok = False
try:
    split_name = ('p' * 90 + '/') + 'inner_name.txt'
    len_split = len(split_name) == 105 and len('inner_name.txt') == 14
    b100 = io.BytesIO()
    with tarfile.open(fileobj=b100, mode='w', format=tarfile.USTAR_FORMAT) as tf:
        t = tarfile.TarInfo('x' * 100)
        t.mtime = 1
        tf.addfile(t)
    b100.seek(0)
    with tarfile.open(fileobj=b100, mode='r:') as tr:
        n100_ok = tr.getmembers()[0].name == 'x' * 100
    err101 = None
    try:
        bb = io.BytesIO()
        with tarfile.open(fileobj=bb, mode='w', format=tarfile.USTAR_FORMAT) as tf:
            tf.addfile(tarfile.TarInfo('x' * 101))
    except ValueError as e:
        err101 = str(e)
    bs = io.BytesIO()
    with tarfile.open(fileobj=bs, mode='w', format=tarfile.USTAR_FORMAT) as tf:
        t = tarfile.TarInfo(split_name)
        t.size = 1
        t.mtime = 100
        tf.addfile(t, io.BytesIO(b'x'))
    raw_s = bs.getvalue()
    bs.seek(0)
    with tarfile.open(fileobj=bs, mode='r:') as tr:
        m = tr.getmembers()[0]
        prefix_bytes = raw_s[m.offset + 345:m.offset + 500].rstrip(b'\x00')
        ustar_split_ok = (m.name == split_name and m.pax_headers == {}
                          and prefix_bytes == ('p' * 90).encode('utf-8')
                          and raw_s[m.offset + 257:m.offset + 263] == b'ustar\x00')
    ok = len_split and n100_ok and err101 == 'name is too long' and ustar_split_ok
except Exception:
    ok = False
results.append(('ustar_prefix_split_and_101_limit', ok))

ok = False
try:
    split_name = ('p' * 90 + '/') + 'inner_name.txt'
    unsp_name = 'd/' + ('a' * 120) + '.txt'
    u_err = None
    try:
        bb = io.BytesIO()
        with tarfile.open(fileobj=bb, mode='w', format=tarfile.USTAR_FORMAT) as tf:
            tf.addfile(tarfile.TarInfo(unsp_name))
    except ValueError as e:
        u_err = str(e)
    gnu_all_ok = True
    pax_all_ok = True
    for nm in (split_name, unsp_name):
        bg = io.BytesIO()
        with tarfile.open(fileobj=bg, mode='w', format=tarfile.GNU_FORMAT) as tf:
            t = tarfile.TarInfo(nm)
            t.size = 1
            t.mtime = 100
            tf.addfile(t, io.BytesIO(b'x'))
        raw_g = bg.getvalue()
        bg.seek(0)
        with tarfile.open(fileobj=bg, mode='r:') as tr:
            m = tr.getmembers()[0]
            pref = raw_g[m.offset + 345:m.offset + 500].rstrip(b'\x00')
            if not (m.name == nm and m.pax_headers == {} and pref == b''
                    and raw_g[m.offset + 257:m.offset + 263] == b'ustar ' and len(raw_g) == 10240):
                gnu_all_ok = False
        bp = io.BytesIO()
        with tarfile.open(fileobj=bp, mode='w', format=tarfile.PAX_FORMAT) as tf:
            t = tarfile.TarInfo(nm)
            t.size = 1
            t.mtime = 100
            tf.addfile(t, io.BytesIO(b'x'))
        raw_p = bp.getvalue()
        bp.seek(0)
        with tarfile.open(fileobj=bp, mode='r:') as tr:
            m = tr.getmembers()[0]
            pref = raw_p[m.offset + 345:m.offset + 500].rstrip(b'\x00')
            if not (m.name == nm and sorted(m.pax_headers.keys()) == ['path'] and pref == b''
                    and raw_p[m.offset + 257:m.offset + 263] == b'ustar\x00'):
                pax_all_ok = False
    ok = u_err == 'name is too long' and gnu_all_ok and pax_all_ok
except Exception:
    ok = False
results.append(('longname_gnu_vs_pax_strategies', ok))

ok = False
try:
    class NonSeekSink:
        def __init__(self):
            self.data = bytearray()
            self.writes = 0

        def write(self, b):
            self.writes += 1
            self.data.extend(b)
            return len(b)

    sink = NonSeekSink()
    with tarfile.open(fileobj=sink, mode='w|') as tw:
        t = tarfile.TarInfo('present.txt')
        t.size = 2
        t.mtime = 0
        tw.addfile(t, io.BytesIO(b'hi'))
        names_ok = tw.getnames() == ['present.txt'] and len(tw.getmembers()) == 1
        ke_args = None
        try:
            tw.getmember('missing_zz')
        except KeyError as e:
            ke_args = e.args
        os_str = None
        os_type = None
        try:
            tw.extractfile('present.txt')
        except OSError as e:
            os_type = type(e)
            os_str = str(e)
        os_obj_str = None
        try:
            tw.extractfile(t)
        except OSError as e:
            os_obj_str = str(e)
    ok = (not hasattr(sink, 'seek') and not hasattr(sink, 'tell') and names_ok
          and ke_args == ("filename 'missing_zz' not found",)
          and os_type is OSError and os_str == "bad operation for mode 'w'"
          and os_obj_str == "bad operation for mode 'w'"
          and len(sink.data) == 10240 and len(sink.data) % 512 == 0 and sink.writes > 0)
except Exception:
    ok = False
results.append(('wstream_nonseek_sink_errors', ok))

names = [n for n, _ in results]
if len(results) != 10 or len(set(names)) != 10 or not all(v is True for _, v in results):
    for n, v in results:
        if v is not True:
            sys.stderr.write('FAILED: ' + n + '\n')
    sys.exit(1)
for n, _ in results:
    sys.stdout.write(n + '=true\n')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
format_constants_type_flags=true
tar_exception_mro_hierarchy=true
tarinfo_defaults_tobuf_magic=true
frombuf_roundtrip_header_errors=true
pax_member_x_layout_offsets=true
pax_global_ctor_vs_dict_edit=true
extractfile_dir_and_symlinks=true
ustar_prefix_split_and_101_limit=true
longname_gnu_vs_pax_strategies=true
wstream_nonseek_sink_errors=true
```

![tarfile 头部编解码、PAX 偏移与流式读写模式深坑 终端实测输出截图](/images/python-tarfile-wstream-pax-tobuf-offset-output.png)

前两组 `format_constants_type_flags=true` 与 `tar_exception_mro_hierarchy=true` 定下常量与异常坐标。`USTAR_FORMAT`、`GNU_FORMAT`、`PAX_FORMAT` 分别为 0、1、2，Python 3.13 默认 `DEFAULT_FORMAT` 就是 2；`BLOCKSIZE` 为 512、`RECORDSIZE` 为 10240（20 块）、`LENGTH_NAME` 为 100。类型标志全是单字节 `bytes`：`REGTYPE` 为 `b'0'`、`AREGTYPE` 为 `b'\x00'`、`DIRTYPE` 为 `b'5'`、`SYMTYPE` 为 `b'2'`、`LNKTYPE` 为 `b'1'`、`XHDTYPE` 为 `b'x'`、`XGLTYPE` 为 `b'g'`、`GNUTYPE_LONGNAME` 为 `b'L'`。异常上 `StreamError` 直接继承 `TarError` 而非 `OSError`；`InvalidHeaderError`、`EOFHeaderError`、`SubsequentHeaderError` 全是 `HeaderError` 子类。

第 3、4 组 `tarinfo_defaults_tobuf_magic=true` 与 `frombuf_roundtrip_header_errors=true` 验证头块编解码。`TarInfo('hello.txt')` 默认 `mode` 为 420（`0o644`），`uid`、`gid`、`size`、`mtime`、`chksum` 全为 0，`type` 为 `b'0'`，三个名字串属性为空，`pax_headers` 为空字典，`offset` 与 `offset_data` 都是 0——默认 `mtime` 是纪元秒 0 而非当前时钟，手工构造天然确定。设置 `size` 为 5、`mtime` 为 1700000000 等字段后三种格式 `tobuf` 都返回 512 字节头块，魔数 `[257:263]` USTAR/PAX 是 `b'ustar\x00'`、GNU 是 `b'ustar '`（空格结尾），原对象 `chksum` 仍为 0。`frombuf` 三参往返精确还原字段；首字节异或 `0xFF` 后抛 `InvalidHeaderError` 且 `str(e)` 为 `'bad checksum'`，全零 512 块抛 `EOFHeaderError` 且 `str(e)` 为 `'end of file header'`（全零块是逻辑结束标记）。

第 5、6 组 `pax_member_x_layout_offsets=true` 与 `pax_global_ctor_vs_dict_edit=true` 是 PAX 两级作用域核心。第一组写 `frac.txt`（`b'abc'`，`mtime` 为 1234.5，成员 `pax_headers` 含 `'vendor.tag'` 与 `'mtime'` 字符串 `'1234.50'`）和 `second.txt`（`b'1234'`，`mtime` 为 10）：普通 w 模式内 `getnames` 可查；归档总长 10240，非零头块为 `(0, 'x', '././@PaxHeader')`、`(1024, '0', 'frac.txt')`、`(2048, '0', 'second.txt')`。以 r 加冒号模式重开：`frac.txt` 的 `offset` 为 **0**（含前置成员 `x` 头）、`offset_data` 为 **1536**，`m.mtime` 是浮点 `1234.5` 而 `pax_headers['mtime']` 保留 `'1234.50'`，`isreg()` 与 `isfile()` 皆真；`second.txt` 的 `offset` 为 2048、`offset_data` 为 2560、`pax_headers` 为空；`tr.pax_headers` 是 `{}`——成员 `x` 键只进成员视图、不进归档全局字典。

`pax_global_ctor_vs_dict_edit=true` 用构造参数 `pax_headers` 写入 `'global.tag'` 为 `'gval'` 及 `'gm.txt'`（`b'hi'`）。读回时 `tr.pax_headers` 与 `mg.pax_headers` 排序键值对都含 `('global.tag', 'gval')`（全局键同时进全局视图与各成员默认视图），因 `g` 头在 0、数据在 512，`mg.offset` 为 1024、`offset_data` 为 1536。我们还在写模式内事后写 `tf.pax_headers` 加 `'late.tag'` 键，重开后成员和全局字典都没有它——**全局 PAX 记录必须经 `tarfile.open` 的 `pax_headers` 构造参数传入，事后改字典不补写 `g` 块**。`tarfile.open` 签名用 `**kwargs` 把 `pax_headers` 透传给 `TarFile.__init__`。

第 7 组 `extractfile_dir_and_symlinks=true` 测 `extractfile` 对非普通成员的行为：目录 `d/` 与指目录软链接 `lnk_dir` 返回 `None`（对返回值直接调 `.read()` 抛 `AttributeError`）；指普通文件的软链接 `lnk_file`（linkname `'real.txt'`）在归档内解析目标并返回 `b'real'`，按字符串名调用也一样。谓词上软链接 `issym()` 真、`islnk()` 假（`islnk` 判 `b'1'` 硬链接，硬链接成员实测 `islnk()` 真）、`isfile()` 假——能否 `extractfile` 出数据不能只用 `isfile()` 过滤，判断返回值非 `None` 更稳。

第 8、9、10 组覆盖长名与 w 流。`ustar_prefix_split_and_101_limit=true` 中 `'x'*100` 在 USTAR 成功，101 字符抛 `ValueError('name is too long')`（显式 USTAR 不自动升级）；`('p' * 90 + '/') + 'inner_name.txt'` 长 **105**（末段 `'inner_name.txt'` 为 14 字符），USTAR 拆进 `prefix` 成功，`[345:500]` 去 NUL 恰为 90 个 `p` 的字节，`pax_headers` 空、魔数 `b'ustar\x00'`。`longname_gnu_vs_pax_strategies=true` 验证 126 字符的 `'d/' + ('a'*120) + '.txt'` 在 USTAR 同报 `'name is too long'`；GNU 下两种长名都读回原名，`pax_headers` 空、`prefix` 空、魔数 `b'ustar '`、归档长 10240；PAX 下两者 `pax_headers` 键都为 `['path']` 且 `prefix` 空——连 USTAR 可拆前缀的 105 串在 PAX 下也直接写 `'path'`。`wstream_nonseek_sink_errors=true` 用仅有 `write`（无 `seek`/`tell`）的 sink 以 w 加竖线模式写入：`getnames()` 返回 `['present.txt']`；`getmember('missing_zz')` 抛 `KeyError`，`e.args[0]` 为 `"filename 'missing_zz' not found"`（用 `.args[0]` 可避开 `KeyError.__str__` 的 repr 外层引号）；`extractfile` 传名或 `TarInfo` 都抛精确 `type(e) is OSError`，`str(e)` 为 `"bad operation for mode 'w'"`（模式串不带竖线）；关闭后总长 10240、`writes > 0`。

## 常见报错与排查对照

下面这张表把 `tarfile` 写入、头部解析与流式读取中最容易碰到的异常类型和看似反常的现象并列出来，方便先按异常类别定位再对照物理块布局排查。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `InvalidHeaderError` 报 bad checksum | 头块某字节被篡改或传入的不是头块起始边界，校验和重算不一致 | 检查文件偏移是否按 512 对齐，确认未把数据块误当头块喂给 `frombuf` |
| `EOFHeaderError` 报 end of file header | 把全零结束块直接传给 `frombuf`，触发逻辑结束标记识别 | 正常顺序读取交给 `TarFile` 处理结束块；手工扫描遇全零块应停止解析 |
| `ValueError` 报 name is too long | 指定 `USTAR_FORMAT` 时单段名超 100 或找不到合规的 `prefix` 拆分点 | 需要长路径时改用默认 PAX 或 GNU 格式，不要强行指定 USTAR |
| `ValueError` 报 overflow in number field | USTAR 八进制数字段无法容纳超大 uid、gid 或 size 数值 | 大数值改用 GNU（base-256）或 PAX（扩展键以字符串记录数值）格式 |
| 写模式 `extractfile` 抛 `OSError` | 在 `w` 或 w 管道写模式下试图读取成员内容，消息中模式名仅显示为 w | 写模式只做写入与内存成员名查询，读内容须在关闭后重开读模式 |
| `StreamError` 报不能回退 seek | r 管道模式下先调 `getnames` 或 `getmember`，或跳过成员后再读旧成员 | 改用可 seek 的 r 加冒号随机访问模式，或严格按序边迭代边立即消费 |
| `next(tf)` 抛 `TypeError` 不是迭代器 | `TarFile` 只实现生成器 `__iter__`，自身未实现 `__next__` | 用 `for m in tf` 遍历，或先 `it = iter(tf)` 再对 `it` 调 `next(it)` |

## 单遍流诊断、块级偏移追踪与路径规范化实测

进阶脚本专门解剖四块深水区：`TarFile` 迭代协议与 r 管道模式的四种读写顺序、PAX 全局键与成员键合并时 `offset` 的精确定位规则、`tobuf` 校验和字段与大数值编码在三种格式间的差异，以及 Windows 上 `gettarinfo` 对盘符、反斜杠与 `..` 段的字面处理。

脚本中所有临时真实文件都放在 `tempfile.TemporaryDirectory()` 内并在退出时自动清理，stdout 只输出 10 行固定布尔标记，不打印任何随机临时路径或含地址的对象 `repr`。

```python
import io
import os
import sys
import tarfile
import tempfile
import warnings

warnings.filterwarnings('ignore', category=DeprecationWarning)
sys.stdout.reconfigure(newline='\n')


def make_two():
    b = io.BytesIO()
    with tarfile.open(fileobj=b, mode='w', format=tarfile.USTAR_FORMAT) as tf:
        for nm, data in [('a.txt', b'aaaaa'), ('b.txt', b'bbbb')]:
            t = tarfile.TarInfo(nm)
            t.size = len(data)
            t.mtime = 0
            tf.addfile(t, io.BytesIO(data))
    return b.getvalue()


results = []
raw2 = make_two()

ok = False
try:
    with tarfile.open(fileobj=io.BytesIO(raw2), mode='r:') as tr:
        it_r = iter(tr)
        r_gen_ok = type(it_r).__name__ == 'generator' and it_r is not tr
        r_first = next(it_r).name
    with tarfile.open(fileobj=io.BytesIO(raw2), mode='r|') as rs:
        it_s = iter(rs)
        s_gen_ok = type(it_s).__name__ == 'generator' and it_s is not rs
        s_first = next(it_s).name
        next_err = None
        try:
            next(rs)
        except TypeError as e:
            next_err = str(e)
    with tarfile.open(fileobj=io.BytesIO(raw2), mode='r:') as tr2:
        next_err_r = None
        try:
            next(tr2)
        except TypeError as e:
            next_err_r = str(e)
    ok = (r_gen_ok and s_gen_ok and r_first == 'a.txt' and s_first == 'a.txt'
          and next_err == "'TarFile' object is not an iterator"
          and next_err_r == "'TarFile' object is not an iterator")
except Exception:
    ok = False
results.append(('tarfile_iter_generator_not_self', ok))

ok = False
try:
    with tarfile.open(fileobj=io.BytesIO(raw2), mode='r|') as rs:
        it = iter(rs)
        ma = next(it)
        da = rs.extractfile(ma).read()
        mb = next(it)
        db = rs.extractfile(mb).read()
        tail_stop = False
        try:
            next(it)
        except StopIteration:
            tail_stop = True
        ok = (ma.name == 'a.txt' and da == b'aaaaa' and mb.name == 'b.txt' and db == b'bbbb' and tail_stop)
except Exception:
    ok = False
results.append(('rstream_sequential_consume_ok', ok))

ok = False
try:
    with tarfile.open(fileobj=io.BytesIO(raw2), mode='r|') as rs2:
        gn = rs2.getnames()
        gm_len = len(rs2.getmembers())
        it2 = iter(rs2)
        mx = next(it2)
        mx2 = next(it2)
        ef_obj = rs2.extractfile(mx)
        read_err = None
        try:
            ef_obj.read()
        except Exception as e:
            read_err = (type(e).__name__, str(e), isinstance(e, tarfile.TarError))
        back_err = None
        try:
            rs2.extractfile(mx2).read()
        except Exception as e:
            back_err = (type(e).__name__, str(e))
        ok = (gn == ['a.txt', 'b.txt'] and gm_len == 2 and mx.name == 'a.txt' and mx2.name == 'b.txt'
              and type(ef_obj).__name__ == 'ExFileObject'
              and read_err == ('StreamError', 'seeking backwards is not allowed', True)
              and back_err == ('StreamError', 'seeking backwards is not allowed'))
except Exception:
    ok = False
results.append(('rstream_getnames_scans_eof_trap', ok))

ok = False
try:
    with tarfile.open(fileobj=io.BytesIO(raw2), mode='r|') as rs3:
        mb3 = rs3.getmember('b.txt')
        gm_before = len(rs3.members)
        er3 = None
        try:
            rs3.extractfile(mb3).read()
        except Exception as e:
            er3 = (type(e).__name__, str(e))
    with tarfile.open(fileobj=io.BytesIO(raw2), mode='r|') as rs3b:
        ef_by_name_err = None
        try:
            rs3b.extractfile('a.txt').read()
        except Exception as e:
            ef_by_name_err = (type(e).__name__, str(e))
    ok = (mb3.name == 'b.txt' and gm_before == 2
          and er3 == ('StreamError', 'seeking backwards is not allowed')
          and ef_by_name_err == ('StreamError', 'seeking backwards is not allowed'))
except Exception:
    ok = False
results.append(('rstream_getmember_caches_eof_trap', ok))

ok = False
try:
    with tarfile.open(fileobj=io.BytesIO(raw2), mode='r|') as rs4:
        it4 = iter(rs4)
        ma4 = next(it4)
        mb4 = next(it4)
        db4 = rs4.extractfile(mb4).read()
        back_err = None
        try:
            rs4.extractfile(ma4).read()
        except Exception as e:
            back_err = (type(e).__name__, str(e))
        next_stop_after_two = False
        try:
            next(it4)
        except StopIteration:
            next_stop_after_two = True
    with tarfile.open(fileobj=io.BytesIO(raw2), mode='r:') as tr_rc:
        names_first = tr_rc.getnames()
        b_first = tr_rc.extractfile('b.txt').read()
        a_after = tr_rc.extractfile('a.txt').read()
        offs = [(m.offset, m.offset_data) for m in tr_rc.getmembers()]
    ok = (db4 == b'bbbb' and back_err == ('StreamError', 'seeking backwards is not allowed')
          and next_stop_after_two and names_first == ['a.txt', 'b.txt']
          and b_first == b'bbbb' and a_after == b'aaaaa'
          and offs == [(0, 512), (1024, 1536)])
except Exception:
    ok = False
results.append(('rstream_skip_backtrack_vs_r_colon', ok))

ok = False
try:
    with tempfile.TemporaryDirectory() as td:
        fp = os.path.join(td, 'sub', 'f.txt')
        os.makedirs(os.path.dirname(fp))
        with open(fp, 'wb') as f:
            f.write(b'12345')
        with tarfile.open(fileobj=io.BytesIO(), mode='w') as tf:
            t_def = tf.gettarinfo(fp)
            exp_def = fp.split(':', 1)[1].replace('\\', '/').lstrip('/')
            t_td = tf.gettarinfo(fp, arcname=td)
            exp_td = td.split(':', 1)[1].replace('\\', '/').lstrip('/')
            t_dir_src = tf.gettarinfo(os.path.dirname(fp))
            ok = (t_def.name == exp_def and ':' not in t_def.name and '\\' not in t_def.name
                  and t_def.name.endswith('/sub/f.txt') and t_def.size == 5
                  and t_def.type == tarfile.REGTYPE and t_def.isfile()
                  and t_td.name == exp_td and t_td.size == 5 and t_td.type == tarfile.REGTYPE
                  and t_dir_src.type == tarfile.DIRTYPE and t_dir_src.isdir()
                  and not t_dir_src.name.endswith('/') and t_dir_src.size == 0)
except Exception:
    ok = False
results.append(('gettarinfo_default_and_dir_norm', ok))

ok = False
try:
    lit_map = [
        ('simple.txt', 'simple.txt'),
        ('a/b/../c.txt', 'a/b/../c.txt'),
        ('./lead.txt', './lead.txt'),
        ('/unix/abs.txt', 'unix/abs.txt'),
        ('C:/win/abs.txt', 'win/abs.txt'),
        ('D:\\win\\back.txt', 'win/back.txt'),
    ]
    with tempfile.TemporaryDirectory() as td:
        fp = os.path.join(td, 'f.txt')
        with open(fp, 'wb') as f:
            f.write(b'12345')
        with tarfile.open(fileobj=io.BytesIO(), mode='w') as tf:
            got = [(lit, tf.gettarinfo(fp, arcname=lit).name, tf.gettarinfo(fp, arcname=lit).size)
                   for lit, _ in lit_map]
    ok = all(g == (lit, exp, 5) for g, (lit, exp) in zip(got, lit_map))
except Exception:
    ok = False
results.append(('gettarinfo_literal_arcname_keeps_dots', ok))

ok = False
try:
    bio = io.BytesIO()
    with tarfile.open(fileobj=bio, mode='w', format=tarfile.PAX_FORMAT,
                      pax_headers={'vendor.tag': 'global-v', 'global.only': 'g1'}) as tf:
        t = tarfile.TarInfo('ov.txt')
        t.size = 1
        t.mtime = 3
        t.pax_headers = {'vendor.tag': 'member-v'}
        tf.addfile(t, io.BytesIO(b'z'))
        t2 = tarfile.TarInfo('plain.txt')
        t2.size = 1
        t2.mtime = 4
        tf.addfile(t2, io.BytesIO(b'p'))
    raw = bio.getvalue()
    blocks = []
    for off in (0, 1024, 2048, 3072):
        blk = raw[off:off + 512]
        blocks.append((off, chr(blk[156]), blk[:100].split(b'\x00')[0].decode('utf-8')))
    bio.seek(0)
    with tarfile.open(fileobj=bio, mode='r:') as tr:
        ov, pl = tr.getmembers()
        ok = (len(raw) == 10240
              and blocks == [(0, 'g', '././@PaxHeader'), (1024, 'x', '././@PaxHeader'),
                             (2048, '0', 'ov.txt'), (3072, '0', 'plain.txt')]
              and ov.offset == 1024 and ov.offset_data == 2560
              and sorted(ov.pax_headers.items()) == [('global.only', 'g1'), ('vendor.tag', 'member-v')]
              and pl.offset == 3072 and pl.offset_data == 3584
              and sorted(pl.pax_headers.items()) == [('global.only', 'g1'), ('vendor.tag', 'global-v')]
              and sorted(tr.pax_headers.items()) == [('global.only', 'g1'), ('vendor.tag', 'global-v')]
              and all(isinstance(v, str) for v in list(ov.pax_headers.values()) + list(tr.pax_headers.values())))
except Exception:
    ok = False
results.append(('pax_global_member_merge_and_offset', ok))

ok = False
try:
    ti = tarfile.TarInfo('hello.txt')
    ti.size = 5
    ti.mtime = 1700000000
    blk = ti.tobuf(tarfile.USTAR_FORMAT, 'utf-8', 'surrogateescape')
    chk_field = blk[148:156]
    calc_sum = sum(blk[:148]) + 8 * 32 + sum(blk[156:])
    chk_ok = (chk_field.endswith(b'\x00 ') and len(chk_field) == 8
              and int(chk_field.strip(b'\x00 '), 8) == calc_sum and ti.chksum == 0)
    u_ovf = None
    ti_big = tarfile.TarInfo('u.txt')
    ti_big.uid = 8 ** 8
    try:
        ti_big.tobuf(tarfile.USTAR_FORMAT, 'utf-8', 'surrogateescape')
    except ValueError as e:
        u_ovf = str(e)
    bg = io.BytesIO()
    with tarfile.open(fileobj=bg, mode='w', format=tarfile.GNU_FORMAT) as tf:
        t = tarfile.TarInfo('u.txt')
        t.size = 0
        t.mtime = 1
        t.uid = 8 ** 8
        tf.addfile(t)
    bg.seek(0)
    with tarfile.open(fileobj=bg, mode='r:') as tr:
        mg = tr.getmembers()[0]
        gnu_big_ok = mg.uid == 8 ** 8 and mg.pax_headers == {}
    bp = io.BytesIO()
    with tarfile.open(fileobj=bp, mode='w', format=tarfile.PAX_FORMAT) as tf:
        t = tarfile.TarInfo('u.txt')
        t.size = 0
        t.mtime = 1
        t.uid = 8 ** 8
        tf.addfile(t)
    bp.seek(0)
    with tarfile.open(fileobj=bp, mode='r:') as tr:
        mp = tr.getmembers()[0]
        pax_big_ok = (mp.uid == 8 ** 8 and mp.pax_headers.get('uid') == '16777216'
                      and isinstance(mp.pax_headers['uid'], str))
    ok = chk_ok and u_ovf == 'overflow in number field' and gnu_big_ok and pax_big_ok
except Exception:
    ok = False
results.append(('tobuf_checksum_and_numeric_overflow', ok))

ok = False
try:
    unsp_name = 'd/' + ('a' * 120) + '.txt'
    bg = io.BytesIO()
    with tarfile.open(fileobj=bg, mode='w', format=tarfile.GNU_FORMAT) as tf:
        t = tarfile.TarInfo(unsp_name)
        t.size = 1
        t.mtime = 100
        tf.addfile(t, io.BytesIO(b'x'))
    raw = bg.getvalue()
    blk0 = raw[:512]
    blk1 = raw[512:1024]
    blk2 = raw[1024:1536]
    bg.seek(0)
    with tarfile.open(fileobj=bg, mode='r:') as tr:
        m = tr.getmembers()[0]
        gnu_l_ok = (len(raw) == 10240 and len(unsp_name) == 126
                    and chr(blk0[156]) == 'L'
                    and blk0[:100].split(b'\x00')[0] == b'././@LongLink'
                    and int(blk0[124:136].strip(b'\x00 '), 8) == 127
                    and blk1[:127] == unsp_name.encode('utf-8') + b'\x00'
                    and blk1[127:] == bytes(512 - 127)
                    and blk2[:100] == unsp_name.encode('utf-8')[:100]
                    and blk2[257:263] == b'ustar '
                    and m.name == unsp_name and m.offset == 0 and m.offset_data == 1536)
    ok = gnu_l_ok
except Exception:
    ok = False
results.append(('gnu_longlink_physical_layout', ok))

names = [n for n, _ in results]
if len(results) != 10 or len(set(names)) != 10 or not all(v is True for _, v in results):
    for n, v in results:
        if v is not True:
            sys.stderr.write('FAILED: ' + n + '\n')
    sys.exit(1)
for n, _ in results:
    sys.stdout.write(n + '=true\n')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
tarfile_iter_generator_not_self=true
rstream_sequential_consume_ok=true
rstream_getnames_scans_eof_trap=true
rstream_getmember_caches_eof_trap=true
rstream_skip_backtrack_vs_r_colon=true
gettarinfo_default_and_dir_norm=true
gettarinfo_literal_arcname_keeps_dots=true
pax_global_member_merge_and_offset=true
tobuf_checksum_and_numeric_overflow=true
gnu_longlink_physical_layout=true
```

前两组 `tarfile_iter_generator_not_self=true` 与 `rstream_sequential_consume_ok=true` 说明迭代协议：`iter(tf)` 在 r 冒号与 r 管道两种模式下都返回类型名为 `generator` 的对象且 `it is not tf`；直接 `next(tf)` 都抛 `TypeError`，消息为 `"'TarFile' object is not an iterator"`（`TarFile` 有 `__iter__` 生成器却无 `__next__`），请用 `for m in tf:` 或 `it = iter(tf)` 后对 `it` 调 `next`。干净两成员 USTAR 归档（`a.txt` 为 `b'aaaaa'`、`b.txt` 为 `b'bbbb'`）以 r 管道模式顺序读时，`next(it)` 后立即读当前成员分别得 `b'aaaaa'` 与 `b'bbbb'`，第三次 `next(it)` 正常 `StopIteration`——单遍流本身完全好使。对照 `'r:'` 下两成员 `(offset, offset_data)` 精确为 `(0, 512)` 和 `(1024, 1536)`。

第 3、4 组 `rstream_getnames_scans_eof_trap=true` 与 `rstream_getmember_caches_eof_trap=true` 拆开最迷惑人的故障链。全新 r 管道流先调 `getnames()` **不报错**而返回 `['a.txt', 'b.txt']`，`getmembers()` 长度变 2——内部已把流扫到 EOF 并把 `TarInfo` 全缓存进 `self.members`。随后 `next(iter(rs2))` 依次给出缓存的 `'a.txt'`、`'b.txt'`，`rs2.extractfile(mx)` 也**不立即抛错**而返回类型名为 `ExFileObject` 的对象；真正的 `StreamError`（消息 `'seeking backwards is not allowed'`）在 `.read()` 时才抛！脚本断言了 `ef_obj` 类型名为 `ExFileObject`、两次 `.read()` 都抛 `StreamError`。`getmember('b.txt')` 同理返回对象但已令 `len(rs3.members)` 为 2、`.read()` 抛错；在另一全新流上直接 `extractfile('a.txt').read()` 按字符串名读也同样抛 `StreamError`，因为按名查内部走 `getmember` 预扫描。即查询不报错、元数据正常、读字节时才集中报错。

`rstream_skip_backtrack_vs_r_colon=true` 对照跳读与随机访问：r 管道下拿到 `a.txt` 不读数据直接再 `next(it4)` 到 `b.txt`，读 `b.txt` 正常得 `b'bbbb'`，回头 `extractfile(ma4).read()` 仍抛 `StreamError('seeking backwards is not allowed')`——生成器前进时已把未消费的数据块跨过，随后 `next(it4)` 正常 `StopIteration`。而 `'r:'` 模式先 `getnames()` 再先读 `b.txt` 后读 `a.txt` 完全正常（`b'bbbb'`、`b'aaaaa'`），因底层 `BytesIO` 可按 `offset_data` 回 seek。底层在 `.read()` 时才检查数据偏移是否需要倒退。实践结论：要列清单再挑读就先把字节收进可 seek 缓冲区用 `'r:'`；要用单遍流式读就绝不在消费前调全量目录查询，也绝不跳读后补读。

第 6、7 组验证 `gettarinfo` 在 Windows 的 `arcname` 规则。`gettarinfo_default_and_dir_norm=true` 在 `tempfile.TemporaryDirectory()` 内建 5 字节文件 `sub` 下的 `f.txt`，默认 `name` 精确等于 `fp.split(':', 1)[1].replace('\\', '/').lstrip('/')`（Python 源码写法，即冒号后部分去反斜杠转斜杠并去前导斜杠）：去盘符冒号、统一正斜杠，但保留中间目录（以 `/sub/f.txt` 结尾），无 `:` 与反斜杠，`size` 为 5、`type` 为 `REGTYPE`。把目录路径 `td` 传作文件 `fp` 的 `arcname`，`name` 变为对应规范化目录尾缀，但 `size` 仍为 5、`type` 仍是 `REGTYPE`（`arcname` 只改命名不改来源属性）；直接对目录 `sub` 调用 `gettarinfo` 则 `type` 为 `b'5'`、`isdir()` 真、`size` 为 0，且 `name` **不以斜杠结尾**——判断目录用 `isdir()` 而非末尾斜杠。

`gettarinfo_literal_arcname_keeps_dots=true` 验证 6 个字面映射（`size` 全为 5）：`'simple.txt'` 原样；`'a/b/../c.txt'` 原样保留 `..`（不做 `normpath`）；`'./lead.txt'` 保留前导 `./`；`'/unix/abs.txt'` 变为 `'unix/abs.txt'`；`'C:/win/abs.txt'` 变为 `'win/abs.txt'`；`'D:\\win\\back.txt'`（D 盘反斜杠路径字符串）变为 `'win/back.txt'`。可见 `gettarinfo` 只剥盘符与前导斜杠、统一分隔符，**保留 `..` 和 `./`**，写入侧不做路径清洗。

`pax_global_member_merge_and_offset=true` 给出 `offset` 的精确定义。全局 `pax_headers` 传 `'vendor.tag'` 为 `'global-v'`、`'global.only'` 为 `'g1'`，成员 `ov.txt` 带成员级 `'vendor.tag'` 为 `'member-v'`，`plain.txt` 无成员扩展头。块布局：0 处 `g` 块（伪名 `'././@PaxHeader'`），1024 处 `ov.txt` 的 `x` 块，2048 处 `ov.txt` 的 `'0'` 主头，3072 处 `plain.txt` 的 `'0'` 主头，总长 10240。读回时 `ov.offset` 为 **1024**（自己的 `x` 块，不是全局 `g` 的 0，也不是 ustar 主头的 2048）、`offset_data` 为 **2560**；`plain.txt` 无自身 `x` 块，`pl.offset` 为 **3072**、`offset_data` 为 **3584**。即 `offset` 指向成员**非全局**头部链首块，`offset_data` 恒指真实数据起点。同时 `ov.pax_headers` 里 `'vendor.tag'` 为 `'member-v'` 而 `'global.only'` 为 `'g1'`，`pl.pax_headers` 里 `'vendor.tag'` 继承全局 `'global-v'`，`tr.pax_headers` 保持全局原值不被成员覆盖修改，所有 `pax_headers` 值都是 `str`。

末两组深入字段编码。`tobuf_checksum_and_numeric_overflow=true` 验证校验和字段 `blk[148:156]` 共 8 字节且以 `b'\x00 '` 结尾，将该字段视为 8 个空格（`8*32`）代入 `sum(blk[:148]) + 8*32 + sum(blk[156:])` 恰等于按八进制解析的整数，原对象 `chksum` 仍为 0。`uid` 取 `8**8`（16777216）时：USTAR `tobuf` 抛 `ValueError('overflow in number field')`；GNU 读回 `m.uid` 为整数 16777216 且 `pax_headers` 空（base-256 编码）；PAX 读回 `m.uid` 为整数 16777216 而 `m.pax_headers['uid']` 是字符串 `'16777216'`。`gnu_longlink_physical_layout=true` 验证 GNU 长名布局：126 字符的 `unsp_name` 在偏移 0 写类型 `'L'` 头（伪名 `b'././@LongLink'`），size 字段八进制值 **127**（126 字节加 NUL），512 数据块前 127 字节恰为名字编码加 `b'\x00'` 其余补零，1024 主 `'0'` 头的 `name` 字段截存前 **100** 字节且魔数 `b'ustar '`；读回 `m.name` 被恢复为完整原名，`m.offset` 为 0、`m.offset_data` 为 1536。

## 注意事项与适用边界

- `gettarinfo` 只做盘符剥离与斜杠统一，保留 `..` 和 `./` 段；写入方不要用它当路径清洗器，读取解包时的路径安全请配合专门的解包过滤器与校验。
- r 管道流模式（r 后接竖线）只能单遍前进：只要先调了 `getnames`、`getmembers` 或 `getmember`，后续迭代虽能出名字但 `.read()` 会因回退流位置抛 `StreamError`。
- 写流模式（w 后接竖线）即使 `getnames()` 能列出已写名字，也不要调用 `extractfile` 校验内容，它对任何成员都会抛 `OSError` 且消息里模式只写 `w`。
- 显式指定 `USTAR_FORMAT` 时超长名和超大数字段都会直接抛 `ValueError` 而不会自动升级；追求通用性用默认 PAX，并在需要 `offset` 索引时区分全局 `g` 与成员自身扩展头。

