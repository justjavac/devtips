---
title: wave 模块读写 WAV 实测：44 字节头字段、帧与字节计数区别、readframes 短读与 PEP 594 移除清单
slug: python-wave-wav-pcm-header-pcm-encoding
summary: 实测 wave 的 44 字节头、帧与字节单位、短读行为与 PEP 594 现状。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-11'
publishedAt: '2026-10-11'
tags:
- python
- wave
- wav
- pcm音频
- 标准库
---

Python 标准库 `wave` 模块用于读写未压缩 PCM 编码的 WAV 音频文件（RIFF/WAVE 容器）：它把音频按「帧（frame）」作为读写单位（一帧包含所有声道的一次采样），自动处理文件头的 `nchannels`、`sampwidth`、`framerate` 等参数与 RIFF/data 尺寸字段的回写，在 Python 3.13 中依然完整内置可用。

我们在 Python 3.13.10（Windows）上用 `io.BytesIO` 内存缓冲和临时磁盘文件对 `wave` 做了全边界实测——既验证了标准 44 字节 WAV 头的精确字节偏移与数值，也验证了多字节PCM 小端布局、越界短读、非法参数报错消息、外部流关闭归属，以及 Python 3.13 移除「死电池」模块（PEP 594）对音频生态的影响：

1. **PEP 594 移除现状：音频/图像相关的 `aifc`、`chunk`、`audioop`、`sunau`、`imghdr` 在 Python 3.13 中全部抛 `ModuleNotFoundError`，而 `wave` 保留完好**：我们逐一执行真实 `import` 实测，`aifc`（AIFF 音频）、`chunk`（IFF chunk 读取）、`audioop`（音频样本运算）、`sunau`（Sun AU 格式）、`imghdr`（图片格式嗅探）这 5 个相邻老模块全部抛出 `ModuleNotFoundError`，只有处理 WAV 的 `wave` 模块保留在标准库中正常导入工作！如果你手里有 Python 3.12 之前的老音频处理脚本同时 `import wave` 和 `import audioop`（或用 `audioop` 做重采样/音量缩放/混音、`aifc` 读苹果 AIFF 格式），升级到 Python 3.13 后即使 `wave` 部分没动也会卡在导入阶段直接 `ModuleNotFoundError`——需要把 `audioop` 的运算替换为 `numpy` 等第三方数组运算，把 AIFF 读写迁移到 `soundfile` 等第三方库（或者固定使用仍带这些模块的旧版本 Python 过渡），这一点务必在升级依赖审计时单独检查。
2. **标准无附加块 PCM WAV 的字节布局：44 字节固定头，字段偏移精确可测**：用单声道、`sampwidth=2`（16 位采样）、`framerate=8000` 写入 4 帧共 `8` 字节采样数据（`b'\x01\x00\x02\x00\x03\x00\x04\x00'`）后，实测文件总长度精确为 **`52`** 字节（44 字节头 + 8 字节数据），逐段解包结果完全吻合标准 RIFF/WAV 布局：
   - 字节 `0:4` 为 ASCII `'RIFF'`；
   - 字节 `4:8` 小端 uint32（`struct.unpack('<I', data[4:8])[0]`）等于 **`44`**——正好是「整个文件长度 `52` 减去 RIFF 头标识的 8 字节」（对带数据块的标准 PCM 文件，公式为 `36 + data字节数`；多组配置实测都满足 `riff_size == 36 + data_bytes`）；
   - 字节 `8:12` 为 `'WAVE'`；
   - 字节 `12:16` 为 `'fmt '`（注意 `'fmt'` 后面有一个空格字符 `0x20`，凑足 4 字节块 ID）；
   - 字节 `40:44`（紧接在 `data` 块 ID 之后的 4 字节小端 uint32）存的是 **data 块的纯字节数**（不是帧数！这里 4 帧每帧 2 字节所以该字段值精确是 **`8`**）；
   - 字节 `44` 开始就是纯 PCM 采样字节。
   位深（`sampwidth`）支持 `1`、`2`、`3`、`4` 字节宽度：实测 `sampwidth=3`（24 位音频）配合双声道 `nchannels=2` 写入 1 帧（`3 * 2 = 6` 字节）后，`getsampwidth()` 精确为 `3`、文件 nframes 为 `1`、`readframes(1)` 读出字节数精确为 `6`——24 位 PCM 是支持的！
