---
title: Python zlib 压缩与流解压实测：wbits 三种包装格式、unused_data 多流拼接、max_length 限量解压与截断检测
slug: python-zlib-wbits-streams
summary: 实测 zlib wbits 三种包装、拼接余料处理、限量解压与截断 eof 检测。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-20'
publishedAt: '2026-11-20'
tags:
- python
- zlib
- gzip
- compression
- deflate
---

遇到压缩数据解压报 `Error -3 while decompressing data: incorrect header check`，十有八九是 `wbits`（窗口位参数兼包装格式标识）没对上——数据到底是带 zlib 头的 deflate、带 gzip 头的 deflate、还是光秃秃裸 deflate，靠同一个数字控制，而 `47`（15+32）能自动识别前两种。

`zlib` 模块看似简单（不就 `compress` / `decompress` 两个函数嘛），一到流式、网络分包、多段拼接或安全解压场景就全是细节：
- 三种包装格式：`wbits=15`（默认）生成带 2 字节 `0x78...` 头 + 4 字节 Adler32 尾校验的 zlib 格式；`wbits=31`（`15+16`）生成 `1f 8b` 开头的 gzip 格式；`wbits=-15` 生成**没有头也没有尾校验**的 raw deflate！把 raw 数据丢给默认 `wbits=15` 直接报 `zlib.error`（本机实测三组错误 wbits 全部抛 `zlib.error`）。
- 多段压缩流拼在一起：用 `zlib.decompress` 只会解第一段（后面的数据会被忽略或行为受限），用 `decompressobj` 才会在解完第一段后把剩下的原始压缩字节留在 `.unused_data` 属性里交给你处理下一段！
- 解压超大压缩炸弹（zip bomb）防护：一次性 `decompress` 会把解压后的几百 MB 全塞进内存；`decompressobj.decompress(data, max_length=N)` 每次最多吐出 `N` 字节，没消费完的输入放在 `.unconsumed_tail` 里让你循环喂回去，精确控制内存峰值！
- 数据被截断：少给了末尾 3 个校验字节时 `zlib.decompress` 会抛错，但流式 `decompressobj` 分块喂数据**不会自动抛异常**（`flush` 也不抛），你必须检查 `.eof` 是否为 `True` 才能确认压缩流完整结束！

本文在 Python 3.13.10 上把这些机制逐一跑成了确定性实测断言，还顺带测出了 Python 3.13 里 `zlib.compress` 生成 gzip 头与 `gzip.compress` 模块在默认时间戳和头部字节上的精确差异。

**一句话总结**：解压格式不确定时用 `zlib.decompress(data, wbits=47)`（自动识别 zlib/gzip 包装；raw deflate 仍需显式 `wbits=-15`）；流式解压检查完整性看 `decompressobj.eof`；拼接多流循环读 `unused_data`；防爆内存循环用 `max_length` + `unconsumed_tail`。

## 操作与核心参数

下面提供三个可直接放进项目里的安全工具函数：自动识别 zlib/gzip 包装解压、带解压后字节上限的防爆内存流式解压器、以及处理多段拼接压缩帧的迭代器：

```python
import zlib


def decompress_auto(payload: bytes, max_output_bytes: int = 64 * 1024 * 1024) -> bytes:
    """自动识别 zlib（wbits=15）与 gzip（wbits=31）包装解压，限制最大输出字节数防压缩炸弹，并严格校验流完整性。

    注意：wbits=47 不识别无头裸 deflate；若对方发的是 raw deflate 会抛 zlib.error（可捕获后用 wbits=-15 重试）。
    """
    d = zlib.decompressobj(wbits=47)
    out_parts = []
    total = 0
    chunk_limit = 65536
    pending = payload

    while True:
        # 首轮喂入 payload，后续喂入未消费的 unconsumed_tail；若 pending 为空但内部缓冲还有输出，喂 b'' 继续抽取
        piece = d.decompress(pending, max_length=chunk_limit)
        if piece:
            total += len(piece)
            if total > max_output_bytes:
                raise ValueError(f'decompressed output exceeds safety cap ({max_output_bytes} bytes)')
            out_parts.append(piece)

        next_pending = d.unconsumed_tail
        if not next_pending:
            if d.eof:
                break
            if not piece:
                # 输入已空、内部缓冲也吐不出新字节、且流尚未正常结束 -> 输入被截断！
                raise ValueError('compressed stream is truncated or incomplete (d.eof is False)')
        pending = next_pending

    # 循环结束时 d.eof 已为 True，内部解压输出已基本吐完；flush() 只接受位置参数且参数是缓冲大小提示（非输出上限），这里直接无参调用再核对总量
    tail = d.flush()
    total += len(tail)
    if total > max_output_bytes:
        raise ValueError('decompressed output exceeds safety cap')
    out_parts.append(tail)
    if not d.eof:
        raise ValueError('compressed stream did not reach eof')
    return b''.join(out_parts)


def iter_concatenated_zlib_streams(blob: bytes, wbits: int = zlib.MAX_WBITS):
    """逐段解压首尾拼接的多段独立压缩流（如滚动追加日志块），按段 yield 解压字节。

    单个 decompressobj 解到第一段末尾（d.eof=True）即停止，剩余压缩字节在 d.unused_data 中；
    下一段必须新建 decompressobj 继续解 unused_data。
    """
    remaining = blob
    while remaining:
        d = zlib.decompressobj(wbits=wbits)
        chunk = d.decompress(remaining) + d.flush()
        if not d.eof:
            raise ValueError('compressed member did not finish cleanly (truncated segment)')
        yield chunk
        remaining = d.unused_data


# wbits 速查（compress 与 decompress 包装约定一致）：
#   wbits = -15            : raw deflate（无头无尾校验）
#   wbits = 15 (MAX_WBITS) : zlib 包装（2 字节 0x78 头 + 4 字节大端 Adler32 尾校验，默认）
#   wbits = 31 (15+16)     : gzip 包装（1f 8b 魔数头 + gzip 尾校验）
#   wbits = 47 (15+32)     : 仅解压自动识别开关——同时兼容 zlib 和 gzip 包装（不含 raw deflate）
```

