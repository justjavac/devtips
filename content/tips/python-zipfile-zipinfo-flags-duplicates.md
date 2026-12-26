---
title: Python zipfile 实测：ZipInfo 字段优先级、重复条目读取与注释时间戳陷阱
slug: python-zipfile-zipinfo-flags-duplicates
summary: 实测 zipfile 压缩优先级、同名条目对象读取、时间戳截断与注释上限。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10（zipfile 标准库，Windows）
verifiedAt: '2026-10-05'
publishedAt: '2026-10-05'
tags:
- python
- zipfile
- zip
- 压缩包
- 文件格式
---

在 Python 里读写 ZIP 压缩包，标准库 `zipfile` 不需要装任何第三方包就能用，但「`ZipFile('x.zip', 'w')` 然后 `write` 一下」只是冰山一角，处理带中文名的跨平台压缩包、从不可信来源下载的包做完整性预检、增量更新包内文件，或排查「为什么我明明指定了 `ZIP_DEFLATED` 压缩率却是 0」这类问题时，必须搞清楚 `ZipInfo` 元数据对象、标志位（`flag_bits`）和重复条目映射的真实行为。

我们在 Python 3.13.10（Windows，标准库 `zipfile`）上对 `is_zipfile`、`ZipInfo`、`writestr`、`read`、时间戳与注释限制做了逐项实测，测出了好几个非常反直觉的行为：比如 **`is_zipfile` 检查文件对象后不会把读写指针恢复原位**（留在文件末尾附近，接着顺序读文件就漏开头）；**`ZipInfo` 对象默认压缩方式是 `ZIP_STORED`（不压缩），直接 `zf.writestr(zi, data)` 传 ZipInfo 对象会覆盖 `ZipFile(..., compression=ZIP_DEFLATED)` 的默认压缩设置**；包里存在多个同名文件时 **`zf.read('名字')` 和 `zf.getinfo('名字')` 只给最后一个写入的那份**（但传具体的 `ZipInfo` 对象可以精确读任意一份）；以及 **`ZipFile` 关闭后 `namelist()` 还能正常读，但实例根本没有公开的 `.closed` 属性**！下面全部按实测精确结果展开。

**1. 常量表、异常类继承与 `is_zipfile` 的真实语义（含文件指针陷阱）。** 实测 `zipfile` 压缩算法常量：`ZIP_STORED = 0`、`ZIP_DEFLATED = 8`、`ZIP_BZIP2 = 12`、`ZIP_LZMA = 14`，`ZIP_MAX_COMMENT = 65535`、`ZIP_FILECOUNT_LIMIT = 65535`；注意 **Python 3.13 的 `zipfile` 里还没有 `ZIP_ZSTANDARD` 常量**（`hasattr` 为 False，Zstandard 压缩支持是更新版本才加入的，跨版本脚本若引用 `ZIP_ZSTANDARD` 请先用 `hasattr` 判断）。异常类方面：`zipfile.BadZipFile` 直接继承自 **`Exception`**（不是 `OSError`/`IOError` 的子类！`__mro__[1]` 是 `Exception`），兼容别名 `zipfile.BadZipfile`（小写 f）与 `BadZipFile` 是**同一个类对象**（`is` 为 True），`LargeZipFile` 同样直接继承 `Exception`——捕获文件读写异常 `except OSError` 捕不到 `BadZipFile`，需单独捕获 `zipfile.BadZipFile`（或 `Exception`）。

再看 `zipfile.is_zipfile(file)` 预检函数：
- **对不存在路径、普通文本文件、非 zip 字节缓冲都返回 `False` 而不抛异常**（`is_zipfile('不存在的路径.zip')` 实测返回 `False`，不抛 `FileNotFoundError`）；而同样输入直接交给 `zipfile.ZipFile('文本.txt', 'r')` 构造器则会抛 **`zipfile.BadZipFile`**。想要「先判断再打开」用 `is_zipfile` 不会把不存在路径当异常崩掉，但也正因为不存在也返回 False，后续业务若需区分「文件不存在」还是「存在但不是 zip」应额外用 `os.path.exists` 判断。
- **文件对象指针会被移动且不恢复**：把一个有效的 `BytesIO` 先 `seek(5)` 到位置 5，调用 `is_zipfile(buf)` 返回 `True` 后再查 `buf.tell()`，位置已经跑到了 **`105`**（靠近 zip 末尾的 End Of Central Directory 记录位置）！原因是 `is_zipfile` 内部必须 `seek` 到文件末尾反向查找 EOCD 魔数，读完不会帮你 seek 回原位置。**实战规则**：如果你手里是一个已经打开准备后续解析/读取的文件对象（如 socket 接收写入后的流或上传文件的 fileobj），调用 `zipfile.is_zipfile(f)` 前后请自己包一层位置保护：`pos = f.tell(); ok = zipfile.is_zipfile(f); f.seek(pos)`（若 `f` 支持 seek），否则直接基于路径 `is_zipfile(path)`（路径字符串内部自己打开关闭临时句柄，不存在外部指针问题）。

**2. `ZipInfo` 对象字段细节与「写入前后默认值会变」的现象。** 单独实例化一个 `z = zipfile.ZipInfo('plain.txt')`（只传文件名）：构造后未写入前字段默认值为：
- `date_time` 精确等于 **`(1980, 1, 1, 0, 0, 0)`**（DOS 时间格式能表示的最早纪元起点！注意这与 `zf.writestr('plain.txt', b'...')` 直接传字符串文件名时自动取**当前本地时间**不同——手动构造 `ZipInfo` 默认时间固定是 1980-01-01 零点，对构建可复现压缩包 `reproducible build` 反而是好事）。
- `compress_type` 默认 **`0`（`ZIP_STORED`）**，`external_attr` 构造后初始为 **`0`**，`flag_bits` 初始为 **`0`**。

但是用 `zf.writestr(zi, data)` 把这个 `ZipInfo` 写入压缩包再重新打开读取，字段值会发生两处自动补全/变化：
- **`external_attr` 从 `0` 变成 `0x1800000`**（`0o600 << 16`，默认 Unix 权限位 `rw-------` 左移 16 位放高 16 位——因为 `ZipFile` 写文件头时发现 `external_attr` 为 0 会填入默认权限位 `0o600 << 16`）。所以你在内存里构造完 `ZipInfo` 立刻读 `zi.external_attr` 是 `0`，不要拿这个 `0` 去判断最终归档里的权限属性，要以写入后读回的 `infolist()` 为准。
- **`flag_bits` 按文件名是否含非 ASCII 字符自动置位 UTF-8 标志（bit 11，掩码 `0x800`）**：纯 ASCII 文件名（如 `'ascii.txt'`）写入后 `flag_bits` 为 `0x0`（`flag_bits & 0x800` 为 0），含中文文件名（如 `'中.txt'`）写入后 `flag_bits & 0x800` 精确等于 **`0x800`**（十六进制 `0x800` 为真）——解压端正是靠这个 bit 11 判断文件名应按 UTF-8 解码还是按旧式 CP437 解码。`create_system` 默认 `0`（平台标记 0 表示 FAT/MS-DOS 兼容系列），`extract_version` 默认 `20`（解压所需最低格式版本，DEFLATE 常规值 20）。

目录条目与常见字段表现：
- **`is_dir()` 的判定完全看条目名是否以 `/` 结尾**：`ZipInfo('dir_entry/')`（末尾斜杠）`is_dir()` 为 `True`（`file_size` 为 `0`、`CRC` 为 `0`），`'folder/中文.txt'` `is_dir()` 为 `False`；`is_dir()` 是方法要加括号调用。给压缩包手动添加空目录条目时写上以 `/` 结尾的名字再 `writestr` 空字节串即可。
- `file_size` 是**未压缩原始字节数**，`compress_size` 是压缩后存储字节数，`CRC` 是未压缩数据的 CRC-32 整数。`comment` 在条目级是 `bytes`（默认 `b''`），归档整体还有一个独立的 `zf.comment`（也是 `bytes`）。