3. **`getparams()` 六元组与 `comptype`/`compname` 固定值、采样数据字节原样透传**：读取上面生成的文件时，`rf.getparams()` 返回的 6 字段元组精确为 `(1, 2, 8000, 4, 'NONE', 'not compressed')`（顺序依次是 `nchannels`、`sampwidth`、`framerate`、`nframes`、`comptype`、`compname`），与逐个调用 `getnchannels()`、`getsampwidth()`、`getframerate()`、`getnframes()`、`getcomptype()`、`getcompname()` 的结果完全一致。其中 Python 标准 `wave` **只支持无压缩 PCM**，`comptype` 固定为 `'NONE'`、`compname` 默认就是字符串 `'not compressed'`；如果你尝试调用 `w.setcomptype('ULAW', 'u-law')` 设置 μ-law 压缩，会抛 `wave.Error: unsupported compression type`。另外 `wave` 对采样字节本身**不做任何数值转换或缩放**——它只是按帧大小切片搬运原始字节：8 位 PCM 写入 `bytes([0, 64, 128, 255])` 读回来一字不差是同一组字节；16 位写入小端字节 `b'\x01\x00\x34\x12'` 用 `struct.unpack('<hh', raw)` 解出的小端有符号短整数值精确为 `(1, 4660)`（`0x1234`），说明多字节 PCM 样本在 WAV 里按小端（little-endian）排列，解释正负幅度交给你的应用层用 `struct` 或 `numpy` 处理即可（`wave` 只给原始 bytes）。
4. **「帧数」与「字节数」是两回事，`tell()`/`setpos()`/`rewind()` 都以帧为单位计数**：这是读音频文件时最容易弄错的单位换算——一帧的字节数（frame size）等于 **`nchannels * sampwidth`**（如单声道 16 位 1 帧 = `1 * 2 = 2` 字节；立体声 16 位 1 帧 = `2 * 2 = 4` 字节，含左右声道各一个采样共 2 个 sample 但只是 **1 帧**）。实测立体声 16 位写入 `bytes(range(16))` 共 16 字节时，`getnframes()` 是 **`4`**（4 帧而不是 8 个样本或 16 个字节）；调用 `readframes(2)` 返回 **8** 字节，随后 `rf.tell()` 返回 **`2`**（当前帧位置在第 2 帧索引处，不是字节偏移 8！），继续 `readframes(2)` 读出剩下 8 字节、前后拼接恰好还原完整 16 字节。定位接口同样以帧为单位：
   - `rf.setpos(1)` 把读指针定位到第 1 帧（0 起始的第二帧）后，`readframes(1)` 读出精确的第二帧字节（hex `'0200'`）；
   - `rf.rewind()` 把读位置重置回文件开头，`rf.tell()` 变回 `0`，再 `readframes(1)` 读出第一帧字节（hex `'0100'`）；
   - `rf.getnframes()` 在**写入端**也随着写入实时反映已写帧数（`writeframes` 写 4 帧后未 close 时 `wf.getnframes()` 已是 `4`；`writeframesraw` 写 3 字节 1 字节宽帧后未 close 时 `getnframes()` 也是 `3`——`writeframesraw` 同样累计内部帧数并在 `close()` 时把正确头部写好，重开读取 `getnframes()` 为 `3` 且 3 字节原样读回）。用 `with wave.open(...) as wf:` 上下文管理器退出时会自动调用 `close()` 把最终帧数与 RIFF/data 尺寸头正确落盘，比手动管理 close 更省心。
5. **越界/文件截断时的短读行为：`readframes(n)` 读到 EOF 或数据不足时返回实际能读到的较少字节（甚至 `b''`），不抛异常**：
   - 文件共 4 帧时先读 2 帧、再请求 `readframes(10)`（剩余只有 2 帧）：第二次调用只返回剩余 2 帧的 `4` 字节（hex `'03000400'`）而不是 20 字节，也不报错，随后 `tell()` 停在 `4`；在末尾继续调 `readframes(1)` 返回空字节 **`b''`**。
   - 文件物理截断场景：我们把一个实际只有 2 帧数据（4 字节）的 WAV 文件头里的 data 块尺寸字段人为改成 8（声明有 4 帧数据），`wave.open` 读头时 `getnframes()` 按头部声明值返回 **`4`**（它信任文件头声明的帧数），而实际 `readframes(4)` 只返回物理存在的 **`4`** 字节（2 帧）！这提醒你：**读取不可信或被截断的音频文件时，不能假定 `len(readframes(n))` 一定等于 `n * nchannels * sampwidth`**，拿到字节串后先看实际长度能否被帧大小整除、是否为预期长度，再决定后续按帧处理或报错！
6. **文件句柄归属与参数校验异常：外部传入的 `BytesIO`/`file` 不会被 `wave.close()` 关闭，非法参数报错不破坏原有效配置**：几个非常贴心的实测细节：
   - **流所有权划分清晰**：调用 `wave.open(外部BytesIO, 'wb'/'rb')` 打开时，`wave` 内部记录文件不是它自己打开的——关闭 `Wave_read`/`Wave_write` 后，你传入的 `io.BytesIO` 对象**保持打开状态（`.closed` 为 False）**，可以继续 `getvalue()` 或重新 `seek` 读取（本文写入端 close 后 `len(buf.getvalue())` 正常返回 52、读取端 close 后原 `rbuf.closed` 仍为 False，写入端上下文管理器 `__exit__` 后 `BytesIO` 同样未关闭）。而用文件路径字符串 `wave.open('xxx.wav', ...)` 让 `wave` 自己打开磁盘文件时，`close()` 自然负责关闭它内部打开的文件句柄，磁盘文件读写往返参数与字节完全精确。
   - **参数校验失败抛 `wave.Error`（注意模块内异常类名就是 `wave.Error`）且不污染已设好的合法配置**：非 RIFF 文件（如以 `NOT_RIFF...` 开头的字节串）调 `wave.open(..., 'rb')` 抛 `wave.Error`，错误消息精确为 `'file does not start with RIFF id'`；`setsampwidth` 传 `0` 或 `5`（合法宽度是 `1` 到 `4`）抛 `wave.Error: bad sample width`；`setcomptype('ULAW', ...)` 抛 `wave.Error: unsupported compression type`。如果在调用非法 setter 之前先设好了合法参数（如先 `setsampwidth(2)`），非法调用抛错后**内部保存的采样宽度仍是之前的合法值 `2`**（setter 先校验后赋值），随后正常调用 `close()` 能干净写出合法 WAV 文件而不会在析构 `__del__` 里触发二次报错打印到 stderr。反过来如果建了一个 `Wave_write` 却没设 `nchannels` 就丢着不管、垃圾回收触发 `__del__` 调 `close()`，解释器会向 stderr 打印 `Exception ignored in ... wave.Error: # channels not specified` 警告——所以写测试或批量处理时**务必用 `with` 或 `try/finally` 把 writer 正常关闭，或在创建后立刻设齐 `nchannels`/`sampwidth`/`framerate`**。
   - 写入全零帧也是合法的：`setnchannels(1)`、`setsampwidth(1)`、`setframerate(8000)` 后写 `writeframes(b'')`，产出文件总长恰为 `44` 字节，`getnframes()` 为 `0`、`readframes(10)` 返回 `b''`。多次分段调用 `writeframes`（例如分 3 次各写一帧）产出的帧在 data 区连续无间隙排列，读回 `readframes(3)` 的 hex 拼接精确且总文件长度为 `44 + 6 = 50` 字节。常见采样率 `8000`、`16000`、`44100`、`48000` 设置后均能原样读回且 `comptype` 为 `'NONE'`。

## 操作与核心参数