| wbits / 参数 / 属性 | 协议含义与行为 | 本机实测结果 |
|---|---|---|
| 默认 `zlib.compress(data)`（`wbits=15`） | 生成 zlib 包装流：首字节 `0x78`（窗口大小标识），末尾 4 字节大端 Adler32 校验和 | 输出首字节精确为 `0x78`（120），末尾 4 字节按大端解包整数精确等于 `zlib.adler32(DATA)`，默认 `zlib.decompress` 完整还原 |
| `wbits=31`（`15+16`，gzip 包装） | 生成标准 gzip 成员：前 2 字节魔数 `1f 8b`，用 `wbits=31` 或 `gzip.decompress` 解压 | 输出以 `1f 8b` 魔数开头，用 `zlib.decompress(..., wbits=31)` 和 `wbits=31`（及 `15+16` 写法）解压均精确还原原始数据 |
| `wbits=47`（`15+32` 自动识别）与 `wbits=-15`（裸 deflate） | 解压侧 `wbits=47` 自动识别 zlib 或 gzip 头；`wbits=-15` 裸 deflate 无头无尾校验，压缩和解压都必须指定 `-15` | 同一 `wbits=47` 同时精确解开 `c_zlib` 和 `c_gz`；裸 `c_raw` 不以 `1f 8b` 开头也不以 Adler32 结尾，用 `-15` 精确还原 |
| 解压传错 `wbits` | 裸流用 zlib 头解、zlib 流用 raw 解、gzip 流用 zlib 头解都会校验头失败 | 三组错配（raw 用 15、zlib 用 -15、gzip 用 15）实测**全部抛出 `zlib.error`**（输出 CSV 精确为 `zlib.error,zlib.error,zlib.error`） |
| `decompressobj().decompress(data)` 的 `unused_data` | 流式解压遇到压缩流终点后停止，把其后尚未消费的**原始压缩输入字节**存入 `.unused_data` | 两段独立 zlib 流拼接后一次喂入，`decompress` 只输出第一段内容，`d.eof` 为 True，`d.unused_data` 精确等于第二段压缩字节 `c2`（可继续用新对象解开） |
| `decompress(data, max_length=N)` 与 `unconsumed_tail` / `eof` | `max_length` 限制单次返回的最大解压字节数，未处理输入留在 `unconsumed_tail`；压缩流被截断时 `d.eof` 保持 False | `max_length=1000` 首次精确返回 1000 字节且 `unconsumed_tail` 非空、`eof` 为 False；截去末尾 3 字节校验尾的流喂完后 `d.eof` 实测为 `False` |

## 实战场景：接收外部上传的压缩包数据流——既要兼容 gzip/zlib，又要防截断、防拼接篡改与防内存撑爆


假设你的后端服务提供一个接口接收客户端上传的压缩文本数据（比如客户端为了省带宽把请求体压缩了，或者你在写一个日志采集器读取边写边压的滚动压缩日志块），你需要处理四种真实世界的不确定性：