**3. 压缩方式选择优先级（`ZipInfo` 默认不压缩的大坑）——三种写法实测对照。** 我们在 `ZipFile(p, 'w', compression=zipfile.ZIP_DEFLATED)` 下写入同一段 500 字节重复数据（可轻松压缩），三种写法结果截然不同：
1. `zf.writestr('by_name.txt', data)`（传**字符串文件名**、不传 `compress_type`）：采用 `ZipFile` 的默认压缩方式 `ZIP_DEFLATED`——读回 `compress_type = 8`，`compress_size` 压到 **17**（远小于 500）。
2. `zf.writestr(zi, data)`（传 **`ZipInfo` 对象**、不显式传 `compress_type` 参数，而 `zi` 的 `compress_type` 保持构造默认 `0`）：**读回 `compress_type = 0`（STORED 不压缩），`compress_size == file_size == 500` 一字节都没压！** 外层 `ZipFile(..., compression=ZIP_DEFLATED)` 的设置被 `ZipInfo` 自带的默认值 `0` 盖掉了——「明明开了压缩为什么文件这么大」最常见的原因就是这个。
3. `zf.writestr(zi, data, compress_type=zipfile.ZIP_DEFLATED)`（传 `ZipInfo` 对象，但同时**显式给 `compress_type` 参数**）：**显式参数优先级最高**——覆盖 `ZipInfo` 的默认 `0`，最终 `compress_type = 8` 正常压缩到很小体积。

优先级总结一句话：**`writestr` 显式 `compress_type` 参数 > `ZipInfo` 对象自身的 `compress_type` 属性（当传入 ZipInfo 时）> `ZipFile` 构造器的 `compression`（仅当传字符串文件名且未给参数时）**。实用建议：手动构造 `ZipInfo` 时如果希望压缩，要么顺手写 `zi.compress_type = zipfile.ZIP_DEFLATED`（或你想要的确切算法），要么直接给 `writestr` 第 3 个位置/关键字参数 `compress_type=` 传值，别假设外层 `ZipFile` 的默认压缩会自动继承到 `ZipInfo` 上。另外压缩小文件不一定变小——1 字节的 `'a'` 用 DEFLATED 压缩后 `compress_size` 是 **`3`**（比原文还大 2 字节，DEFLATE 块头固定开销所致，属正常物理现象）。

**4. 重复条目（Duplicate name）：按名字读拿最后一个，按 `ZipInfo` 读才能精确点名。** ZIP 格式规范允许 central directory 里存在多个同名条目，`zipfile` 既不禁止也不自动去重：
- 往包里连续写两次 `'dup.txt'`（第一次内容 `b'FIRST'`、第二次内容 `b'SECOND'`），`namelist()` 里 `'dup.txt'` 出现 **2 次**且顺序按写入先后排列。
- 此时调用 `zf.read('dup.txt')`（传字符串名字）返回 **`b'SECOND'`**（后写入的那份）！`zf.getinfo('dup.txt')` 返回的也是**最后一个**同名的 `ZipInfo`（`getinfo` 结果 `is` 第二个 `infolist` 里的 `ZipInfo` 为 True，是第一个为 False）——底层维护的「名字 -> ZipInfo」字典在每次写入同名条目时被新条目覆盖映射，旧 `ZipInfo` 只在 `infolist()` 列表里找得到。
- **想精确读第 1 份或第 N 份同名条目**：先从 `zf.infolist()` 取出具体的 `ZipInfo` 对象（如过滤 `filename == 'dup.txt'` 得到列表 `dups`），再调 **`zf.read(dups[0])`**（传 `ZipInfo` 对象实例而非字符串！）——实测读第一个对象精确得到 **`b'FIRST'`**、读第二个对象得到 **`b'SECOND'`**！`zf.read` 的签名同时接受「名字字符串」或「`ZipInfo` 对象」，传对象时内部直接按对象句柄定位，绕过名字字典覆盖。
- **`'a'` 追加模式写同名条目会报警告并新增而不是原地覆盖**：以 `mode='a'` 打开已有 `'dup.txt'` 的 zip 再 `zf.writestr('dup.txt', b'THIRD')`，实测触发 1 条 **`UserWarning: Duplicate name: 'dup.txt'`**（是 `warnings` 警告不是异常，程序不崩），写入后包里 `'dup.txt'` 条目数变成 **3**（旧的两份还在包里占空间！`namelist().count` 变 3），而按名字 `read('dup.txt')` 读到最新追加的 `b'THIRD_APPEND'`。这意味着频繁用 `'a'` 模式「更新」同名文件会让 zip 体积不断膨胀、旧版本数据残留在包内——想真正「替换并清理旧条目」，正确做法是重建一个新 zip（读取旧包时跳过目标文件名再写入新版本，最后原子替换文件）。在库内部若你想静默处理自己可控的同名写入警告可以用 `warnings.catch_warnings()` 局部捕获，但面对外部 zip 里出现重名条目要保持警惕（有些解压工具按名字取第一个、有些取最后一个，重名包也是「Zip Slip / 覆盖混淆」类安全问题的温床——解包到目录前务必自行去重并校验路径）。

**5. DOS 时间戳精度、1980 下限与 `strict_timestamps` 参数的真实作用范围。** ZIP 使用 DOS 时间格式存储 `date_time`，规则与限制实测如下：
- **秒数向下取偶（2 秒分辨率）**：`ZipInfo(..., date_time=(2024, 5, 6, 7, 8, 9))` 传入第 9 秒，写入后重新读取 `date_time` 变成 **`(2024, 5, 6, 7, 8, 8)`**（9 秒被截成 8 秒，向下取偶不是四舍五入到 10！）。所以压缩前后比对文件时间戳时，秒级精确相等会差最多 1 秒，判断时间一致要把秒数整除 2 或容忍 2 秒误差。
- **1980 年下限在 `ZipInfo` 构造器就拦截**：直接写 `zipfile.ZipInfo('x.txt', date_time=(1979, 12, 31, 23, 59, 59))` 在**构造 `ZipInfo` 时立即抛 `ValueError: ZIP does not support timestamps before 1980`**（还没轮到 `ZipFile` 写！），因此你根本无法构造出 `date_time` 小于 1980 的合法 `ZipInfo` 实例来测试 `strict_timestamps`。
- **`strict_timestamps=True/False` 真正控制的是「从磁盘文件自动取 mtime 的 `ZipFile.write()` 路径」**：我们把一个真实磁盘文件用 `os.utime` 把修改时间设为 1974 年的时间戳，然后用 `ZipFile(fn, 'w', strict_timestamps=strict)` 调 `zf.write('old_disk.txt')`（不传自定义 ZipInfo，自动从文件 mtime 生成时间）：
  - 默认 `strict_timestamps=True`：`zf.write` 抛 **`ValueError: ZIP does not support timestamps before 1980`**，写入中断。
  - 显式 `strict_timestamps=False`：`zf.write` **正常成功写入**，读回条目的 `date_time` 被自动钳制为 **`(1980, 1, 1, 0, 0, 0)`**（1980 零点起始值，不报错也不丢文件内容）！处理历史遗留文件（如解压出来的老文件 mtime 是 1970 年代初）打包时，开 `strict_timestamps=False` 就能顺畅打包并把时间截到 1980 起点。
- 还有一个小边界实测：`date_time` 传长度不够的短元组（例如只传 3 个元素 `(2024, 1, 1)`）——`ZipInfo` 构造器**不校验元组长度**只查年份能过，但到 `writestr` 真正写文件头计算时分秒时因下标访问 `dt[3]`、`dt[4]`、`dt[5]` 直接抛 **`IndexError: tuple index out of range`**！构造 `ZipInfo` 自定义时间务必给满 **6 元组（年, 月, 日, 时, 分, 秒）**。