下面的核心示例在内存缓冲中生成并解析一段标准 PCM WAV，展示 44 字节头各偏移字段、参数元组、帧级定位与越界短读行为，并演示参数报错后仍能干净关闭：

```python
import io
import struct
import wave

payload = b'\x01\x00\x02\x00\x03\x00\x04\x00'
buf = io.BytesIO()

with wave.open(buf, 'wb') as wf:
    wf.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
    wf.writeframes(payload)
    print('writer nframes during write:', wf.getnframes())

data = buf.getvalue()
print('BytesIO still open after wave close?', not buf.closed)
print('total bytes =', len(data))
print('riff id =', data[0:4], 'riff size field =', struct.unpack('<I', data[4:8])[0])
print('format tag =', data[8:12], 'first chunk id =', data[12:16])
print('data chunk size field at offset 40 =', struct.unpack('<I', data[40:44])[0])

rf = wave.open(io.BytesIO(data), 'rb')
print('getparams tuple =', tuple(rf.getparams()))
print('first readframes(2) hex =', rf.readframes(2).hex(), 'tell() =', rf.tell())
print('read past end readframes(10) hex =', rf.readframes(10).hex(), 'tell() =', rf.tell())
print('read again at EOF hex =', repr(rf.readframes(1)))

rf.setpos(1)
print('after setpos(1) read 1 frame =', rf.readframes(1).hex())
rf.rewind()
print('after rewind tell() =', rf.tell(), 'read 1 frame =', rf.readframes(1).hex())
rf.close()

print('--- validation errors with clean close ---')
w = wave.open(io.BytesIO(), 'wb')
w.setnchannels(1)
w.setsampwidth(2)
w.setframerate(8000)
for fn in (lambda: w.setsampwidth(0), lambda: w.setsampwidth(5), lambda: w.setcomptype('ULAW', 'u-law')):
    try:
        fn()
    except wave.Error as e:
        print('wave.Error:', e)
print('sampwidth still preserved =', w.getsampwidth())
w.close()

print('--- PEP 594 sibling modules status on Python 3.13 ---')
for name in ('aifc', 'audioop', 'chunk', 'imghdr'):
    try:
        __import__(name)
        print(name, '-> importable')
    except ModuleNotFoundError:
        print(name, '-> ModuleNotFoundError (removed)')
```

| Python 3.13.10 实测精确行为 | 含义与单位 | Python 3.13.10 实测精确行为 |
|---|---|---|
| `wave.open(file, mode)` 入参 | `file` 可为路径字符串或文件类对象；`mode` 为 `'rb'` 或 `'wb'` | 路径字符串由 `wave` 自行开关文件并往返精确；外部传入的 `io.BytesIO` 在 `wave` 对象 `close()`（含 `with` 退出）后**不被关闭**（`.closed` 为 False） |
| 标准 PCM WAV 44 字节头 | 固定偏移字段布局（无额外 chunk 时） | `0:4` 为 `'RIFF'`，`4:8` uint32 为 `36 + 数据字节数`（示例 `52` 字节文件该值为 `44`），`8:12` 为 `'WAVE'`，`12:16` 为 `'fmt '`，`40:44` uint32 为数据块字节数 |
| `getparams()` 返回六元组 | 顺序为 `(nchannels, sampwidth, framerate, nframes, comptype, compname)` | 示例单声道 16 位 8kHz 4 帧读回精确为 `(1, 2, 8000, 4, 'NONE', 'not compressed')`，`comptype` 固定 `'NONE'`、`compname` 为 `'not compressed'` |
| 帧（frame）与样本/字节换算 | 1 帧 = 所有声道各 1 个采样，字节数 = `nchannels * sampwidth` | 立体声 16 位（`2 * 2 = 4` 字节/帧）写 16 字节数据得到 `getnframes() == 4`；`readframes(2)` 返回 `8` 字节且 `tell()` 变为 `2` |
| `tell()`、`setpos(pos)`、`rewind()` | 均以**帧索引**而非字节偏移为单位 | 读完 2 帧后 `tell()` 为 `2`；`setpos(1)` 后 `readframes(1)` 精确读出第二帧；`rewind()` 后 `tell()` 为 `0` 且重读第一帧字节一致 |
| `readframes(n)` 越界与短读 | 文件剩余不足 `n` 帧时返回实际可读字节，不报错 | 剩 2 帧时请求 `readframes(10)` 只返回 2 帧共 4 字节，再读返回 `b''`；头部声明 `nframes=4` 而文件截断只剩 4 字节时 `getnframes()` 仍为声明值 `4` 但 `readframes(4)` 只返回 `4` 字节 |
| 采样宽度 `sampwidth` 与 PCM 字节序 | 合法值为 `1`、`2`、`3`、`4` 字节宽度；多字节 PCM 小端排列 | 实测 `sampwidth=3`（24 位）双声道每帧 6 字节正常读写；8 位字节 `[0,64,128,255]` 原样透传，16 位 `01 00 34 12` 小端解为整数 `(1, 0x1234)` |
| `writeframes` 与 `writeframesraw` | 写入原始帧字节；`with`/`close()` 最终敲定头部尺寸 | 两者在 seekable `BytesIO` 上写入后均生成正确帧计数与头部（`writeframesraw` 未 close 时 `getnframes()` 已反映已写帧数 `3`）；分段多次 `writeframes` 数据连续无间隙 |
| 压缩类型支持限制 | Python 标准 `wave` 仅支持未压缩 PCM（`'NONE'`） | 调用 `setcomptype('ULAW', 'u-law')` 抛 `wave.Error` 且消息精确为 `'unsupported compression type'` |
| 非法 `sampwidth` 与非法 WAV 头报错 | 抛 `wave.Error`（异常类名 `Error`） | `setsampwidth(0)` 和 `setsampwidth(5)` 抛 `wave.Error: bad sample width`；非 RIFF 文件头抛 `wave.Error: file does not start with RIFF id`；失败 setter 不改已有合法值 |
| PEP 594 相邻模块在 Python 3.13 的状态 | `aifc`/`chunk`/`audioop`/`sunau`/`imghdr` 已移除 | 5 个模块逐一 `__import__` 均抛 `ModuleNotFoundError`；`wave` 模块保留正常可用 |