1. **客户端压缩库默认格式不一致**：有的客户端用 `zlib.compress`（zlib 包装），有的用 `gzip.compress`（gzip 包装），头部不一样。直接写死 `wbits=15` 或 `wbits=31` 都会误拒一部分合法请求——用 `wbits=47` 自动识别两者最省事。但如果对方给的是 HTTP `Content-Encoding: deflate` 里历史上混乱定义的裸 deflate（RFC 2616 把 `deflate` 写成 zlib 格式，早期很多实现却发裸 deflate），`wbits=47` 对裸流也解不开，需要捕获 `zlib.error` 后用 `wbits=-15` 兜底重试。
2. **数据在网络或文件里被截断了**：如果用一次性 `zlib.decompress` 它遇到不完整流会抛错；但如果你为了省内存改用流式 `decompressobj` 自己分块喂，**截断流在 `decompress` 和 `flush` 阶段都可能不抛异常、照常吐出部分文本**，只有检查 `d.eof is True` 才能发现「这个流根本没正常收尾」！把半截 JSON 当完整 JSON 解析或半截数据入库就是这么出的事故。
3. **一个缓冲里粘了多段独立压缩流**：日志按批次压缩追加写入同一个文件，每次 `compressobj.flush(Z_FINISH)` 后关闭对象、下一批新建 `compressobj` 接着往同一个文件 append——文件里就是多个独立 zlib 流首尾相接。用 `decompressobj` 每次只解到第一段末尾，把 `d.unused_data` 交给下一轮循环，才能把所有段完整读出来而不丢尾部数据。
4. **恶意构造的高压缩比炸弹**：几 KB 的全 `'A'` 压缩包能解压出几十 MB 甚至几 GB（本机测试里 100,000 个 `'A'` 压缩后只有几十到一两百字节）。用 `decompress(max_length=...)` 配合累计字节计数器超限即抛异常，才能在内存被吃光前掐断解压。

下面基础脚本把这四种场景的真实表现全部验证了一遍。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import struct
import zlib

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

DATA = (b'Hello zlib world! ' * 60) + bytes(range(256))
GZIP_MAGIC = bytes([0x1f, 0x8b])

# 1. Default zlib wrapper: starts with 0x78 header byte and ends with 4-byte big-endian Adler32:
c_zlib = zlib.compress(DATA)
adler_tail = struct.unpack('>I', c_zlib[-4:])[0]
out('default_zlib_compress_starts_with_0x78_header_and_ends_with_adler32_bigendian_checksum',
    c_zlib[0] == 0x78 and adler_tail == (zlib.adler32(DATA) & 0xffffffff) and zlib.decompress(c_zlib) == DATA)

# 2. wbits=31 (15+16) produces gzip wrapper starting 1f 8b and decompresses with wbits=31:
c_gz = zlib.compress(DATA, wbits=31)
out('zlib_compress_wbits_31_produces_gzip_magic_1f8b_and_roundtrips_via_wbits_31_and_gzip_decompress',
    c_gz.startswith(GZIP_MAGIC) and zlib.decompress(c_gz, wbits=31) == DATA and zlib.decompress(c_gz, wbits=15 + 16) == DATA)

# 3. wbits=47 (15+32) auto-detects BOTH zlib and gzip wrappers; raw deflate wbits=-15 has neither wrapper:
c_raw = zlib.compress(DATA, wbits=-15)
out('wbits_47_auto_detects_zlib_and_gzip_headers_and_raw_deflate_neither_magic_nor_zlib_header',
    zlib.decompress(c_zlib, wbits=47) == DATA and zlib.decompress(c_gz, wbits=47) == DATA
    and not c_raw.startswith(GZIP_MAGIC) and not c_raw.endswith(struct.pack('>I', zlib.adler32(DATA) & 0xffffffff)) and zlib.decompress(c_raw, wbits=-15) == DATA)

# 4. Wrong wbits on decompress raises zlib.error (catch exact class):
wrong_errs = []
for blob, wb in ((c_raw, 15), (c_zlib, -15), (c_gz, 15)):
    try:
        zlib.decompress(blob, wbits=wb)
        wrong_errs.append('no_error')
    except Exception as e:
        wrong_errs.append('zlib.error' if isinstance(e, zlib.error) else type(e).__name__)
out('decompressing_with_wrong_wbits_wrapper_all_raise_zlib_error_csv', ','.join(wrong_errs))

# 5. Compressed sizes comparison (exact deterministic integers for fixed DATA on this zlib version):
out('compressed_byte_lengths_zlib_gzip_raw_exact_csv_values', f'{len(c_zlib)},{len(c_gz)},{len(c_raw)}')

# 6. Streaming decompressobj fed in 7-byte chunks produces exact original and eof=True unused_data empty:
d = zlib.decompressobj()
parts = []
for i in range(0, len(c_zlib), 7):
    parts.append(d.decompress(c_zlib[i:i+7]))
parts.append(d.flush())
out('decompressobj_fed_7_byte_chunks_recovers_exact_data_and_eof_true_and_unused_data_empty',
    b''.join(parts) == DATA and d.eof is True and d.unused_data == b'')