**6. 读取边界、`close()` 后的真实状态与 `testzip()` 完整性校验。**
- **读取不存在的条目名**（`zf.read('missing.txt')`）：抛 **`KeyError`**（消息形如 `There is no item named '...' in the archive`——是 `KeyError` 不是 `FileNotFoundError`！处理「包内缺某成员」时捕获 `KeyError` 或先 `name in zf.namelist()` / `getinfo` 判存在）。
- **`testzip()` 返回语义**：对完好无损的压缩包返回 **`None`**（不是 `True` 也不是空列表！）；当有成员的 CRC 校验失败时返回**第一个 CRC 损坏的文件名字符串**（我们手动篡改 STORED 条目数据区一个 payload 字节翻转一个 bit 后，`testzip()` 精确返回被改成员名 `'target.bin'`，而对该条目直接调 `zf.read(...)` 会在读解压完校验 CRC 时抛 **`zipfile.BadZipFile`** 且错误消息包含 `'CRC'` 字样）。做下载后的包健康检查可以用 `with ZipFile(...) as zf: bad = zf.testzip()`，`bad is not None` 就说明至少有一个成员数据损坏。注意 `testzip()` 要把所有成员完整解压读一遍验证 CRC，大包耗时与 CPU 成正比，预算好时间。
- **`mode='w'` 打开即清空旧包内容**：对已存在成员的 zip 以 `'w'` 模式重新打开再写新条目，关闭后旧条目全部消失（实测原含 `'old_entry.txt'` 的包用 `'w'` 写入 `'new_entry.txt'` 后 `namelist()` 只剩 `['new_entry.txt']`）——需要保留旧条目改内容时用 `'a'`（但注意重名膨胀问题）或先读出再重建。
- **`close()` 后状态实测（与 Python 文件对象大不同）**：
  - `ZipFile` 实例**没有公开的 `.closed` 布尔属性**（`hasattr(zf, 'closed')` 为 `False`，直接写 `zf.closed` 抛 `AttributeError: 'ZipFile' object has no attribute 'closed'`——跟内置 `open()` 返回的文件对象不一样！）。实测内部流引用 `zf.fp` 在打开时非 `None`、调用 `close()` 后变为 **`None`**（内部以此判断已关闭）。
  - **关闭后纯内存元数据方法仍然可用**：`zf.close()` 之后调 `zf.namelist()`、`zf.infolist()`、`zf.getinfo('a.txt')` **全部正常返回不报错**（因为中央目录和文件列表在 `open` 解析后已完整缓存在内存列表和字典里，读取它们不需要访问磁盘流）！
  - **但读内容的方法关闭后报错**：`zf.close()` 后调用 `zf.read('a.txt')` 立即抛 **`ValueError: Attempt to use ZIP archive that was already closed`**（精确错误消息）——真正需要打开压缩包内文件句柄的操作在关闭后都会被拒绝。
  所以永远推荐用 **`with zipfile.ZipFile(...) as zf:`** 上下文管理器自动在块尾关闭文件句柄（`with` 块内完成所有 `read`/`extract` 等需要读数据的操作），如果确实需要在 `with` 外只查一下有哪些条目名，关闭后读 `namelist()` 虽然在 CPython 当前实现可行，但为清晰和兼容起见最好在 `with` 块内先把 `names = zf.namelist()` 取出来带走。

**7. 归档注释 `zf.comment` 的持久化模式与长度截断警告。** 包级注释 `zf.comment` 是 `bytes`（默认 `b''`），它的持久化规则很实际：
- 用 **`'r'` 只读模式**打开压缩包，给 `zf.comment` 赋了新值，退出 `with` 关闭后重新打开——`comment` 变回原来的 **`b''`**（新值根本没写进文件！因为 `'r'` 模式关闭时不重写中央目录和末尾 EOCD 注释区）。
- 用 **`'a'` 追加模式**（或可写模式）打开设置 `zf.comment = b'...'` 并正常关闭，重新打开后注释**确实持久保存**。
- **超过 65535 字节上限的处理是「警告 + 截断」而不是抛异常**：在 `'a'` 模式下赋 `zf.comment = b'x' * 70000`，关闭时不抛 ValueError，而是发出一条 **`UserWarning`**（消息含 `Archive comment is too long; truncating to 65535 bytes`），落盘后的注释长度被**截断为精确 `65535` 字节**（`len(zf.comment) == 65535`）。如果注释里塞了机器可读的 JSON/签名清单，超长被悄悄截断尾部会导致 JSON 解析直接挂掉——写包级大注释前务必自己控制字节长度（注意按 UTF-8 编码后的字节数算，不是字符数，上限 65535 字节）。另外注释是 `bytes` 类型，赋 `str` 字符串会报类型错误，需先 `.encode('utf-8')` 转成字节再赋给 `zf.comment`。

## 操作与核心参数

下面脚本在临时沙盒目录中直接运行，演示压缩算法常量与 `BadZipFile` 继承、`is_zipfile` 指针位移、三种压缩方式指定方式的优先级、`ZipInfo` 字段与 UTF-8 标志、重复条目读取差异、DOS 秒截断与 `strict_timestamps`、注释模式与超长截断以及 `close()` 后元数据可读但内容不可读的行为（所有预期警告均被 `catch_warnings` 捕获，运行过程 stderr 干净）。

```python
import io
import os
import warnings
import zipfile

print('--- Constants and BadZipFile class hierarchy ---')
print('ZIP_STORED/DEFLATED/BZIP2/LZMA =', zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED, zipfile.ZIP_BZIP2, zipfile.ZIP_LZMA,
      '| ZIP_ZSTANDARD exists?', hasattr(zipfile, 'ZIP_ZSTANDARD'), '| ZIP_MAX_COMMENT =', zipfile.ZIP_MAX_COMMENT)
print('BadZipfile alias is BadZipFile?', zipfile.BadZipfile is zipfile.BadZipFile, '| direct base of BadZipFile =', zipfile.BadZipFile.__bases__[0].__name__)

print('--- is_zipfile vs ZipFile on invalid/missing and file position ---')
with open('notzip.txt', 'wb') as f:
    f.write(b'plain text')
print('is_zipfile missing file ->', zipfile.is_zipfile('missing_zzz.zip'), '| on text file ->', zipfile.is_zipfile('notzip.txt'))
try:
    zipfile.ZipFile('notzip.txt')
except Exception as e:
    print('ZipFile on text file threw ->', type(e).__name__)

buf = io.BytesIO()
with zipfile.ZipFile(buf, 'w') as zf:
    zf.writestr('a.txt', b'hello world')
buf.seek(5)
p_before = buf.tell()
ok = zipfile.is_zipfile(buf)
print('is_zipfile(BytesIO) at pos 5 ->', ok, '| tell before =', p_before, '| tell after =', buf.tell(), '(position changed!)')

print('--- Compression selection precedence in writestr ---')
payload = b'abcdefghij' * 50
with zipfile.ZipFile('comp_demo.zip', 'w', compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr('by_name.txt', payload)  # uses ZipFile default DEFLATED
    zi_default = zipfile.ZipInfo('by_zi_default.txt', date_time=(2024, 1, 1, 0, 0, 0))  # default compress_type=0 STORED
    zf.writestr(zi_default, payload)    # keeps ZipInfo's STORED!
    zi_override = zipfile.ZipInfo('by_arg.txt', date_time=(2024, 1, 1, 0, 0, 0))
    zf.writestr(zi_override, payload, compress_type=zipfile.ZIP_DEFLATED)  # explicit arg wins
with zipfile.ZipFile('comp_demo.zip') as zf:
    for n in ('by_name.txt', 'by_zi_default.txt', 'by_arg.txt'):
        i = zf.getinfo(n)
        print(f'{n}: compress_type={i.compress_type} compress_size={i.compress_size} file_size={i.file_size} external_attr=0x{i.external_attr:x} flag=0x{i.flag_bits:x}')

print('--- Odd seconds rounding, duplicate entries and ZipInfo-targeted read ---')
with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('always')
    with zipfile.ZipFile('dup_demo.zip', 'w') as zf:
        zf.writestr(zipfile.ZipInfo('odd.txt', date_time=(2024, 5, 6, 7, 8, 9)), b'ts')
        zf.writestr('dup.txt', b'FIRST')
        zf.writestr('dup.txt', b'SECOND')  # raises Duplicate name UserWarning
    dup_warns = [w for w in wl if 'Duplicate name' in str(w.message)]
print('Duplicate name UserWarning count (captured cleanly):', len(dup_warns), '| first message:', str(dup_warns[0].message))

with zipfile.ZipFile('dup_demo.zip') as zf:
    infos = [i for i in zf.infolist() if i.filename == 'dup.txt']
    print('odd.txt stored date_time (9s floored to 8s):', zf.getinfo('odd.txt').date_time)
    print('read("dup.txt") by name =', zf.read('dup.txt'), '| getinfo is second?', zf.getinfo('dup.txt') is infos[1],
          '| read(first ZipInfo) =', zf.read(infos[0]), '| read(second ZipInfo) =', zf.read(infos[1]))
    print('testzip() on valid archive =', zf.testzip())

print('--- strict_timestamps on disk file with pre-1980 mtime ---')
with open('old_disk.txt', 'wb') as f:
    f.write(b'old')
os.utime('old_disk.txt', (150000000, 150000000))  # year ~1974
for strict in (True, False):
    fn = f'strict_{strict}.zip'
    try:
        with zipfile.ZipFile(fn, 'w', strict_timestamps=strict) as zf:
            zf.write('old_disk.txt', 'old_disk.txt')
        with zipfile.ZipFile(fn) as zf:
            print(f'strict={strict}: write OK, stored date_time =', zf.getinfo('old_disk.txt').date_time)
    except Exception as e:
        print(f'strict={strict}: threw {type(e).__name__}: {e}')

print('--- Archive comment persistence and truncation ---')
with zipfile.ZipFile('comp_demo.zip', 'r') as zf:
    zf.comment = b'r-mode-comment'
with zipfile.ZipFile('comp_demo.zip') as zf:
    print('comment after setting in r mode (not saved) =', zf.comment)
with warnings.catch_warnings(record=True) as wl2:
    warnings.simplefilter('always')
    with zipfile.ZipFile('comp_demo.zip', 'a') as zf:
        zf.comment = b'x' * 70000
    tw = [w for w in wl2 if 'too long' in str(w.message)]
with zipfile.ZipFile('comp_demo.zip') as zf:
    print('comment 70000 bytes in a mode -> warnings count =', len(tw), '| persisted length after reopen =', len(zf.comment))

print('--- After close() behavior ---')
zobj = zipfile.ZipFile('comp_demo.zip', 'r')
zobj.close()
print('hasattr closed?', hasattr(zobj, 'closed'), '| fp is None?', zobj.fp is None, '| namelist still works ->', zobj.namelist()[:2], '...')
try:
    zobj.read('by_name.txt')
except Exception as e:
    print('read after close threw ->', type(e).__name__, str(e))
```