## 实测场景：用标准库 wave 生成合成音频、提取 PCM 片段与解析音频元数据时的防坑做法

不需要第三方音频库，只用 Python 自带的 `wave` 加 `math`/`struct`/`array` 就能做大量实用工作：生成测试提示音/正弦波 `.wav` 文件、把原始 PCM 串流封装成标准 WAV、从录音文件里截取指定时间窗片段、批量检查一批 `.wav` 文件的采样率与声道数是否一致。下面按实际任务给出可靠写法。

**1. 用 Python 生成正弦波/提示音 `.wav` 时，算清幅度编码与帧大小。** `wave` 只负责容器和帧边界，采样值的生成完全靠你：以最常见的 16 位单声道 440Hz 正弦波为例，`sampwidth` 设为 `2`、`nchannels` 设为 `1`、`framerate` 设为 `44100`，每个采样用 `int(32767 * 0.5 * math.sin(2 * math.pi * 440 * i / 44100))` 计算幅度（留一半音量余量防止削波），再用 `struct.pack('<h', sample)` 打包成小端 16 位有符号字节串拼接成 `frames`，传给 `w.writeframes(frames)` 或 `w.writeframesraw(frames)`。几个关键点：
- 用 `<h`（有符号 16 位小端）打包，幅度范围严格控制在 `-32768` 到 `32767` 之间，超范围 `struct.pack` 会抛 `struct.error`；
- 采样字节数要凑整到 `nchannels * sampwidth` 的整数倍——如果你最后一组只写了一半个立体声样本（比如声道数 2 时数据字节数是奇数），`wave` 写入时不会因为字节数凑不齐整数帧就拦你（`wave` 按字节写入 data 区，按字节数算 `nframes` 是整除还是向上取整取决于实现——最稳妥是业务上自己保证写入字节数恰好是 `nchannels * sampwidth` 的整数倍！写完后读回 `getnframes()` 核对帧数是否等于你预期的采样点数）；
- 如果用 `setparams((nch, sw, rate, 0, 'NONE', 'not compressed'))` 一次设参，第 4 个 `nframes` 参数可以传 `0`——实测在 `close()`/上下文退出时 `wave` 会按实际写入的数据字节数把正确的 `nframes` 写进最终文件头（本文 `coreCode` 里传 `0` 后写出文件重读 `nframes` 精确为 `4`），所以你不需要在流式生成前先知道总采样点数。

**2. 音频元数据批量质检：优先读 `getparams()` 但检查文件头与实际长度一致性。** 扫描几千个语音素材文件检查是否满足「16kHz、单声道、16-bit PCM」入库规范时，用 `with wave.open(path, 'rb') as rf:` 读 `rf.getparams()` 极快（只解析文件头，不读全部音频数据），判断条件写成 `rf.getnchannels() == 1 and rf.getsampwidth() == 2 and rf.getframerate() == 16000 and rf.getcomptype() == 'NONE'`。但要注意两个坑：
- **别把非 PCM 的 WAV 当成 PCM 读**：标准 `wave` 遇到不支持的压缩格式本身会在打开或设置时报 `unsupported compression type`（Python 标准 `wave` 只支持 `'NONE'`），所以你读到 `comptype` 通常就是 `'NONE'`；如果文件实际是 μ-law/A-law 压缩 WAV，用标准 `wave` 打不开，应换第三方库处理，不要强行忽略报错。
- **用文件系统字节大小交叉验证截断文件**：前面实测发现文件头声明 `nframes=4` 而实际数据被截断时 `getnframes()` 仍返回 `4`——对质检严格场景不能只信 `getnframes()`，还要结合文件大小或实际 `readframes(rf.getnframes())` 的字节数核对（期望数据字节数 = `nframes * nchannels * sampwidth`；对标准 44 字节头 PCM 文件，文件总字节数也应约为 `44 + 数据字节数`，如果差很多说明文件截断或含非标准附加 chunk）。本文实测对截断文件 `readframes` 只返回物理存在的较少字节而不抛异常，所以检查 `len(data) == expected_bytes` 是识别截断的可靠办法。

**3. 按时间窗截取 WAV 片段：用帧位置计算 `setpos` 和 `readframes`，而不是按字节乱切。** 因为 `setpos` 和 `tell` 都按**帧**定位，按秒数截取 `[start_sec, end_sec)` 片段的公式极其干净：`start_frame = int(start_sec * framerate)`、`num_frames = int((end_sec - start_sec) * framerate)`，然后 `rf.setpos(min(start_frame, rf.getnframes()))` 再 `raw = rf.readframes(num_frames)`（记得处理实际返回字节数可能少于预期值的短读情况），把 `raw` 用同样采样率/声道/位深写入新的 WAV 文件即可——因为 1 帧天然对齐所有声道的采样边界，按帧切音频**绝不会把左右声道切错位**（如果你按字节乱切，奇数偏移切立体声 16 位会把左声道的低字节和右声道的字节拼到一起造成噪音！这就是用帧 API 的价值）。

**4. 把网络/麦克风裸 PCM 流包成 WAV 下载响应时的流所有权与缓冲。** 在 Web 服务（如用标准库 `http.server` 或 WSGI）里实时把一段内存中的 PCM bytes 封装成 WAV 返回给浏览器播放，最简单可靠的方式就是 `io.BytesIO` 在内存里用 `with wave.open(buf, 'wb') as wf:` 生成完整字节再取出 `buf.getvalue()` 写到响应里（并设 `Content-Type: audio/wav`）——实测 `wave` 关闭后外部 `BytesIO` 没被关闭，`buf.getvalue()` 随时可取。对于特别大（几百 MB）的音频处理，每次读写都用 `with` 确保文件句柄及时释放（Windows 下文件句柄没释放会导致临时文件清理失败或别的进程打不开同名文件报权限占用错误——本文 `with` 和临时目录自动清理配合全程无锁冲突，就是遵循了这个原则）。另外处理上传的不可信 `.wav` 文件时，限制最大允许文件大小和最大允许帧数，防止有人构造「文件头声明超大 `nframes`」的文件诱导你按超大尺寸预分配内存——从本文实测可知 `wave` 读取本身按需按实际可读字节返回，所以按块循环 `readframes(4096)` 处理比一次性 `readframes(rf.getnframes())` 预分配更抗超大伪造头文件。