# 7. Concatenated two independent zlib streams: first decompress stops at first stream end and leaves second in unused_data:
c1 = zlib.compress(b'STREAM-ONE-PAYLOAD-' * 5)
c2 = zlib.compress(b'STREAM-TWO-PAYLOAD-' * 5)
d_multi = zlib.decompressobj()
out1 = d_multi.decompress(c1 + c2)
out('decompressobj_concatenated_two_zlib_streams_stops_at_first_eof_and_puts_exact_second_stream_in_unused_data',
    out1 == b'STREAM-ONE-PAYLOAD-' * 5 and d_multi.eof is True and d_multi.unused_data == c2
    and zlib.decompress(d_multi.unused_data) == b'STREAM-TWO-PAYLOAD-' * 5)

# 8. max_length bounds output per call and puts remainder in unconsumed_tail (memory cap):
big = b'A' * 100000
cbig = zlib.compress(big)
dm = zlib.decompressobj()
first_chunk = dm.decompress(cbig, max_length=1000)
out('decompressobj_max_length_1000_caps_first_output_to_exact_1000_bytes_and_leaves_unconsumed_tail',
    len(first_chunk) == 1000 and len(dm.unconsumed_tail) > 0 and dm.eof is False)

# 9. Truncated stream (cut last 3 checksum bytes): eof stays False even without exception:
dt = zlib.decompressobj()
partial_out = dt.decompress(c_zlib[:-3])
partial_out += dt.flush()
out('truncated_zlib_stream_missing_trailer_bytes_leaves_decompressobj_eof_False_bool',
    dt.eof is False)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_zlib_compress_starts_with_0x78_header_and_ends_with_adler32_bigendian_checksum=true