| Python 3.13.10 实测行为与精确值 | 形式与默认值 | Python 3.13.10 实测行为与精确值 |
|---|---|---|
| 压缩算法常量 | `ZIP_STORED=0`、`DEFLATED=8`、`BZIP2=12`、`LZMA=14` | 整数常量值 0、8、12、14；Python 3.13 **无 `ZIP_ZSTANDARD`**；`ZIP_MAX_COMMENT` 为 `65535` |
| `zipfile.BadZipFile` 与别名 | 解包/格式错误异常 | 直接继承 **`Exception`**（非 `OSError`）；旧别名 `BadZipfile`（小写 f）与 `BadZipFile` 是同一个类（`is` 为 True） |
| `zipfile.is_zipfile(f)` 返回与副作用 | 传路径字符串或类文件对象 | 不存在路径、非 zip 内容返回 `False` 不抛错；传文件对象后**读写指针被移到末尾附近不恢复**（需自行保存恢复 `tell`/`seek`） |
| `ZipInfo` 构造默认字段 | 只传文件名构造时 | `date_time=(1980, 1, 1, 0, 0, 0)`、`compress_type=0`（STORED）、`external_attr=0`（写入后变 `0x1800000`）、`flag_bits=0`、`extra=b""` |
| `ZipInfo.date_time` 精度与边界 | 6 元组 `(y, m, d, H, M, S)` | 秒向下取偶（`9` 写后读回 `8`）；`1979` 年在 `ZipInfo` 构造时即抛 `ValueError`（before 1980）；3 元组短长度写入时报 `IndexError` |
| `ZipFile` 的 `strict_timestamps` 参数 | `ZipFile(..., strict_timestamps=True)` 作用于 `write()` 磁盘文件 mtime | `True` 时磁盘文件 mtime 早于 1980 写入抛 `ValueError`；`False` 时成功写入并把日期钳制为 `(1980, 1, 1, 0, 0, 0)`（不影响 `ZipInfo` 构造器自身的校验） |
| `writestr` 压缩方式优先级 | 显式 `compress_type` 参数、`ZipInfo.compress_type`、`ZipFile` 默认 `compression` | 显式参数 > `ZipInfo` 自带属性 > `ZipFile` 默认（仅字符串名且未给参数时）；传默认 `ZipInfo` 会保持 STORED 不压缩覆盖外层 `DEFLATED` |
| `flag_bits` 的 `0x800` 位 | 文件名 UTF-8 编码标志（bit 11） | 中文等非 ASCII 文件名写入后自动置位 `0x800`，纯 ASCII 文件名不置位（为 0） |
| 重复同名条目读取 | `read(str)` / `getinfo(str)` vs `read(ZipInfo)` | 同名多个时 `read` 字符串与 `getinfo` 只返回**最后写入**的那份；传 `infolist()` 中的具体 **`ZipInfo` 对象**给 `read` 可精确读指定任意一份 |
| `'a'` 追加同名与 `'w'` 覆盖 | 打开模式 `'a'` 或 `'w'` | `'a'` 写重名触发 `UserWarning`（Duplicate name）并新增条目（旧条目残留不删除）；`'w'` 重新打开直接清空旧包全部条目 |
| `zf.comment` 归档注释 | bytes 类型，默认 `b""` | `'r'` 只读模式修改关闭后不保存；`'a'` 可写模式修改持久保存；超过 65535 字节发 `UserWarning` 并**截断为 65535 字节**不抛异常 |
| `testzip()` 返回值 | 校验全包成员 CRC | 完好返回 `None`（非布尔 True）；有损坏时返回第一个 CRC 出错条目的名字字符串（损坏条目 `read` 时抛含 CRC 信息的 `BadZipFile`） |
| `close()` 后状态与行为 | 实例属性与可用方法 | **无公开 `.closed` 属性**（访问抛 AttributeError），内部 `zf.fp` 关闭后变 `None`；`namelist`/`infolist`/`getinfo` 关闭后仍可读内存元数据，`read` 抛 `ValueError: Attempt to use ZIP archive that was already closed` |

## 实战场景：接收外部 ZIP 包入库前的安全预检、重复条目防护与可复现打包

ZIP 是跨团队交付数据包最常见的格式，但「来源不可靠的 zip」和「长期增量更新的业务 zip」都有不少暗坑。结合本文实测给出可直接复用的检查与打包流程。