**5. Python 3.13 升级审计：检查音频相关导入别漏了隐式依赖。** 有些包在 `setup.py` 或 `__init__.py` 里间接依赖 `audioop`（比如老版本 `pydub` 的部分音频效果运算会尝试 import `audioop` 或兼容 fallback），Python 3.12 及以下它们能跑是因为标准库还带着 `audioop`。升级到 3.13 后，`import wave` 本身完全正常，但下游调音效处理函数时可能突然报 `ModuleNotFoundError: No module named 'audioop'`。升级前跑一遍 `python -W always` 在 3.11/3.12 下的 `DeprecationWarning` 检查能提前列出 PEP 594 弃用警告（3.11 起导入这些模块会发 `DeprecationWarning`），升级后在 Python 3.13.10 上用本文实测的 `__import__` 探测脚本把项目代码及第三方依赖里用到的可疑模块一次过一遍，比上线后遇到冷门功能才炸出来强得多。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import io
import struct
import wave

out = {}

removed_ok = True
for m in ('aifc', 'chunk', 'audioop', 'sunau', 'imghdr'):
    try:
        __import__(m)
        removed_ok = False
    except ModuleNotFoundError:
        pass
out['pep594_five_audio_image_modules_removed_wave_present_bool'] = removed_ok

buf = io.BytesIO()
with wave.open(buf, 'wb') as wf:
    wf.setnchannels(1)
    wf.setsampwidth(2)
    wf.setframerate(8000)
    wf.writeframes(b'\x01\x00\x02\x00\x03\x00\x04\x00')
data = buf.getvalue()

out['canonical_44_byte_header_riff_wave_fmt_and_size_fields_bool'] = (
    len(data) == 52 and data[0:4] == b'RIFF' and struct.unpack('<I', data[4:8])[0] == 44 and
    data[8:12] == b'WAVE' and data[12:16] == b'fmt ' and struct.unpack('<I', data[40:44])[0] == 8
)

rf = wave.open(io.BytesIO(data), 'rb')
out['getparams_six_tuple_and_individual_getters_exact_bool'] = (
    tuple(rf.getparams()) == (1, 2, 8000, 4, 'NONE', 'not compressed') and
    rf.getnchannels() == 1 and rf.getsampwidth() == 2 and rf.getframerate() == 8000 and rf.getnframes() == 4
)
rf.close()

rf2 = wave.open(io.BytesIO(data), 'rb')
c1 = rf2.readframes(2).hex()
t1 = rf2.tell()
c2 = rf2.readframes(10).hex()
t2 = rf2.tell()
c3 = rf2.readframes(1)
rf2.close()
out['readframes_partial_past_eof_short_read_and_tell_frames_bool'] = (c1 == '01000200' and t1 == 2 and c2 == '03000400' and t2 == 4 and c3 == b'')

rf3 = wave.open(io.BytesIO(data), 'rb')
rf3.setpos(1)
r_pos1 = rf3.readframes(1).hex()
rf3.rewind()
t_rw = rf3.tell()
r_first = rf3.readframes(1).hex()
rf3.close()
out['setpos_and_rewind_frame_indexed_seek_exact_bytes_bool'] = (r_pos1 == '0200' and t_rw == 0 and r_first == '0100')

wbuf = io.BytesIO()
wf = wave.open(wbuf, 'wb')
wf.setnchannels(1); wf.setsampwidth(1); wf.setframerate(8000)
wf.writeframes(b'\x00\x01')
wf.close()
wbuf_open_after_close = (not wbuf.closed) and len(wbuf.getvalue()) == 46
rbuf = io.BytesIO(data)
rr = wave.open(rbuf, 'rb')
rr.close()
rbuf_open_after_close = not rbuf.closed
out['caller_owned_bytesio_not_closed_by_wave_close_bool'] = (wbuf_open_after_close and rbuf_open_after_close)

b24 = io.BytesIO()
with wave.open(b24, 'wb') as w24:
    w24.setnchannels(2)
    w24.setsampwidth(3)
    w24.setframerate(44100)
    w24.writeframes(b'\x00' * 6)
r24 = wave.open(io.BytesIO(b24.getvalue()), 'rb')
out['sampwidth_3_24bit_stereo_supported_six_bytes_per_frame_bool'] = (
    r24.getsampwidth() == 3 and r24.getnchannels() == 2 and r24.getnframes() == 1 and len(r24.readframes(1)) == 6
)
r24.close()

braw = io.BytesIO()
wr = wave.open(braw, 'wb')
wr.setnchannels(1); wr.setsampwidth(1); wr.setframerate(8000)
wr.writeframesraw(b'\x00\x01\x02')
n_before_close = wr.getnframes()
wr.close()
r_raw = wave.open(io.BytesIO(braw.getvalue()), 'rb')
out['writeframesraw_counts_frames_and_header_finalized_bool'] = (
    n_before_close == 3 and r_raw.getnframes() == 3 and r_raw.readframes(3) == b'\x00\x01\x02'
)
r_raw.close()

bad_type, bad_msg = None, ''
try:
    wave.open(io.BytesIO(b'NOT_RIFF_DATA_AT_ALL_1234567890'), 'rb')
except wave.Error as e:
    bad_type, bad_msg = type(e), str(e)
out['non_riff_bytes_raise_wave_error_with_exact_message_bool'] = (bad_type is wave.Error and bad_msg == 'file does not start with RIFF id')