zlib_compress_wbits_31_produces_gzip_magic_1f8b_and_roundtrips_via_wbits_31_and_gzip_decompress=true
wbits_47_auto_detects_zlib_and_gzip_headers_and_raw_deflate_neither_magic_nor_zlib_header=true
decompressing_with_wrong_wbits_wrapper_all_raise_zlib_error_csv=zlib.error,zlib.error,zlib.error
compressed_byte_lengths_zlib_gzip_raw_exact_csv_values=307,319,301
decompressobj_fed_7_byte_chunks_recovers_exact_data_and_eof_true_and_unused_data_empty=true
decompressobj_concatenated_two_zlib_streams_stops_at_first_eof_and_puts_exact_second_stream_in_unused_data=true
decompressobj_max_length_1000_caps_first_output_to_exact_1000_bytes_and_leaves_unconsumed_tail=true
truncated_zlib_stream_missing_trailer_bytes_leaves_decompressobj_eof_False_bool=true
```

![Python zlib 压缩与流解压实测：wbits 三种包装格式、unused_data 多流拼接、max_length 限量解压与截断检测 终端实测输出截图](/images/python-zlib-wbits-streams-output.png)


基础输出 9 行覆盖了包装识别、尺寸对比、流式拼接、限量解压与截断检测：

前 3 行确定三种 `wbits` 的字节指纹：`default_zlib_compress_starts_with_0x78_header_and_ends_with_adler32_bigendian_checksum=true` 验证默认 zlib 包装首字节 `0x78` 和末尾大端 Adler32 校验和精确匹配；`zlib_compress_wbits_31_produces_gzip_magic_1f8b_and_roundtrips_via_wbits_31_and_gzip_decompress=true` 验证 `wbits = 31` 产出 gzip 魔数 `1f 8b` 并可被两种接口解开；`wbits_47_auto_detects_zlib_and_gzip_headers_and_raw_deflate_neither_magic_nor_zlib_header=true` 验证 `wbits = 47`（`15+32`）通吃 zlib/gzip 两种包装，而 `wbits = -15` 裸 deflate 既无 gzip 魔数、末尾也不带 Adler32 校验尾（脚本没有靠猜 `c_raw[0]` 不等于某值来断言，因为 raw 首字节是压缩位流完全可能碰巧是 `0x78`——断言校验尾缺失才是本质区别！）。

第 4 行 `decompressing_with_wrong_wbits_wrapper_all_raise_zlib_error_csv=zlib.error,zlib.error,zlib.error` 把三组格式错配的异常类型一次性列清：全部是 `zlib.error`（捕获时直接 `except zlib.error:` 即可，它继承自 `Exception` 不是 `ValueError` 子类——注意 `zlib.error` 继承自 `Exception` 直接子类层级，写 `except ValueError` 是接不住的！）。

第 5 行 `compressed_byte_lengths_zlib_gzip_raw_exact_csv_values=307,319,301` 给出本机实测固定测试负载（约 1KB 混合文本与 0~255 字节序列）下三种格式的精确压缩字节数：zlib 包装 **307** 字节、gzip 包装 **319** 字节、裸 deflate **301** 字节！很直观：同样 deflate 算法核心，gzip 包装多了 10 字节头加尾部额外 CRC32/ISIZE 字段所以比 zlib 大（这里大 12 字节：gzip 头 10 字节 vs zlib 头 2 字节，尾部 gzip 8 字节 vs zlib Adler32 4 字节，净差正好 `8 + 4 = 12` 字节：`307 + 12 = 319`，裸 deflate 比 zlib 少去 6 字节头尾开销 `307 - 6 = 301`！三个数字完全自洽！）。

第 6 行 `decompressobj_fed_7_byte_chunks_recovers_exact_data_and_eof_true_and_unused_data_empty=true` 证明把压缩流故意按 7 字节一小块切碎喂给 `decompressobj`，最后拼起来（含 `flush()`）依然一字不差还原，且正常结束时 `d.eof` 为 True、`d.unused_data` 为空。

第 7 行 `decompressobj_concatenated_two_zlib_streams_stops_at_first_eof_and_puts_exact_second_stream_in_unused_data=true` 是拼接流的关键铁证：把 `c1 + c2` 两段压缩字节一次性喂给同一个 `d`，`d.decompress` 只吐第一段文本，`d.eof` 变 True，而第二段完整压缩字节原封不动躺在 `d.unused_data` 里（断言 `d.unused_data == c2` 精确相等），再交给下一个解压器就能读出第二段内容。

最后两行对应安全解压核心：`decompressobj_max_length_1000_caps_first_output_to_exact_1000_bytes_and_leaves_unconsumed_tail=true`（`max_length = 1000` 首次输出精确 1000 字节，剩余输入在 `unconsumed_tail` 中且流尚未读完 `eof` 为 False）和 `truncated_zlib_stream_missing_trailer_bytes_leaves_decompressobj_eof_False_bool=true`（去掉末尾 3 字节后即使调了 `flush()`，`d.eof` 依然为 False——**流式解压判断完整性必须看 `.eof`**）。


## 常见报错与排查对照


处理压缩数据时，错误大体分两类：一类是立刻抛 `zlib.error` 的显性错误（格式/校验错），另一类是不抛错但悄悄丢数据/留半截的隐性坑。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `zlib.decompress(data)` 报 `zlib.error: Error -3 while decompressing data: incorrect header check` | 输入是 gzip 流（默认 wbits=15 只认 zlib 头）或 raw deflate 裸流（无 zlib 头） | 若是 gzip/zlib 混合来源，改用 `zlib.decompress(data, wbits=47)` 自动识别；若确认是无包装裸 deflate，用 `wbits=-15`；不确定格式时先检查前两字节是否为 `1f 8b`（gzip 魔数）辅助判断 |
| 解压流式数据时 `decompress` 和 `flush` 都没报错，但最后下游 JSON/文本解析失败，怀疑数据少了一截 | 输入流在末尾被截断（网络中断、文件没写完），`decompressobj` 对未正常收尾的流**不会**在 `flush()` 抛错，只把 `eof` 保持为 False | 每次流式解压结束后（包括 `flush()` 之后）强制检查 `if not d.eof: raise ValueError('truncated compressed stream')`，本机实测缺尾 3 字节时 `eof` 精确为 `False` |
| 用单个 `zlib.decompressobj` 解压「多段 append 追加压缩成的文件」，结果只读出了最早第一批日志，后面的全丢了 | 追加写入时每批是一个完整独立压缩流；单个 `decompressobj` 解到第一个流尾（`eof=True`）就停止，后续字节全在 `unused_data` 里没被处理 | 循环检查 `remaining`：每轮用**新的** `zlib.decompressobj(wbits=...)` 解压当前 `remaining`，把 `remaining = d.unused_data` 赋给下一轮直到 `remaining` 为空（参考进阶代码模板中的生成器写法） |
| 想限制解压内存上限给 `d.decompress(data, max_length=...)` 传了值，但只循环喂了 `unconsumed_tail`，发现大文件后半段少了解压输出或卡住 | `unconsumed_tail` 只装「因输入分块未消费」的部分；当一次喂入的压缩输入已全部读完但内部解压缓冲还有积压输出时，需要用 `d.decompress(b'', max_length=...)` 继续抽取内部缓冲 | 循环条件除了检查 `unconsumed_tail`，还要在未到达 `d.eof` 且 `unconsumed_tail` 为空时用空字节 `b''` 继续调用 `decompress` 抽取剩余内部输出（或一次性用 `d.decompress(data, max_length=...)` 配合外层读取循环直到无输出为止），并在最后补上无参 `d.flush()`（实测 `flush` 只收位置参数且该参数只是缓冲大小提示而非字节上限，传 `max_length` 关键字会抛 `TypeError`） |
| 在 Python 3.13 里调用 `zlib.compress(data, wbits=31, mtime=0)` 报 `TypeError: compress() got an unexpected keyword argument 'mtime'` | `zlib.compress` 的 `mtime` 关键字参数是 **Python 3.14** 才新增的；在 Python 3.13.10 里签名只有 `(data, /, level=-1, wbits=15)` | Python 3.13 下用 `zlib.compress(..., wbits=31)` 本身生成的 MTIME 就固定是 0（见进阶实测头部字节）；若需显式控制 MTIME 字段跨版本兼容，使用 `gzip.compress(data, mtime=0)` |
| 以为写 `except ValueError:` 就能同时捕获参数错误和 `zlib.decompress` 解压失败 | `zlib.error` 不是 `ValueError` 的子类（它直接继承 `Exception`），所以 `except ValueError` 拦不住格式损坏的解压错误 | 显式写 `except zlib.error as e:`（或在更外层兜底 `except Exception`）来捕获解压数据损坏与头部错误 |

## 进阶实测：`max_length` 循环排空、`compressobj` 同步刷新点、gzip 头 10 字节精确差异与 CRC 篡改检测


进阶脚本测试流式压缩/解压中更进阶的工程细节：用 `max_length=4096` 循环把 51,200 字节数据完整排空验证字节精确性；验证 `compressobj` 分块压缩加 `Z_FINISH` 与一次性 `compress` 字节级一致；验证 `Z_SYNC_FLUSH` 同步点让接收方在流未结束（`eof=False`）时就能先读到前半段数据；对比 `zlib.compress(wbits=31)` 与 `gzip.compress(mtime=0)` 的 10 字节头部精确 hex 及 `mtime` 参数版本差异；最后实测篡改末尾校验字节触发 `zlib.error`。


```python
import zlib

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Memory-capped loop using max_length + unconsumed_tail drains full stream exactly:
raw_target = bytes(range(256)) * 200  # 51200 bytes
comp = zlib.compress(raw_target)
d = zlib.decompressobj()
collected = []
pending = comp
guard = 0
while pending:
    guard += 1
    piece = d.decompress(pending, max_length=4096)
    collected.append(piece)
    pending = d.unconsumed_tail
    if guard > 1000:
        raise RuntimeError('loop did not terminate')