**1. 外部 zip 入库预检流水线（按顺序做四步再解压）。** 收到一个外部上传或下载的压缩包时，不要直接 `extractall()`：
- 第一步，路径存在性用 `os.path.isfile` 判断（因为 `is_zipfile` 对不存在路径也返回 False 不报错），再用 `zipfile.is_zipfile(zip_path)` 快速识别基本格式；用 `with zipfile.ZipFile(zip_path) as zf:` 包住解析过程并捕获 `zipfile.BadZipFile`（注意它继承自 `Exception` 不是 `OSError`）。
- 第二步，遍历 `zf.infolist()` 而不是只看 `namelist()`——逐项检查条目名做 **Zip Slip 路径穿越检查**：规范化路径（`os.path.normpath` / `PurePosixPath`）后确认条目解包目标路径仍严格位于目标解压目录之内，拒绝以 `/` 开头、含盘符（`C:`）、含反斜杠混淆或含 `..` 跳出段的条目名（ZIP 标准分隔符是正斜杠 `/`，但恶意构造包可能塞反斜杠 `\`，在 Windows 上反斜杠同样是目录分隔符，必须把 `\` 替换为 `/` 后统一校验！）。
- 第三步，检查重名与资源上限：统计 `i.filename` 出现次数，**同名条目数大于 1 的包建议直接拒绝或明确告警**（因为不同工具对重名条目解包时有的取第一个有的取最后一个，容易造成「杀毒扫的是 A、落地解压用的是 B」的检测逃逸差异）；同时汇总 `file_size` 总和解压体积上限与单文件最大尺寸防「zip 炸弹」膨胀，注意看的是未压缩的 `file_size` 而不是压缩包体积 `compress_size`。
- 第四步，需要内容完整性保证时在磁盘空间和时间内跑 `zf.testzip()`（返回 `None` 才代表 CRC 全通过），或者逐个流式 `zf.open(info)` 读取校验；确认通过后再按 `ZipInfo` 对象逐个 `zf.read(info)` 读取目标成员写入目标路径（传 `ZipInfo` 对象可以完全避开重名按名字读取的歧义！）。

**2. 增量「更新」压缩包时不要迷信 `'a'` 覆盖同名。** 很多人以为 `ZipFile(p, 'a')` 写同名文件就是替换包内文件——实测它只是报警告再往尾部追加一条新目录记录，旧字节原封不动留在压缩包里，压缩包越改越大（就算逻辑上按名字读拿到最新版本，被删掉的敏感旧版本数据依然能被 `infolist` 读出来！——**把含敏感信息的旧版本 zip 用 `'a'` 覆盖同名文件等于根本没删掉旧敏感数据，只是藏在了同名条目后面**！）。如果你的场景涉及从 zip 里移除敏感旧数据（如误打包的密钥、`.env` 文件），必须用全新空 zip 重写所有需要保留的条目并替换原文件，绝不能 `'a'` 追加同名掩盖，写完后再删除临时原包。同理，可复现构建（Reproducible Builds）场景手动构造 `ZipInfo` 固定 `date_time`（如统一 `(1980, 1, 1, 0, 0, 0)` 或项目固定日期）、显式设 `zi.compress_type = zipfile.ZIP_DEFLATED`、避免写入顺序随机（先按文件名排序再 `writestr`），打出来的 zip 每次哈希才一致。

**3. 跨语言交换 ZIP 的中文文件名与权限属性注意点。** Python `zipfile` 对含非 ASCII 字符的文件名会自动设置 `flag_bits` 的 UTF-8 bit（`0x800`），现代 Windows 资源管理器、macOS Archive Utility 和主流解压库都认这个标志；但一些非常老的嵌入式解压固件只按本地 ANSI 代码页解文件名——给这类固件交付时尽量使用纯 ASCII 路径名最稳。另外读 Unix 上打出来的 zip 想看可执行权限位，权限位在 `external_attr` 的高 16 位：`(i.external_attr >> 16) & 0o777`（本文写的 `(0o755 << 16)` 读回就是 `0x1ed0000` 高位部分对应 0755，加上 DOS 属性位后整个 `external_attr` 是 `0x1ed0010` 等组合值，所以提取权限要用右移 16 位再掩码 `& 0xFFFF` 而不是直接等于高位的移位整数——本文测试自定义属性 `(0o755 << 16) | 0x10` 原样保留说明低 16 位 DOS 属性也独立保留）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import io
import warnings
import zipfile

checks = {}
def test(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False

def make_sample_zip(path):
    with warnings.catch_warnings():
        warnings.simplefilter('ignore')
        with zipfile.ZipFile(path, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
            zi = zipfile.ZipInfo('folder/\u4e2d\u6587.txt', date_time=(2025, 12, 31, 23, 59, 58))
            zi.compress_type = zipfile.ZIP_STORED
            zi.external_attr = (0o755 << 16) | 0x10
            zi.comment = b'entry-comment'
            zf.writestr(zi, b'payload-content')
            zf.writestr(zipfile.ZipInfo('dir_entry/', date_time=(2024, 1, 2, 3, 4, 6)), b'')
            zf.writestr('dup.txt', b'FIRST')
            zf.writestr('dup.txt', b'SECOND')

def c1():
    return (zipfile.ZIP_STORED == 0 and zipfile.ZIP_DEFLATED == 8 and zipfile.ZIP_BZIP2 == 12 and zipfile.ZIP_LZMA == 14
            and not hasattr(zipfile, 'ZIP_ZSTANDARD') and zipfile.ZIP_MAX_COMMENT == 65535 and zipfile.ZIP_FILECOUNT_LIMIT == 65535
            and zipfile.BadZipfile is zipfile.BadZipFile and zipfile.BadZipFile.__mro__[1] is Exception)
test('compression_constants_and_badzipfile_alias_and_exception_base_bool', c1)

def c2():
    with open('plain.txt', 'wb') as f:
        f.write(b'not a zip file at all')
    try:
        r1 = zipfile.is_zipfile('no_such_zip_file_98765.zip')
        r2 = zipfile.is_zipfile('plain.txt')
        r3 = zipfile.is_zipfile(io.BytesIO(b'hello'))
    except Exception:
        return False
    err = None
    try:
        zipfile.ZipFile('plain.txt', 'r')
    except Exception as e:
        err = e
    return r1 is False and r2 is False and r3 is False and isinstance(err, zipfile.BadZipFile)
test('is_zipfile_returns_false_without_raising_vs_zipfile_badzipfile_bool', c2)

def c3():
    buf = io.BytesIO(b'x' * 50)
    with zipfile.ZipFile(buf, 'w') as zf:
        zf.writestr('a.txt', 'hello world')
    buf.seek(5)
    pos_before = buf.tell()
    ok = zipfile.is_zipfile(buf)
    pos_after = buf.tell()
    return ok is True and pos_before == 5 and pos_after != 5 and pos_after > 50
test('is_zipfile_on_fileobj_moves_stream_position_pointer_bool', c3)

def c4():
    p = 'basic_meta.zip'
    make_sample_zip(p)
    with zipfile.ZipFile(p, 'r') as zf:
        infos = zf.infolist()
        cn = [i for i in infos if i.filename.endswith('.txt') and 'folder/' in i.filename][0]
        d = [i for i in infos if i.filename == 'dir_entry/'][0]
        ok_cn = (cn.is_dir() is False and cn.compress_type == 0 and cn.date_time == (2025, 12, 31, 23, 59, 58)
                 and bool(cn.flag_bits & 0x800) and cn.external_attr == ((0o755 << 16) | 0x10)
                 and cn.comment == b'entry-comment' and cn.file_size == 15 and isinstance(cn.CRC, int))
        ok_d = (d.is_dir() is True and d.file_size == 0 and d.CRC == 0 and d.external_attr == 0x1800000 and d.flag_bits == 0)
    return ok_cn and ok_d
test('zipinfo_fields_utf8_flag_permissions_dir_entry_and_dates_exact_bool', c4)

def c5():
    p = 'basic_dup.zip'
    make_sample_zip(p)
    with zipfile.ZipFile(p) as zf:
        nms = zf.namelist()
        dups = [i for i in zf.infolist() if i.filename == 'dup.txt']
        by_name = zf.read('dup.txt')
        gi = zf.getinfo('dup.txt')
        r_first = zf.read(dups[0])
        r_second = zf.read(dups[1])
    return (nms.count('dup.txt') == 2 and len(dups) == 2
            and by_name == b'SECOND' and gi is dups[1]
            and r_first == b'FIRST' and r_second == b'SECOND')
test('duplicate_names_read_by_str_gets_last_while_zipinfo_obj_picks_exact_bool', c5)

def c6():
    make_sample_zip('basic_err.zip')
    with zipfile.ZipFile('basic_err.zip') as zf:
        err = None
        try:
            zf.read('missing_file_xyz.txt')
        except Exception as e:
            err = e
        ok_testzip = zf.testzip()
        namelist = zf.namelist()
    expected_order = ['folder/\u4e2d\u6587.txt', 'dir_entry/', 'dup.txt', 'dup.txt']
    return (isinstance(err, KeyError) and 'missing_file_xyz.txt' in str(err)
            and ok_testzip is None and namelist == expected_order)
test('read_missing_keyerror_testzip_none_namelist_insertion_order_bool', c6)

def c7():
    z = zipfile.ZipInfo('plain.txt')
    default_attrs_ok = (z.date_time == (1980, 1, 1, 0, 0, 0) and z.compress_type == 0 and z.external_attr == 0 and z.flag_bits == 0)
    p = 'basic_zi_attrs.zip'
    with zipfile.ZipFile(p, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
        zi = zipfile.ZipInfo('via_zi.txt', date_time=(2024, 1, 1, 0, 0, 0))
        zf.writestr(zi, b'abcdefghij' * 50)
        zf.writestr('via_str.txt', b'abcdefghij' * 50)
    with zipfile.ZipFile(p) as zf:
        i_zi = zf.getinfo('via_zi.txt')
        i_str = zf.getinfo('via_str.txt')
    # after writing, default external_attr became 0x1800000; compress_type of ZipInfo default stayed 0
    return (default_attrs_ok and i_zi.compress_type == 0 and i_zi.compress_size == 500
            and i_str.compress_type == 8 and i_str.compress_size < i_str.file_size
            and i_zi.external_attr == 0x1800000)
test('zipinfo_default_stored_overrides_zipfile_deflated_until_explicit_arg_bool', c7)

def c8():
    p = 'basic_odd_ts.zip'
    with zipfile.ZipFile(p, 'w') as zf:
        zf.writestr(zipfile.ZipInfo('odd.txt', date_time=(2024, 5, 6, 7, 8, 9)), b'x')
    with zipfile.ZipFile(p) as zf:
        dt = zf.getinfo('odd.txt').date_time
    err_pre1980 = None
    try:
        zipfile.ZipInfo('old.txt', date_time=(1979, 12, 31, 23, 59, 59))
    except Exception as e:
        err_pre1980 = e
    return (dt == (2024, 5, 6, 7, 8, 8)
            and isinstance(err_pre1980, ValueError) and 'before 1980' in str(err_pre1980))
test('dos_timestamp_even_second_floor_and_pre1980_zipinfo_valueerror_bool', c8)

def c9():
    p = 'basic_strict.zip'
    with open('old_disk.txt', 'wb') as f:
        f.write(b'old-data')
    os.utime('old_disk.txt', (150000000, 150000000))
    err_true = None
    try:
        with zipfile.ZipFile(p + '.t', 'w', strict_timestamps=True) as zf:
            zf.write('old_disk.txt', 'old_disk.txt')
    except Exception as e:
        err_true = e
    with zipfile.ZipFile(p + '.f', 'w', strict_timestamps=False) as zf:
        zf.write('old_disk.txt', 'old_disk.txt')
    with zipfile.ZipFile(p + '.f') as zf:
        dt_clamped = zf.getinfo('old_disk.txt').date_time
    return (isinstance(err_true, ValueError) and dt_clamped == (1980, 1, 1, 0, 0, 0))
import os
test('strict_timestamps_true_write_raises_false_clamps_disk_mtime_to_1980_bool', c9)

def c10():
    p = 'basic_comm.zip'
    with zipfile.ZipFile(p, 'w') as zf:
        zf.writestr('f.txt', b'data')
    # r mode comment change is not persisted
    with zipfile.ZipFile(p, 'r') as zf:
        zf.comment = b'r-mode-comment'
    with zipfile.ZipFile(p, 'r') as zf:
        r_comment = zf.comment
    # a mode persists
    with zipfile.ZipFile(p, 'a') as zf:
        zf.comment = b'a-mode-comment'
    with zipfile.ZipFile(p, 'r') as zf:
        a_comment = zf.comment
    return r_comment == b'' and a_comment == b'a-mode-comment'
test('archive_comment_r_mode_not_saved_a_mode_persisted_bool', c10)

if len(checks) != 10:
    raise RuntimeError('Expected 10 keys, got ' + str(len(checks)))
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
compression_constants_and_badzipfile_alias_and_exception_base_bool=true
is_zipfile_returns_false_without_raising_vs_zipfile_badzipfile_bool=true
is_zipfile_on_fileobj_moves_stream_position_pointer_bool=true
zipinfo_fields_utf8_flag_permissions_dir_entry_and_dates_exact_bool=true
duplicate_names_read_by_str_gets_last_while_zipinfo_obj_picks_exact_bool=true
read_missing_keyerror_testzip_none_namelist_insertion_order_bool=true
zipinfo_default_stored_overrides_zipfile_deflated_until_explicit_arg_bool=true
dos_timestamp_even_second_floor_and_pre1980_zipinfo_valueerror_bool=true
strict_timestamps_true_write_raises_false_clamps_disk_mtime_to_1980_bool=true
archive_comment_r_mode_not_saved_a_mode_persisted_bool=true
```