werr = wave.open(io.BytesIO(), 'wb')
werr.setnchannels(1); werr.setsampwidth(2); werr.setframerate(8000)
errs_seen = []
for fn in [lambda: werr.setsampwidth(0), lambda: werr.setsampwidth(5), lambda: werr.setcomptype('ULAW', 'u-law')]:
    try:
        fn()
        errs_seen.append('no-error')
    except wave.Error as e:
        errs_seen.append(str(e))
still_sw = werr.getsampwidth()
werr.close()
out['invalid_width_and_compression_raise_wave_error_keep_prior_state_clean_close_bool'] = (
    errs_seen == ['bad sample width', 'bad sample width', 'unsupported compression type'] and still_sw == 2
)

for k, v in out.items():
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
pep594_five_audio_image_modules_removed_wave_present_bool=true
canonical_44_byte_header_riff_wave_fmt_and_size_fields_bool=true
getparams_six_tuple_and_individual_getters_exact_bool=true
readframes_partial_past_eof_short_read_and_tell_frames_bool=true
setpos_and_rewind_frame_indexed_seek_exact_bytes_bool=true
caller_owned_bytesio_not_closed_by_wave_close_bool=true
sampwidth_3_24bit_stereo_supported_six_bytes_per_frame_bool=true
writeframesraw_counts_frames_and_header_finalized_bool=true
non_riff_bytes_raise_wave_error_with_exact_message_bool=true
invalid_width_and_compression_raise_wave_error_keep_prior_state_clean_close_bool=true
```

![wave 模块读写 WAV 实测：44 字节头字段、帧与字节计数区别、readframes 短读与 PEP 594 移除清单 终端实测输出截图](/images/python-wave-wav-pcm-header-pcm-encoding-output.png)

基础脚本全部在 `io.BytesIO` 上操作并使用 `with` 或显式关闭所有 wave 对象（非法参数测试先设好合法参数确保 writer 正常 `close()`，stderr 零噪音），10 个检查键在 Python 3.13.10 独立沙盒全部输出 `true`。

前两条覆盖模块存废与 44 字节头精确字段：`pep594_five_audio_image_modules_removed_wave_present_bool=true` 验证 `aifc`、`chunk`、`audioop`、`sunau`、`imghdr` 五个模块 `import` 均抛 `ModuleNotFoundError` 而 `wave` 正常导入；`canonical_44_byte_header_riff_wave_fmt_and_size_fields_bool=true` 核对 4 帧 2 字节采样生成的文件总长 52，RIFF/WAVE/`fmt ` 标识、RIFF 尺寸字段 `44` 与偏移 40 处的 data 字节数 `8` 全部精确。

第三到第五条验证参数读取与帧级定位：`getparams_six_tuple_and_individual_getters_exact_bool=true` 核对 `getparams()` 六元组精确等于 `(1, 2, 8000, 4, 'NONE', 'not compressed')` 且各单项 getter 一致；`readframes_partial_past_eof_short_read_and_tell_frames_bool=true` 记录 `readframes(2)` 得 hex `'01000200'` 且 `tell()` 为 2、再请求 10 帧只返回剩余 `'03000400'` 且 `tell()` 为 4、继续读到末尾返回 `b''`；`setpos_and_rewind_frame_indexed_seek_exact_bytes_bool=true` 确认 `setpos(1)` 读到第二帧 `'0200'`、`rewind()` 后 `tell()` 归 0 且重读第一帧得 `'0100'`。

第六到第十条覆盖流归属、24 位支持、写入计数与异常消息：`caller_owned_bytesio_not_closed_by_wave_close_bool=true` 验证外部传入的写入与读取 `BytesIO` 在 wave 对象关闭后 `.closed` 均为 False 且数据可取；`sampwidth_3_24bit_stereo_supported_six_bytes_per_frame_bool=true` 确认 24 位（`sampwidth` 设为 `3`）双声道支持且 1 帧为 6 字节；`writeframesraw_counts_frames_and_header_finalized_bool=true` 证明 `writeframesraw` 在 close 前 `getnframes()` 已为 3、close 后重开读取帧数 3 且字节精确还原；`non_riff_bytes_raise_wave_error_with_exact_message_bool=true` 精确匹配非 RIFF 输入抛出 `wave.Error` 且消息为 `file does not start with RIFF id`；`invalid_width_and_compression_raise_wave_error_keep_prior_state_clean_close_bool=true` 验证三种非法 setter 报错消息依次为 `'bad sample width'`、`'bad sample width'`、`'unsupported compression type'`，已设采样宽度保持 `2` 且随后 `close()` 干净完成。

## 常见报错与排查对照

使用 Python `wave` 读写 WAV 时最常见的六个错误：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 `nframes`（帧数）当成总采样点数或总字节数 | 1 帧包含所有声道各 1 个采样：立体声 16 位 1 帧 = 2 个 sample = 4 字节 | 字节数换算永远乘 `nchannels * sampwidth`；`tell()` 返回的也是帧位置 |
| 直接对返回字节做 `bytes[start_byte:end_byte]` 按秒切音频 | 可能切在非整帧字节偏移处导致左右声道错位或半帧残缺 | 用 `int(sec * framerate)` 换算成帧号后用 `setpos` + `readframes` 按帧截取 |
| 认为 `readframes(n)` 读不满 `n` 帧会抛异常 | 遇到 EOF 或文件数据被截断时返回实际可读字节（短读），到末尾返回 `b\'\'` | 检查返回 `len(data)` 与预期 `n * 帧字节数` 是否相等再按帧处理 |
| 把传给 `wave.open` 的外部流在 wave 关闭后又手动 close，或反过来担心被它关掉 | 外部传入的流在 wave 关闭后依然保持打开（`.closed` 为 False） | 外部缓冲继续复用 `getvalue()` 即可；用路径字符串打开时交给 `with` 自动关内部句柄 |
| 用 `audioop` 处理 PCM 缩放/重采样代码直接跑在 Python 3.13 | `audioop` 属于 PEP 594 已在 3.13 移除，导入即 `ModuleNotFoundError` | 将音频数值运算迁移到 `numpy` 等维护中的第三方库；`wave` 容器读写本身可继续使用 |
| 裸建 `Wave_write` 不设置参数也没 close，靠垃圾回收收尾 | `__del__` 调 `close()` 因缺声道/位深参数抛 `wave.Error` 并向 stderr 打 `Exception ignored` 噪音 | 一律用 `with wave.open(...) as wf:` 或 `try/finally` 中正常 close，并先设齐声道、位宽和采样率 |