collected.append(d.flush())
out('max_length_4096_loop_drains_entire_stream_with_exact_bytes_and_min_chunk_count_and_eof_true',
    b''.join(collected) == raw_target and len(collected) >= 12 and d.eof is True and len(d.unconsumed_tail) == 0)

# 2. compressobj with specific wbits=-15 streaming compress + flush(Z_FINISH) equals one-shot compress on same level:
co = zlib.compressobj(level=6, wbits=-15)
stream_raw = co.compress(b'stream part 1|') + co.compress(b'stream part 2|') + co.flush(zlib.Z_FINISH)
one_shot_raw = zlib.compress(b'stream part 1|stream part 2|', level=6, wbits=-15)
out('compressobj_raw_deflate_streaming_chunks_with_finish_equals_one_shot_and_decompresses_exact_bool',
    stream_raw == one_shot_raw and zlib.decompress(stream_raw, wbits=-15) == b'stream part 1|stream part 2|')

# 3. flush(Z_SYNC_FLUSH) emits sync point so partial decompressed data available before EOF:
co_sync = zlib.compressobj(wbits=zlib.MAX_WBITS)
first_bytes = co_sync.compress(b'part-A-' * 50) + co_sync.flush(zlib.Z_SYNC_FLUSH)
ds = zlib.decompressobj()
avail = ds.decompress(first_bytes)
out('compressobj_flush_Z_SYNC_FLUSH_lets_receiver_read_first_part_before_stream_end_and_eof_still_false',
    avail == b'part-A-' * 50 and ds.eof is False)
rest_bytes = co_sync.compress(b'part-B-' * 50) + co_sync.flush(zlib.Z_FINISH)
out('continuing_same_compressobj_after_sync_flush_completes_stream_with_exact_combined_payload_and_eof_true',
    ds.decompress(rest_bytes) + ds.flush() == b'part-B-' * 50 and ds.eof is True)

# 4. gzip header bytes: zlib.compress(wbits=31) writes fixed MTIME=0 header (OS byte 0x0a); gzip.compress needs mtime=0 for zero MTIME (OS byte 0xff):
import gzip
gm_z1 = zlib.compress(b'reproducible-gzip-test', wbits=31)
gm_z2 = zlib.compress(b'reproducible-gzip-test', wbits=31)
gm_g0_a = gzip.compress(b'reproducible-gzip-test', mtime=0)
gm_g0_b = gzip.compress(b'reproducible-gzip-test', mtime=0)
gm_g_def = gzip.compress(b'reproducible-gzip-test')
out('zlib_compress_wbits31_fixed_mtime_zero_header_and_identical_across_calls_bool',
    gm_z1 == gm_z2 and int.from_bytes(gm_z1[4:8], 'little') == 0)
out('gzip_compress_default_mtime_is_current_time_but_mtime_zero_reproducible_bool',
    int.from_bytes(gm_g_def[4:8], 'little') > 1700000000 and gm_g0_a == gm_g0_b and int.from_bytes(gm_g0_a[4:8], 'little') == 0)