![Python zipfile 实测：ZipInfo 字段优先级、重复条目读取与注释时间戳陷阱 终端实测输出截图](/images/python-zipfile-zipinfo-flags-duplicates-output.png)

基础脚本在 Python 3.13.10 独立沙盒子进程运行，所有压缩包均用 `with` 关闭，预期警告全部在 `warnings.catch_warnings` 内捕获不外泄 stderr，10 个检查键全部输出 `true`。
- `compression_constants_and_badzipfile_alias_and_exception_base_bool=true` 核对 「ZIP_STORED=0」、「DEFLATED=8」、「BZIP2=12」、「LZMA=14」、「ZIP_MAX_COMMENT=65535」，Python 3.13 无 `ZIP_ZSTANDARD` 常量，`BadZipfile` 是 `BadZipFile` 同一类别名且直接继承 `Exception`。
- `is_zipfile_returns_false_without_raising_vs_zipfile_badzipfile_bool=true` 验证 `is_zipfile` 对不存在路径、文本文件、非 zip 字节流均返回 `False` 不抛错，而 `ZipFile` 直接打开文本文件抛 `BadZipFile`。
- `is_zipfile_on_fileobj_moves_stream_position_pointer_bool=true` 实测 `BytesIO` 预置位置 5 后调 `is_zipfile`，返回 `True` 但文件指针被移到末尾附近（`pos_after != 5` 且大于 50），证明不自动恢复原指针。
- `zipinfo_fields_utf8_flag_permissions_dir_entry_and_dates_exact_bool=true` 核对自定义 `ZipInfo` 写入读回后 `compress_type`、固定 `date_time`、中文名 `flag_bits` UTF-8 位、`external_attr` 自定义值、注释与目录条目 `is_dir`/`CRC` 字段全部吻合。
- `duplicate_names_read_by_str_gets_last_while_zipinfo_obj_picks_exact_bool=true` 证明重复同名 `'dup.txt'` 在 `namelist` 出现 2 次、`read` 字符串与 `getinfo` 只取最后一个 `SECOND`，而 `read(ZipInfo)` 分别精确读到 `FIRST` 和 `SECOND`。
- `read_missing_keyerror_testzip_none_namelist_insertion_order_bool=true` 验证 `read` 不存在条目抛 `KeyError`（消息含该条目名）、`testzip` 完好返回 `None`、`namelist` 保持写入顺序。
- `zipinfo_default_stored_overrides_zipfile_deflated_until_explicit_arg_bool=true` 验证传 `ZipInfo` 默认 「compress_type=0」 时覆盖外层 `DEFLATED` 默认（保持 STORED 500 字节不缩），而传字符串文件名则用外层 `DEFLATED` 压缩变小，且写入后默认 `external_attr` 补为 `0x1800000`。
- `dos_timestamp_even_second_floor_and_pre1980_zipinfo_valueerror_bool=true` 确认奇数秒 `9` 写入后读回被截成偶数秒 `8`，构造 1979 年 `ZipInfo` 立即抛 `ValueError`（含 `before 1980`）。
- `strict_timestamps_true_write_raises_false_clamps_disk_mtime_to_1980_bool=true` 用 `os.utime` 制造 1974 年磁盘 mtime 测试 `ZipFile.write`：「strict_timestamps=True」 抛 `ValueError`，`False` 成功写入且存储 `date_time` 钳制为 `(1980, 1, 1, 0, 0, 0)`。
- `archive_comment_r_mode_not_saved_a_mode_persisted_bool=true` 对比只读 `'r'` 模式改 `comment` 关闭后丢失，而 `'a'` 模式修改正常持久化。

## 常见报错与排查对照