## 进阶验证：磁盘路径文件往返、上下文管理器与流归属、立体声帧/字节区分、头部尺寸公式、截断短读、零帧文件与小端采样验证

进阶脚本补充磁盘真实文件 I/O、头部数学公式与多声道帧结构等 10 组检查，全部使用自动清理临时目录与干净关闭的 wave 句柄。

```python
import io
import struct
import tempfile
import wave
from pathlib import Path

out = {}

with tempfile.TemporaryDirectory() as td:
    fpath = Path(td) / 'disk_sample.wav'
    payload = b'\x10\x00\x20\x00\x30\x00\x40\x00'
    with wave.open(str(fpath), 'wb') as w:
        w.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        w.writeframes(payload)
    with wave.open(str(fpath), 'rb') as r:
        out['file_path_write_and_read_roundtrip_params_and_bytes_bool'] = (
            r.getnchannels() == 1 and r.getsampwidth() == 2 and r.getframerate() == 16000 and r.getnframes() == 4 and r.readframes(4) == payload
        )

b_ctx = io.BytesIO()
with wave.open(b_ctx, 'wb') as wc:
    wc.setnchannels(1); wc.setsampwidth(1); wc.setframerate(8000)
    wc.writeframes(b'\x05\x06\x07')
with wave.open(io.BytesIO(b_ctx.getvalue()), 'rb') as rc:
    out['context_manager_write_flushes_valid_header_and_not_close_bytesio_bool'] = (
        rc.getnframes() == 3 and rc.readframes(3) == b'\x05\x06\x07' and not b_ctx.closed and len(b_ctx.getvalue()) == 47
    )

# stereo 16-bit: 4 frames = 16 bytes; readframes(2) = 8 bytes
b_st = io.BytesIO()
with wave.open(b_st, 'wb') as ws:
    ws.setnchannels(2); ws.setsampwidth(2); ws.setframerate(48000)
    ws.writeframes(bytes(range(16)))
rs = wave.open(io.BytesIO(b_st.getvalue()), 'rb')
two_f = rs.readframes(2)
t_after_2 = rs.tell()
rem = rs.readframes(2)
rs.close()
out['stereo_16bit_four_frames_frame_count_vs_byte_size_distinct_bool'] = (
    len(two_f) == 8 and t_after_2 == 2 and len(rem) == 8 and two_f + rem == bytes(range(16))
)

# header data size formula across two configs
def hdr_sizes(nch, sw, nfr):
    bb = io.BytesIO()
    with wave.open(bb, 'wb') as w:
        w.setnchannels(nch); w.setsampwidth(sw); w.setframerate(8000)
        w.writeframes(b'\x00' * (nch * sw * nfr))
    raw = bb.getvalue()
    return struct.unpack('<I', raw[40:44])[0], struct.unpack('<I', raw[4:8])[0], len(raw)
ok_f = True
for cfg in [(1, 2, 5), (2, 3, 7)]:
    ds, rsz, flen = hdr_sizes(*cfg)
    exp_d = cfg[0] * cfg[1] * cfg[2]
    if not (ds == exp_d and rsz == 36 + exp_d and flen == 44 + exp_d):
        ok_f = False
out['riff_size_and_data_chunk_size_formula_exact_bool'] = ok_f

# truncated data payload vs declared nframes
bt = io.BytesIO()
with wave.open(bt, 'wb') as wt:
    wt.setnchannels(1); wt.setsampwidth(2); wt.setframerate(8000)
    wt.writeframes(b'\x01\x00\x02\x00')
raw_t = bytearray(bt.getvalue())
idx_d = raw_t.find(b'data')
raw_t[idx_d+4:idx_d+8] = struct.pack('<I', 8)
raw_t[4:8] = struct.pack('<I', 36 + 8)
rt = wave.open(io.BytesIO(bytes(raw_t)), 'rb')
declared_n = rt.getnframes()
got_bytes = rt.readframes(4)
rt.close()
out['truncated_payload_declared_4_frames_reads_short_4_bytes_no_throw_bool'] = (declared_n == 4 and len(got_bytes) == 4 and got_bytes == b'\x01\x00\x02\x00')

# zero frames write
bz = io.BytesIO()
with wave.open(bz, 'wb') as wz:
    wz.setnchannels(1); wz.setsampwidth(1); wz.setframerate(8000)
    wz.writeframes(b'')
rz = wave.open(io.BytesIO(bz.getvalue()), 'rb')
out['zero_frames_write_produces_valid_44_byte_empty_data_wav_bool'] = (len(bz.getvalue()) == 44 and rz.getnframes() == 0 and rz.readframes(10) == b'')
rz.close()

# multiple standard rates roundtrip
rates_ok = True
for rate in (8000, 16000, 44100, 48000):
    br = io.BytesIO()
    with wave.open(br, 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes(b'\x00\x00')
    with wave.open(io.BytesIO(br.getvalue()), 'rb') as r:
        if r.getframerate() != rate or r.getcomptype() != 'NONE':
            rates_ok = False
out['common_sample_rates_roundtrip_exact_and_comptype_none_bool'] = rates_ok

# 8-bit unsigned byte values preserved verbatim
b8 = io.BytesIO()
p8 = bytes([0, 64, 128, 255])
with wave.open(b8, 'wb') as w8:
    w8.setnchannels(1); w8.setsampwidth(1); w8.setframerate(8000)
    w8.writeframes(p8)
with wave.open(io.BytesIO(b8.getvalue()), 'rb') as r8:
    out['eight_bit_pcm_bytes_pass_through_verbatim_bool'] = (r8.getsampwidth() == 1 and r8.readframes(4) == p8)

# 16-bit little endian struct unpack match
b16 = io.BytesIO()
with wave.open(b16, 'wb') as w16:
    w16.setnchannels(1); w16.setsampwidth(2); w16.setframerate(8000)
    w16.writeframes(b'\x01\x00\x34\x12')
with wave.open(io.BytesIO(b16.getvalue()), 'rb') as r16:
    raw16 = r16.readframes(2)
out['sixteen_bit_samples_little_endian_layout_struct_unpack_bool'] = (raw16 == b'\x01\x00\x34\x12' and struct.unpack('<hh', raw16) == (1, 0x1234))

# multiple writeframes calls accumulate without gaps
bm = io.BytesIO()
with wave.open(bm, 'wb') as wm:
    wm.setnchannels(1); wm.setsampwidth(2); wm.setframerate(8000)
    wm.writeframes(b'\x01\x00')
    wm.writeframes(b'\x02\x00')
    wm.writeframes(b'\x03\x00')
with wave.open(io.BytesIO(bm.getvalue()), 'rb') as rm:
    out['multiple_writeframes_calls_accumulate_contiguous_frames_bool'] = (rm.getnframes() == 3 and rm.readframes(3).hex() == '010002000300' and len(bm.getvalue()) == 50)

for k, v in out.items():
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
file_path_write_and_read_roundtrip_params_and_bytes_bool=true
context_manager_write_flushes_valid_header_and_not_close_bytesio_bool=true
stereo_16bit_four_frames_frame_count_vs_byte_size_distinct_bool=true
riff_size_and_data_chunk_size_formula_exact_bool=true
truncated_payload_declared_4_frames_reads_short_4_bytes_no_throw_bool=true
zero_frames_write_produces_valid_44_byte_empty_data_wav_bool=true
common_sample_rates_roundtrip_exact_and_comptype_none_bool=true
eight_bit_pcm_bytes_pass_through_verbatim_bool=true
sixteen_bit_samples_little_endian_layout_struct_unpack_bool=true
multiple_writeframes_calls_accumulate_contiguous_frames_bool=true
```