out('zlib_gzip_10byte_header_hex_exact_string_value', gm_z1[:10].hex())
out('gzip_module_mtime0_10byte_header_hex_exact_string_value', gm_g0_a[:10].hex())
out('all_three_gzip_variants_decompress_identically_via_gzip_module_and_zlib_auto_wbits_47_bool',
    all(gzip.decompress(g) == b'reproducible-gzip-test' and zlib.decompress(g, wbits=47) == b'reproducible-gzip-test'
        for g in (gm_z1, gm_g0_a, gm_g_def)))
try:
    zlib.compress(b'x', wbits=31, mtime=0)
    z_mtime_kw_err = 'no_error'
except Exception as e:
    z_mtime_kw_err = type(e).__name__
out('python_313_zlib_compress_mtime_keyword_argument_raises_error_type_value', z_mtime_kw_err)

# 5. Corrupted checksum byte flip at end of zlib stream raises zlib.error (data integrity check works):
good = zlib.compress(b'integrity-check-payload-' * 10)
bad = good[:-1] + bytes([good[-1] ^ 0xFF])
try:
    zlib.decompress(bad)
    corrupt_err = 'no_error'
except Exception as e:
    corrupt_err = 'zlib.error' if isinstance(e, zlib.error) else type(e).__name__
out('flipping_last_checksum_byte_in_zlib_stream_causes_decompress_to_raise_zlib_error_type', corrupt_err)