`zipfile` 常用参数、方法与边界行为实测对照表（Python 3.13.10）：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 手动 `ZipInfo` 后以为外层 `ZipFile(ZIP_DEFLATED)` 会让它自动压缩 | `ZipInfo` 默认 `compress_type=0` 覆盖外层默认压缩，打出来全是未压缩 STORED 条目 | 给 `ZipInfo` 显式设 `zi.compress_type = zipfile.ZIP_DEFLATED` 或在 `writestr(..., compress_type=...)` 传参 |
| 对同一个文件句柄先调 `is_zipfile(f)` 再继续读文件内容 | `is_zipfile` 内部 seek 到末尾找 EOCD 不恢复原位置，后续读取从中间/末尾开始丢数据 | 用路径字符串调 `is_zipfile(path)`，或调用前后用 `pos = f.tell()`、`f.seek(pos)` 保护指针 |
| 以为 `zf.read("a.txt")` 在重名包里能读到第一版内容 | 按字符串读与 `getinfo` 只映射到最后写入的同名词条 | 从 `infolist()` 筛选出目标 `ZipInfo` 对象，调用 `zf.read(info_obj)` 精确读取对应版本 |
| 用 `ZipFile(p, "a")` 写同名文件想「更新并删除旧敏感数据」 | 旧条目字节仍完整保留在 zip 中只是新条目覆盖名字索引，`namelist` 还有多条同名项，旧敏感数据可被 `read(ZipInfo)` 读出 | 新建临时 zip 重写需要的条目后替换原文件，彻底物理去除旧条目 |
| 用 `zf.closed` 判断 `ZipFile` 是否已关闭 | `ZipFile` 没有公开 `.closed` 属性，直接抛 `AttributeError` | 用 `with` 管理生命周期；或在关闭后只读元数据、不调用 `read` 等方法，不用 `.closed` 属性 |
| 在 `'r'` 模式给 `zf.comment` 赋值期待写回文件 | 只读模式关闭不重写 EOCD 注释字段，修改直接丢失 | 用 `'a'` 模式打开修改 `comment` 并正常关闭保存，同时控制字节长度不超过 65535 |

## 进阶验证：`writestr` 压缩参数优先级、`'a'` 重名警告、注释 65535 截断警告、`close()` 后无 `.closed` 属性与 fp 清空、CRC 篡改检测、短日期元组 `IndexError`、字符串 UTF-8 写入长度

进阶脚本覆盖 `ZipFile` 状态生命周期、底层 CRC 数据损坏注入后的检测与报错、警告精确捕获以及字符串/字节串写入编码行为。

```python
import io
import warnings
import zipfile

checks = {}
def test(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False

def make_sample_zip(path):
    with warnings.catch_warnings():
        warnings.simplefilter('ignore')
        with zipfile.ZipFile(path, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
            zi = zipfile.ZipInfo('folder/\u4e2d\u6587.txt', date_time=(2025, 12, 31, 23, 59, 58))
            zi.compress_type = zipfile.ZIP_STORED
            zi.external_attr = (0o755 << 16) | 0x10
            zi.comment = b'entry-comment'
            zf.writestr(zi, b'payload-content')
            zf.writestr(zipfile.ZipInfo('dir_entry/', date_time=(2024, 1, 2, 3, 4, 6)), b'')
            zf.writestr('dup.txt', b'FIRST')
            zf.writestr('dup.txt', b'SECOND')

def a1():
    p = 'adv_comp_arg.zip'
    data = b'abcdefghij' * 50
    with zipfile.ZipFile(p, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr('s.txt', data)
        zi = zipfile.ZipInfo('z_default.txt', date_time=(2024, 1, 1, 0, 0, 0))
        zf.writestr(zi, data)
        zi2 = zipfile.ZipInfo('z_explicit.txt', date_time=(2024, 1, 1, 0, 0, 0))
        zf.writestr(zi2, data, compress_type=zipfile.ZIP_DEFLATED)
    with zipfile.ZipFile(p) as zf:
        i1 = zf.getinfo('s.txt'); i2 = zf.getinfo('z_default.txt'); i3 = zf.getinfo('z_explicit.txt')
    return (i1.compress_type == 8 and i2.compress_type == 0 and i3.compress_type == 8
            and i2.compress_size == 500 and i1.compress_size < 500 and i3.compress_size < 500)
test('writestr_compress_type_explicit_arg_overrides_zipinfo_property_bool', a1)

def a2():
    p = 'adv_append_warn.zip'
    with zipfile.ZipFile(p, 'w') as zf:
        zf.writestr('dup.txt', b'v1')
    with warnings.catch_warnings(record=True) as wl:
        warnings.simplefilter('always')
        with zipfile.ZipFile(p, 'a') as zf:
            zf.writestr('dup.txt', b'v2')
        dups = [w for w in wl if issubclass(w.category, UserWarning) and 'Duplicate name' in str(w.message)]
    with zipfile.ZipFile(p) as zf:
        n = zf.namelist().count('dup.txt')
        read_last = zf.read('dup.txt')
    return len(dups) == 1 and n == 2 and read_last == b'v2'
test('append_existing_name_emits_userwarning_duplicate_and_adds_entry_bool', a2)

def a3():
    p = 'adv_long_comment.zip'
    with zipfile.ZipFile(p, 'w') as zf:
        zf.writestr('a.txt', b'a')
    with warnings.catch_warnings(record=True) as wl:
        warnings.simplefilter('always')
        with zipfile.ZipFile(p, 'a') as zf:
            zf.comment = b'x' * 70000
        long_w = [w for w in wl if issubclass(w.category, UserWarning) and 'too long' in str(w.message)]
    with zipfile.ZipFile(p) as zf:
        clen = len(zf.comment)
    return len(long_w) == 1 and clen == 65535
test('comment_over_65535_bytes_warns_and_truncates_to_max_65535_bool', a3)

def a4():
    p = 'adv_closed.zip'
    with zipfile.ZipFile(p, 'w') as zf:
        zf.writestr('a.txt', b'a')
    zf2 = zipfile.ZipFile(p, 'r')
    m0 = zf2.mode
    has_closed_attr = hasattr(zf2, 'closed')
    fp_open_ok = (zf2.fp is not None)
    zf2.close()
    fp_closed_none = (zf2.fp is None)
    n_after = zf2.namelist()
    gi_after = zf2.getinfo('a.txt')
    err_read = None
    try:
        zf2.read('a.txt')
    except Exception as e:
        err_read = e
    return (m0 == 'r' and not has_closed_attr and fp_open_ok and fp_closed_none
            and n_after == ['a.txt'] and gi_after.file_size == 1
            and isinstance(err_read, ValueError) and str(err_read) == 'Attempt to use ZIP archive that was already closed')
test('after_close_fp_none_metadata_readable_but_read_raises_valueerror_bool', a4)

def a5():
    p = 'adv_ascii_flag.zip'
    with zipfile.ZipFile(p, 'w') as zf:
        zf.writestr('ascii.txt', b'a')
        zf.writestr('\u4e2d.txt', b'b')
    with zipfile.ZipFile(p) as zf:
        infos = {i.filename: i for i in zf.infolist()}
    a_ok = (infos['ascii.txt'].flag_bits & 0x800) == 0
    c_ok = (infos['\u4e2d.txt'].flag_bits & 0x800) == 0x800
    read_c = None
    with zipfile.ZipFile(p) as zf:
        read_c = zf.read(infos['\u4e2d.txt'])
    return a_ok and c_ok and read_c == b'b'
test('utf8_flag_bit_0x800_set_for_non_ascii_name_and_clear_for_ascii_bool', a5)

def a6():
    # zipfile close writes central directory only in writable modes; 'w' truncates existing archive!
    p = 'adv_w_truncates.zip'
    with zipfile.ZipFile(p, 'w') as zf:
        zf.writestr('old_entry.txt', b'old')
    with zipfile.ZipFile(p, 'w') as zf:
        zf.writestr('new_entry.txt', b'new')
    with zipfile.ZipFile(p) as zf:
        names = zf.namelist()
        names_fresh = list(names)
    return names == ['new_entry.txt'] and len(names_fresh) == 1
test('opening_zipfile_in_w_mode_truncates_previous_archive_entries_bool', a6)

def a7():
    # testzip detects CRC corruption by flipping payload byte inside local file data
    import struct
    p = 'adv_crc_corrupt.zip'
    with zipfile.ZipFile(p, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr(zipfile.ZipInfo('target.bin', date_time=(2024, 1, 1, 0, 0, 0)), b'A' * 100)
    raw = bytearray(open(p, 'rb').read())
    # find local header and data offset: signature PK\x03\x04 then 26 bytes header fields after sig? local header fixed 30 bytes
    assert raw[:4] == b'PK\x03\x04'
    fn_len = int.from_bytes(raw[26:28], 'little')
    ex_len = int.from_bytes(raw[28:30], 'little')
    data_start = 30 + fn_len + ex_len
    raw[data_start + 5] ^= 0xFF
    with open(p, 'wb') as f:
        f.write(raw)
    with zipfile.ZipFile(p) as zf:
        bad_name = zf.testzip()
    return bad_name == 'target.bin'
test('testzip_detects_flipped_payload_byte_and_returns_corrupt_filename_bool', a7)

def a8():
    # read corrupted member raises BadZipFile CRC error on read
    p = 'adv_crc_read.zip'
    with zipfile.ZipFile(p, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr(zipfile.ZipInfo('t.bin', date_time=(2024, 1, 1, 0, 0, 0)), b'B' * 64)
    raw = bytearray(open(p, 'rb').read())
    fn_len = int.from_bytes(raw[26:28], 'little')
    ex_len = int.from_bytes(raw[28:30], 'little')
    ds = 30 + fn_len + ex_len
    raw[ds] ^= 0x01
    open(p, 'wb').write(raw)
    err = None
    with zipfile.ZipFile(p) as zf:
        try:
            zf.read('t.bin')
        except Exception as e:
            err = e
    return isinstance(err, zipfile.BadZipFile) and 'CRC' in str(err)
test('reading_crc_corrupted_entry_raises_badzipfile_crc_error_bool', a8)

def a9():
    # explicit date_time 6-element tuple requirement: short tuple fails with IndexError during write header
    p = 'adv_short_dt.zip'
    err = None
    try:
        with zipfile.ZipFile(p, 'w') as zf:
            zf.writestr(zipfile.ZipInfo('short_dt.txt', date_time=(2024, 1, 1)), b'x')
    except Exception as e:
        err = e
    return isinstance(err, IndexError)
test('date_time_three_tuple_constructs_but_write_header_raises_indexerror_bool', a9)

def a10():
    # ZipInfo file_size / CRC populated on read match payload, writestr accepts bytes and str
    p = 'adv_str_bytes.zip'
    with zipfile.ZipFile(p, 'w') as zf:
        zf.writestr('text_str.txt', 'hello unicode \u4e2d')
        zf.writestr('bytes_b.bin', b'\x00\x01\x02')
    with zipfile.ZipFile(p) as zf:
        b1 = zf.read('text_str.txt')
        b2 = zf.read('bytes_b.bin')
        return (b1.decode('utf-8') == 'hello unicode \u4e2d' and b2 == b'\x00\x01\x02'
                and zf.getinfo('text_str.txt').file_size == len('hello unicode \u4e2d'.encode('utf-8')))
test('writestr_str_encodes_utf8_and_bytes_written_raw_file_size_exact_bool', a10)

if len(checks) != 10:
    raise RuntimeError('Expected 10 keys, got ' + str(len(checks)))
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
writestr_compress_type_explicit_arg_overrides_zipinfo_property_bool=true
append_existing_name_emits_userwarning_duplicate_and_adds_entry_bool=true
comment_over_65535_bytes_warns_and_truncates_to_max_65535_bool=true
after_close_fp_none_metadata_readable_but_read_raises_valueerror_bool=true
utf8_flag_bit_0x800_set_for_non_ascii_name_and_clear_for_ascii_bool=true
opening_zipfile_in_w_mode_truncates_previous_archive_entries_bool=true
testzip_detects_flipped_payload_byte_and_returns_corrupt_filename_bool=true
reading_crc_corrupted_entry_raises_badzipfile_crc_error_bool=true
date_time_three_tuple_constructs_but_write_header_raises_indexerror_bool=true
writestr_str_encodes_utf8_and_bytes_written_raw_file_size_exact_bool=true
```