前三条覆盖真实文件 I/O、上下文管理与多声道帧边界：`file_path_write_and_read_roundtrip_params_and_bytes_bool=true` 直接以磁盘路径字符串打开 `wave.open(str(fpath), ...)` 写入 16kHz 4 帧数据再读取，参数与 8 字节 PCM 原样往返；`context_manager_write_flushes_valid_header_and_not_close_bytesio_bool=true` 验证 `with` 退出自动落盘后文件 3 帧字节正确、总长 47（44+3），且外部 `BytesIO` 仍未关闭；`stereo_16bit_four_frames_frame_count_vs_byte_size_distinct_bool=true` 用 16 字节递增序列验证立体声 16 位总帧数为 4、前 `readframes(2)` 返回 8 字节且 `tell()` 为 2、两段拼接完整还原 16 字节。

第四、五条验证头部数学公式与截断容错：`riff_size_and_data_chunk_size_formula_exact_bool=true` 对两组不同声道/位宽/帧数组合确认 data 块字节数等于 `nchannels*sampwidth*nframes`、RIFF 尺寸字段等于 `36 + 数据字节数`、文件总长等于 `44 + 数据字节数`；`truncated_payload_declared_4_frames_reads_short_4_bytes_no_throw_bool=true` 人工把 data 声明尺寸改成 8 而物理数据只有 4 字节后，重开 `getnframes()` 为声明值 `4` 但 `readframes(4)` 只返回实际的 4 字节 `'01000200'` 且不抛异常。

第六到第十条覆盖空文件、常见采样率与 PCM 透传细节：`zero_frames_write_produces_valid_44_byte_empty_data_wav_bool=true` 写入空 bytes 产出精确 44 字节文件且帧数 `0`、读取返回空 bytes；`common_sample_rates_roundtrip_exact_and_comptype_none_bool=true` 验证 `8000`、`16000`、`44100`、`48000` 四种采样率均原样恢复且压缩类型均为 `'NONE'`；`eight_bit_pcm_bytes_pass_through_verbatim_bool=true` 确认 8 位 PCM 字节 `0, 64, 128, 255` 读回逐字节一致无偏移变换；`sixteen_bit_samples_little_endian_layout_struct_unpack_bool=true` 验证写入 `01 00 34 12` 后用 `<hh` 小端解包精确得到 `(1, 4660)`（`0x1234`）；`multiple_writeframes_calls_accumulate_contiguous_frames_bool=true` 分 3 次调用 `writeframes` 各写一帧后确认总帧数 3、读出 hex 精确为 `'010002000300'` 且文件总长为 `50` 字节。

## 注意事项与适用边界

- Python 标准库 `wave` 只支持 `'NONE'`（未压缩 PCM）格式的 WAV——不支持 μ-law（ULAW）、A-law（ALAW）或 ADPCM 压缩 WAV（传 `setcomptype` 直接报 `wave.Error`），处理压缩格式音频请用 `soundfile`/`ffmpeg` 等工具先转码为 PCM。
- 读取 `readframes(n)` 返回的是未解码的原始字节：8 位 PCM 通常是无符号字节（0..255，静音点 128），16 位通常是带符号小端整数，24 位（`sampwidth=3`）没有现成 `struct` 格式码需要自己按 3 字节小端拼解码或借助 `numpy.frombuffer` 后处理。
- 部分外部工具生成的 WAV 文件在 `fmt ` 块后带有额外元数据 chunk（如 `LIST`、`fact`），此时文件不再是简单的固定 44 字节偏移到 data——`wave` 模块自己会解析跳过这些 chunk 正确读帧，但如果你自己按固定偏移 `40` 解 data 尺寸字段只对标准简单头有效（本文头部偏移结论均基于 `wave` 写出的标准 PCM 布局实测）。
- 多线程同时往同一个 `Wave_write` 实例调用 `writeframes` 没有并发安全保障，且 `wave` 写入时维护内部计数与缓冲——每个音频输出流请由单线程顺序写入或在外部加锁串行化。