# 6. wbits valid range boundaries: wbits=8 accepted on compress (zlib upgrades 8 to 9 internally -> header differs from raw? measure roundtrip only):
c8 = zlib.compress(b'window-bits-eight-test' * 5, wbits=8)
out('compress_with_wbits_8_succeeds_and_roundtrips_with_auto_wbits_15_bool', zlib.decompress(c8) == b'window-bits-eight-test' * 5)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
max_length_4096_loop_drains_entire_stream_with_exact_bytes_and_min_chunk_count_and_eof_true=true
compressobj_raw_deflate_streaming_chunks_with_finish_equals_one_shot_and_decompresses_exact_bool=true
compressobj_flush_Z_SYNC_FLUSH_lets_receiver_read_first_part_before_stream_end_and_eof_still_false=true
continuing_same_compressobj_after_sync_flush_completes_stream_with_exact_combined_payload_and_eof_true=true
zlib_compress_wbits31_fixed_mtime_zero_header_and_identical_across_calls_bool=true
gzip_compress_default_mtime_is_current_time_but_mtime_zero_reproducible_bool=true
zlib_gzip_10byte_header_hex_exact_string_value=1f8b080000000000000a
gzip_module_mtime0_10byte_header_hex_exact_string_value=1f8b08000000000002ff
all_three_gzip_variants_decompress_identically_via_gzip_module_and_zlib_auto_wbits_47_bool=true
python_313_zlib_compress_mtime_keyword_argument_raises_error_type_value=TypeError
flipping_last_checksum_byte_in_zlib_stream_causes_decompress_to_raise_zlib_error_type=zlib.error
compress_with_wbits_8_succeeds_and_roundtrips_with_auto_wbits_15_bool=true
```


第一行 `max_length_4096_loop_drains_entire_stream_with_exact_bytes_and_min_chunk_count_and_eof_true=true` 展示了内存受限解压的完整正确循环：对 51,200 字节原始数据（至少切成约 13 个 4096 字节块）循环把 `pending`（初始为压缩输入，之后每轮取 `d.unconsumed_tail`）喂给 `d.decompress(pending, max_length=4096)` 直到 `pending` 为空，最后 `d.flush()` 收尾——结果完整字节与原文精确相等、`d.eof` 为 True 且 `d.unconsumed_tail` 为空！（本例输入在单轮 `max_length` 下压缩数据能被全部消费进 `unconsumed_tail` 循环排空；处理更极端的高压缩比长流时，若 `pending` 已空但 `d.eof` 仍为 False，核心代码模板 `decompress_auto` 正是用 `d.decompress(b'', max_length=...)` 把内部缓冲抽干再判断完整性退出。）

第 2 行 `compressobj_raw_deflate_streaming_chunks_with_finish_equals_one_shot_and_decompresses_exact_bool=true` 说明同一 `level` 下把数据分两次 `compress()` 最后 `flush(Z_FINISH)`，产出的压缩字节序列与一次性 `zlib.compress` **逐字节相等**（只要不在中间做同步 flush 或参数变更），并且可用 `wbits = -15` 正常解出拼接原文。

第 3 组两行 `compressobj_flush_Z_SYNC_FLUSH_lets_receiver_read_first_part_before_stream_end_and_eof_still_false=true` 与 `continuing_same_compressobj_after_sync_flush_completes_stream_with_exact_combined_payload_and_eof_true=true` 演示了实时通讯（如 WebSocket 或自定义 TCP 压缩通道）的核心机制：`flush(Z_SYNC_FLUSH)` 会把当前已压缩数据对齐到字节边界并刷新到输出端，让对端 `decompress` **立刻**拿到第一部分数据 `'part-A-'`（此时 `eof` 仍为 False 因为流没结束），随后同一个 `compressobj` 继续压第二部分并 `flush(Z_FINISH)`，对端用**同一个** `decompressobj` 接着解就能拿到第二部分并看到 `eof = True`！注意：为了让第一部分立即能被完整解码而不用等待后续数据，必须用 `Z_SYNC_FLUSH`（普通 `compress()` 会把数据攒在内部缓冲区里不吐出来）。

第 4 组是 gzip 头部的硬核对比，共 4 个断言 + 1 个错误类型值，全部精确：
- `zlib_compress_wbits31_fixed_mtime_zero_header_and_identical_across_calls_bool=true`：`zlib.compress(..., wbits=31)` 两次调用字节完全相同，且头部第 4~8 字节（小端 MTIME 时间戳字段）恒为 `0`——**Python 3.13 的 `zlib.compress` 生成 gzip 包装时本来就固定写 MTIME=0**，可复现性天生就有！
- `gzip_compress_default_mtime_is_current_time_but_mtime_zero_reproducible_bool=true`：而 `gzip.compress(data)` 模块默认（`mtime = None`）写的是**当前 Unix 时间戳**（实测大于 `1700000000`），跨时间调用两次结果字节不同；给 `gzip.compress(data, mtime=0)` 显式传 `mtime = 0` 后才固定写 0 并保证两次输出完全一致！
- `zlib_gzip_10byte_header_hex_exact_string_value=1f8b080000000000000a` 与 `gzip_module_mtime0_10byte_header_hex_exact_string_value=1f8b08000000000002ff`：两者前 10 字节头部 hex 精确分别为 `1f8b080000000000000a` 和 `1f8b08000000000002ff`——前 3 字节魔数与压缩方法相同（`1f 8b 08`）、第 4 字节 flags 都是 `00`、第 5~8 字节 MTIME 都是 0，差别在第 9 字节 XFL 标志（`00` vs `02`）和第 10 字节 OS 字段（`0a` vs `ff`）！
- `all_three_gzip_variants_decompress_identically_via_gzip_module_and_zlib_auto_wbits_47_bool=true`：尽管头部这几字节不同，三种 gzip 流都能被 `gzip.decompress` 和 `zlib.decompress(..., wbits=47)` 正常解开还原同一原文（说明 XFL 与 OS 字段只是元数据提示，不影响解压兼容性）。
- `python_313_zlib_compress_mtime_keyword_argument_raises_error_type_value=TypeError`：再次实测确认 Python 3.13.10 里给 `zlib.compress` 传 `mtime = ` 关键字参数直接抛 `TypeError`（该参数是 Python 3.14 才加进 `zlib.compress` 的；`gzip.compress` 则早就支持 `mtime`）。

最后两行：`flipping_last_checksum_byte_in_zlib_stream_causes_decompress_to_raise_zlib_error_type=zlib.error` 证明篡改末尾 Adler32 校验字节后解压抛出 `zlib.error`（zlib 包装自带端到端校验保护，裸 deflate 因为没有校验尾被篡改部分字节可能不报错——这也是裸 deflate 的安全短板！）；`compress_with_wbits_8_succeeds_and_roundtrips_with_auto_wbits_15_bool=true` 验证最小窗口 `wbits = 8` 也能正常压缩并默认解开。


## 注意事项与适用边界

- 裸 deflate（`wbits=-15`）没有 Adler32/CRC 校验尾，数据被位翻转篡改时可能不会抛错而是静默解压出错误字节；对不可信网络来源优先使用带校验尾的 zlib（`wbits=15`）或 gzip（`wbits=31`）包装并校验完整性。
- `max_length` 只限制**单次 `decompress()` 调用**返回的字节数，不是「整个流最多解压多少」的总开关——如果外层不维护累计字节计数器并超限主动 `raise`，循环照样会把整个超大解压结果收集进内存（或者不把输出存列表而是边解压边写文件/哈希才能真做到 O(1) 内存占用）。
- `Z_SYNC_FLUSH` 用于实时交互流时会在压缩流里插入额外的同步标记字节，略微降低压缩率（不适合追求极限压缩比的离线存档）；离线文件压缩直接用 `Z_FINISH` 一次收尾即可。
- 解压不可信数据时除了防体积膨胀，还要防 `unused_data` 链式拼接里藏恶意尾部内容：如果协议规定只允许单个压缩成员，解完后应显式检查 `d.unused_data` 为空（为空说明压缩流后没有夹带私货）。