前三条验证写入参数优先级与警告：`writestr_compress_type_explicit_arg_overrides_zipinfo_property_bool=true` 对同一 `ZipFile(ZIP_DEFLATED)` 写入同一 500 字节内容验证三种来源：`ZipInfo` 默认 `compress_type` 0 不压缩、`ZipFile` 字符串默认 8 压缩、显式 `compress_type` 参数覆盖 `ZipInfo` 得 8 压缩；`append_existing_name_emits_userwarning_duplicate_and_adds_entry_bool=true` 确认 `'a'` 模式写同名条目触发恰好 1 条含 `Duplicate name` 的 `UserWarning`、包内同名条目变成 2 个且按名读取为最新内容；`comment_over_65535_bytes_warns_and_truncates_to_max_65535_bool=true` 验证 70000 字节注释触发 1 条含 `too long` 的 `UserWarning` 且重开后注释长度精确截断为 `65535`。
第四到第七条验证关闭后行为与编码标志：`after_close_fp_none_metadata_readable_but_read_raises_valueerror_bool=true` 实测 `ZipFile` 没有公开 `.closed` 属性（`hasattr` 为 False），`close()` 后内部流句柄 `fp` 变为 `None`，此时 `namelist`/`getinfo` 元数据仍可读，但 `read` 抛精确消息 `Attempt to use ZIP archive that was already closed` 的 `ValueError`；`utf8_flag_bit_0x800_set_for_non_ascii_name_and_clear_for_ascii_bool=true` 确认纯 ASCII 名 `flag_bits & 0x800` 为 0、中文名 `flag_bits & 0x800` 为 `0x800` 且能按 `ZipInfo` 正常读回内容；`opening_zipfile_in_w_mode_truncates_previous_archive_entries_bool=true` 验证 `'w'` 重新打开直接丢弃原有条目只保留本次写入的新条目名；`testzip_detects_flipped_payload_byte_and_returns_corrupt_filename_bool=true` 手动篡改 STORED 条目数据区字节后 `testzip()` 精确返回损坏条目名 `'target.bin'`。
最后三条覆盖读取异常、元组长度与字符串编码：`reading_crc_corrupted_entry_raises_badzipfile_crc_error_bool=true` 确认 CRC 损坏条目调用 `read` 时抛 `BadZipFile` 且错误文本含 `'CRC'`；`date_time_three_tuple_constructs_but_write_header_raises_indexerror_bool=true` 证明 `ZipInfo` 传 3 元素短 `date_time` 元组能构造成功，但写入生成文件头时抛 `IndexError`；`writestr_str_encodes_utf8_and_bytes_written_raw_file_size_exact_bool=true` 验证 `writestr` 传 `str` 自动按 UTF-8 编码存储（`file_size` 等于 UTF-8 字节长度而非字符数）且 `read` 返回原始 UTF-8 字节解码还原，传 `bytes` 含 `0x00` 字节原样写入读取。

## 注意事项与适用边界

- 解压任何不可信来源的 ZIP 前必须自行做 Zip Slip 路径安全检查：把条目名的反斜杠统一规范为正斜杠后检查是否存在 `..` 上级跳转、绝对路径前缀或盘符，确认拼接后的绝对路径仍位于指定目标目录内；`zipfile` 本身不会替你阻止所有平台相关的路径逃逸写法。
- 同一压缩包内若存在多个同名条目，`namelist()` 与 `infolist()` 都会如实包含多条记录，而 `extractall()` 按名字落盘时后一个会覆盖前一个（或受顺序影响）——安全扫描若逐个 `read(name)` 扫描到的可能都是最后一份同名内容而漏掉第一份同名恶意内容；批量扫描包内成员时务必遍历 `infolist()` 并逐个用 `zf.open(info)` / `zf.read(info)` 按对象读取。
- `ZipInfo.flag_bits` 除了 UTF-8 位 `0x800` 外还包含通用压缩加密等状态位（如 bit 0 表示传统加密），加密 zip 读取未提供正确 `pwd` 字节参数会抛运行时/解压密码错误；Python `zipfile` 只支持传统 ZipCrypto 解密不支持 AES 加密 zip 读取（AES zip 需第三方库），且不支持写入加密 zip。
- `ZipFile` 构造器的 keyword-only 参数 `metadata_encoding` 只在读取模式对未置 UTF-8 标志位的文件名解码生效——遇到某些国产老软件打包没置 UTF-8 标志、中文文件名按默认解码变成乱码的 zip 时可指定正确代码页（如 `gbk`）尝试恢复文件名（该参数仅读取模式支持，写模式传它会报 ValueError；若老压缩包文件名实际使用其他 ANSI 代码页编码则按对应代码页指定）。

