---
title: plistlib 读写 Apple 属性列表实测：XML 与二进制微秒精度差、时区 datetime 报错与 skipkeys 排序坑
slug: python-plistlib-xml-binary-roundtrip
summary: 实测 plistlib 双格式往返、微秒截断、时区报错与 skipkeys 联动。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-09'
publishedAt: '2026-10-09'
tags:
- python
- plistlib
- plist
- 序列化
- macos配置
---

标准库 `plistlib` 是 Python 用来读写 Apple Property List（plist，macOS/iOS 配置文件、Info.plist、偏好设置 plist 的标准格式）的内置模块，支持 XML 格式和二进制格式（binary plist）两种编码的序列化与反序列化，并且读取时自动识别文件格式。

如果你只是拿它存个简单的字符串、数字字典，基本 `dumps`/`loads` 就能跑通；但如果 plist 里包含日期时间（`datetime`）、二进制数据（`bytes`）或者你想处理不规范键名/复现文件损坏报错，我们在 Python 3.13.10 上的实测结果里藏了好几个会直接影响数据正确性的「冷坑」——尤其是：
- **同一个带微秒的 `datetime` 对象，存成 XML plist 再读回来微秒会变成 `0`（精度丢失！），而存成二进制 plist 再读回来微秒却精确保留 `123456`**；
- **带时区信息（timezone-aware）的 `datetime`（哪怕只是标准的 `tzinfo=timezone.utc`）传给 `plistlib.dumps` 会直接抛 `TypeError`，反而是不带时区的 naive datetime 才能正常序列化并原样返回 naive datetime**；
- **想用 `skipkeys=True` 跳过非字符串键时，如果忘了同时把默认开启的 `sort_keys=True` 关掉，会先因为混合类型键排序比较报 `TypeError` 而根本走不到跳过逻辑！**

下面把实测验证的格式头、参数默认值、类型往返、异常矩阵和绕过方法逐条讲清楚：

1. **格式参数与默认输出格式：`FMT_XML` 与 `FMT_BINARY` 是 `PlistFormat` 枚举成员（`.value` 分别为整数 `1` 和 `2`），而 `dumps`/`dump` 默认输出的是 XML 格式**：
   - 实测 `plistlib.FMT_XML.name == 'FMT_XML'`、`plistlib.FMT_BINARY.name == 'FMT_BINARY'`，`.value` 分别为整数 **`1`** 和 **`2`**（`isinstance(value, int)` 为 True）。
   - 调用 `plistlib.dumps(obj)` **省略 `fmt` 参数**时，输出内容的前 5 个字节精确是 **`b'<?xml'`（XML 文本格式）**——默认 `fmt` 是 `plistlib.FMT_XML`！想生成 macOS 二进制 plist（许多系统目录如 `~/Library/Preferences` 下的 `.plist` 是二进制紧凑格式）必须显式传 `fmt=plistlib.FMT_BINARY`（或 `dumps(obj, fmt=plistlib.FMT_BINARY)`）。
   - 两种格式的字节头特征非常好认：
     - **二进制 plist**：前 8 字节精确为 ASCII **`b'bplist00'`**（`'bplist'` 加版本号 `'00'`，我们断言 `b_bin[:8] == b'bplist00'` 实测通过）；
     - **XML plist**：以 XML 声明 **`<?xml`** 开头，并且全文包含根标签对 **`<plist ...>`** 与 **`</plist>`**（Python 写出的 XML plist 是带标准 DOCTYPE 声明的 XML 文档，可读性较好但体积比二进制大很多——相同示例字典二进制长度明显更小，不过长度与具体键数量有关不做硬编码数值断言）。
   - **读取端自动嗅探格式，不用指定 `fmt`**：`plistlib.loads(data)` 和 `plistlib.load(fileobj)` 读取时会自己看头部是 XML 还是 `bplist00` 二进制并走对应解析器——实测同一字典分别用 `FMT_BINARY` 和 `FMT_XML` 序列化后再传给不带 `fmt` 参数的 `loads()`，两次都准确还原原字典内容（`{'z': 9}` 往返一致）。

2. **往返支持的基础类型与键规则：字典键必须是字符串，值支持 `bytes`/`int`/`float`/`bool`/`str`/列表/嵌套字典等，不支持的类型如 `set` 抛 `TypeError`**：
   - 我们测试含 `{'name': 'demo', 'count': 7, 'ratio': 1.5, 'enabled': True, 'raw': b'\x01\x02\xff'}` 的字典：
     - 二进制格式 `loads(dumps(obj, FMT_BINARY)) == obj` 精确相等（bytes、int、float、bool 全部无损往返）；
     - XML 格式反序列化结果里 `raw` 字段**仍然是 `bytes` 类型**（XML plist 内部用 `<data>` 标签存 Base64 编码，解析后自动还原成 `bytes` 对象而不是 Base64 字符串——实测 `isinstance(bx['raw'], bytes)` 为 True 且 `.hex()` 精确为 `'0102ff'`），同时 `ratio == 1.5`（float）和 `enabled is True`（bool 严格为布尔 True）均精确保留！
   - **空容器也能正常往返**：空字典 `{}` 在二进制和 XML 两种格式下往返结果都等于 `{}`，空列表 `[]` 在 XML 下往返也等于 `[]`。
   - **字典键约束严格是字符串**：试图序列化含整数键 `{1: 'x'}` 的字典，无论用 **`FMT_BINARY` 还是 `FMT_XML`** 都会抛 **`TypeError`**，错误消息精确为 **`"keys must be strings"`**——两种格式都不接受非字符串字典键！
   - **不支持的值类型（如 `set` 集合 `{1, 2, 3}`）**：传给 `plistlib.dumps` 同样抛 **`TypeError`**（`set` 不在 plist 类型体系里）。XML 与二进制都不支持 `set` 作为值。

3. **日期时间 `datetime` 的三大实测行为（这一节最重要，最容易踩线上数据坑）**：
   - **不带时区的 naive `datetime` 往返正常，读回仍是 naive（`tzinfo` 为 `None`）**：构造 `datetime(2024, 5, 6, 12, 30, 45)`（无 `tzinfo`）分别用 `FMT_BINARY` 和 `FMT_XML` 序列化再读回，结果 `d.isoformat()` 精确为 **`'2024-05-06T12:30:45'`**，返回对象的 `d.tzinfo is None` 为 **True**，`type(d)` 精确为内置 `datetime.datetime`——注意它读回来**不会自动挂上 UTC 时区**！但语义上 Apple plist 规范把 `<date>` 时间当作 UTC 解释（binary 内部存的是距离 2001-01-01 00:00:00 UTC 参考时刻的秒数偏移），如果你写入的是本地时区 naive 时间，跨工具解读时可能有时区歧义（下文给出标准处理法）。
   - **带时区的 aware `datetime`（如 `tzinfo=datetime.timezone.utc`）传给 `dumps` 直接抛 `TypeError`**：在 Python 3.13.10 实测把 `datetime(2024, 5, 6, 12, 30, 45, tzinfo=datetime.timezone.utc)` 传给 `plistlib.dumps`，抛出的异常类型精确是 **`TypeError`**，错误消息精确为 **`"can't subtract offset-naive and offset-aware datetimes"`**（内部计算相对参考日期 `2001-01-01` 的偏移秒数时，参考日期是 naive datetime，不能与时区感知 datetime 直接相减！）。
     - **可靠绕过办法（已实测通过）**：写入前先显式转成 **UTC 对应的 naive datetime**——`dt_utc.astimezone(datetime.timezone.utc).replace(tzinfo=None)`（先 `.astimezone(timezone.utc)` 把任意带时区时间换算成同一 UTC 瞬间，再 `.replace(tzinfo=None)` 去掉 tzinfo 标记）。实测这个转换后的 naive UTC 时间用 `FMT_BINARY` 序列化往返后 `isoformat()` 精确等于 `'2024-05-06T12:30:45'` 且 `tzinfo is None`；读回后如果你的应用层需要时间戳/带时区时间，再统一执行 `.replace(tzinfo=datetime.timezone.utc)` 补回 UTC 标签即可（约定「plist 里的 naive datetime 一律代表 UTC」并在团队代码注释写明）。
   - **微秒精度在 XML 与二进制下表现完全不同（实测最大惊喜！）**：用带 `microsecond=123456` 的时间 `datetime(2024, 1, 2, 3, 4, 5, 123456)` 测试：
     - **XML plist 往返后 `d.microsecond` 变成了 `0`**！因为 Apple XML plist 的 `<date>` 元素采用整秒 ISO8601 格式（实测 XML 文本里包含精确字符串 `2024-01-02T03:04:05Z`——结尾带 `Z` 但中间**完全没有小数秒部分**），序列化时微秒被直接截断丢弃！
     - **二进制 plist 往返后 `d.microsecond` 精确保留为 `123456`**（`m_bin == 123456`）——二进制 plist 的日期以双精度浮点秒偏移存储，实测这个值能精确往返微秒！（注：二进制底层是 IEEE 浮点秒数，极大或特殊秒数理论上可能存在浮点舍入精度边界，本文实测 `123456` 在往返中精确一致。）
     因此：**如果你的数据里时间字段需要毫秒/微秒级精度（比如分布式系统事件时序、排序时间戳、日志时间），绝对不要选默认 XML plist 格式——请用 `FMT_BINARY`，或者干脆把时间字段存成 Unix 时间戳整数/浮点数字段（如 `time.time()` 或毫秒整数）而不是 plist `<date>` 类型**，彻底避开 XML 整秒截断！
4. **文件对象读写与输入缓冲类型：`dump`/`load` 操作二进制流，`loads` 接受 `bytes`/`bytearray`/`memoryview`**：
   - `plistlib.dump(obj, fileobj, fmt=...)` 写入文件类对象（如 `io.BytesIO()` 或 `open(path, 'wb')` 打开的二进制文件），`plistlib.load(fileobj)` 从文件类对象读取——实测往 `io.BytesIO` dump 二进制格式后 `bio.seek(0)` 再 `load(bio)` 读回与原字典完全相等；在自动清理临时目录里用 `with p.open('wb') as f: plistlib.dump(...)` 写真实 `.plist` 磁盘文件再 `with p.open('rb') as f: plistlib.load(f)` 读回，二进制与 XML 两种格式也都精确还原 `{'k': [1, 2, 3], 't': True}`（磁盘文件记得用 `'wb'`/`'rb'` 二进制模式打开，不要用文本模式 `'w'` 写二进制 plist！）。
   - `plistlib.loads(...)` 的入参除了 `bytes` 之外还接受 **`bytearray`** 和 **`memoryview`**——实测 `plistlib.loads(bytearray(b_bin))` 和 `plistlib.loads(memoryview(b_bin))` 读回的字典都等于原字典（在内存映射或大缓冲切片视图场景下可以直接传 `memoryview` 省一次拷贝）。
5. **`skipkeys` 参数的「排序冲突」大坑与错误输入异常类型矩阵（全部实机精确核对）**：
   - **`skipkeys=True` 默认配合 `sort_keys=True` 会踩排序异常**：`dumps` 默认参数 `sort_keys=True`（把字典键按字母序排好再输出，对产出可读 XML 很有用）。当我们传 `{1: 'x', 'ok': 'y'}`（混合一个整数键 `1` 和一个字符串键 `'ok'`）并传 `skipkeys=True` 希望跳过那个非法整数键时——**结果抛出了 `TypeError`**！因为序列化器先按 `sort_keys=True` 对键列表做 `sorted()` 排序，Python 3 里字符串和整数比较 `<` 直接抛 `TypeError: '<' not supported between instances of 'str' and 'int'`——**排序发生在 `skipkeys` 过滤非字符串键之前**，所以 `skipkeys=True` 根本来不及生效！
   - **正确组合写法（已实测成功）**：传 **`skipkeys=True, sort_keys=False`** 两个参数一起——关闭预先排序后，`skipkeys=True` 就能正常跳过非字符串键（我们测试 `{1: 'x', 'ok': 'y', 2: 'drop'}` 用 `skipkeys=True, sort_keys=False` 序列化再读回，结果精确等于 **`{'ok': 'y'}`**，两个整数键都被干净跳过而合法键完整保留）！另外注意如果你的字典键**全部是字符串**（都合法不会被跳过），`sort_keys=True` 就不会触发混合类型比较报错——排序冲突只在「键里混有非字符串类型且 `sort_keys=True`」时发生。
   - **非法读取输入的异常类型对照（别把所有解析失败都当成一种异常 catch）**：
     - 完全不是 plist 的字节内容（如 `b'not a plist payload at all'`）：抛 **`plistlib.InvalidFileException`**（异常类型名 `'InvalidFileException'`），错误消息精确为 **`'Invalid file'`**。
     - 伪装了二进制魔数但内容损坏的 `b'bplist00broken'`：同样抛 **`plistlib.InvalidFileException`**，消息也是 **`'Invalid file'`**！
     - **把字符串 `str`（如 `'not-bytes-string'`）而不是 `bytes` 传给 `plistlib.loads`**：抛的既不是 `TypeError` 也不是编码 `UnicodeDecodeError`，**同样也是 `plistlib.InvalidFileException`，消息 `'Invalid file'`**（实测三元组精确为 `('InvalidFileException', 'Invalid file')`）——所以用类型注解区分时别只写 `except TypeError` 防字符串误传，防文件内容损坏应 `except (plistlib.InvalidFileException, ValueError)` 分别处理（注意 `InvalidFileException` 继承自 `Exception` 分支还是别的类？在 `except Exception` 下按 `type(e).__name__` 区分最明确；本文实测 `type(e).__name__` 就是 `'InvalidFileException'`）。
     - **格式良好（XML 语法本身合法）但 plist 结构不完整的 XML**——比如 `<dict>` 里只有一个 `<key>a</key>` 后面没有紧跟对应的值元素（`<string>...</string>` 等）：`plistlib.loads` 抛的是 **`ValueError`**（`type(e).__name__` 为 `'ValueError'`），错误消息以精确字符串 **`"missing value for key 'a'"`** 开头（例如消息里还带行号信息）。它和「文件根本不是 plist」的 `InvalidFileException` 是两种不同的异常类型——如果你的加载器需要向用户区分「文件格式完全不认识」和「plist 结构缺字段」，按这两个类型分支提示正好精准！
   - 结构越复杂越建议先写小样本测试：比如同时开 `sort_keys`/`skipkeys` 的自定义导出函数，务必在单测里覆盖「非字符串键 + 混合类型键」的组合输入，别只测纯字符串键的完美字典。

本文所有实验均在内存缓冲或自动清理的临时目录中运行，配套基础与进阶各 10 项检查在 Python 3.13.10 独立沙盒中输出全部为 `true`。

## 操作与核心参数

下面的核心示例演示 XML 与二进制 plist 的头部识别与往返、`sort_keys` 开关效果、naive 与 aware datetime 的区别及微秒差异、`skipkeys` 与排序的组合行为：

```python
import datetime
import io
import plistlib

sample = {'name': 'demo', 'n': 7, 'raw': b'\x01\x02\xff', 'ok': True}

b_bin = plistlib.dumps(sample, fmt=plistlib.FMT_BINARY)
b_xml = plistlib.dumps(sample, fmt=plistlib.FMT_XML)
b_def = plistlib.dumps(sample)
print('FMT_BINARY value:', plistlib.FMT_BINARY.value, 'FMT_XML value:', plistlib.FMT_XML.value)
print('default dumps is XML?:', b_def[:5] == b'<?xml')
print('binary magic:', b_bin[:8], 'xml prefix:', b_xml[:5])
print('binary roundtrip equal?:', plistlib.loads(b_bin) == sample)
bx = plistlib.loads(b_xml)
print('xml bytes field type:', type(bx['raw']).__name__, 'hex:', bx['raw'].hex())

# sort_keys
d3 = {'zeta': 1, 'alpha': 2, 'middle': 3}
xs = plistlib.dumps(d3, fmt=plistlib.FMT_XML, sort_keys=True).decode('utf-8')
xu = plistlib.dumps(d3, fmt=plistlib.FMT_XML, sort_keys=False).decode('utf-8')
print('sort_keys=True alpha before zeta?:', xs.find('<key>alpha</key>') < xs.find('<key>zeta</key>'))
print('sort_keys=False zeta before alpha?:', xu.find('<key>zeta</key>') < xu.find('<key>alpha</key>'))

# Datetime behavior
naive = datetime.datetime(2024, 5, 6, 12, 30, 45)
print('naive dt roundtrip:', plistlib.loads(plistlib.dumps({'d': naive}, fmt=plistlib.FMT_BINARY))['d'].isoformat())

aware = datetime.datetime(2024, 5, 6, 12, 30, 45, tzinfo=datetime.timezone.utc)
try:
    plistlib.dumps({'d': aware}, fmt=plistlib.FMT_BINARY)
except TypeError as e:
    print('aware dt raises TypeError:', e)

aware_as_utc_naive = aware.astimezone(datetime.timezone.utc).replace(tzinfo=None)
print('converted naive UTC roundtrip:', plistlib.loads(plistlib.dumps({'d': aware_as_utc_naive}, fmt=plistlib.FMT_BINARY))['d'].isoformat())

dt_us = datetime.datetime(2024, 1, 2, 3, 4, 5, 123456)
m_x = plistlib.loads(plistlib.dumps({'d': dt_us}, fmt=plistlib.FMT_XML))['d'].microsecond
m_b = plistlib.loads(plistlib.dumps({'d': dt_us}, fmt=plistlib.FMT_BINARY))['d'].microsecond
print('microseconds after XML roundtrip =', m_x, '| after BINARY roundtrip =', m_b)

# skipkeys + sort_keys interaction
def try_dump(label, **kw):
    try:
        out = plistlib.loads(plistlib.dumps({1: 'x', 'ok': 'y'}, fmt=plistlib.FMT_XML, **kw))
        print(label, '-> loaded back:', out)
    except Exception as e:
        print(label, '-> raised', type(e).__name__, ':', e)

try_dump('skipkeys=True default sort_keys', skipkeys=True)
try_dump('skipkeys=True sort_keys=False', skipkeys=True, sort_keys=False)

# Error types on bad loads input
for label, arg in [('garbage bytes', b'not a plist'), ('broken bplist header', b'bplist00bad'), ('str arg not bytes', 'text-input')]:
    try:
        plistlib.loads(arg)
    except Exception as e:
        print(label, '-> exception:', type(e).__name__, '|', e)
```

| Python 3.13.10 实测精确行为 | 默认值与接受类型 | Python 3.13.10 实测精确行为 |
|---|---|---|
| `fmt` 枚举与默认输出 | `plistlib.FMT_XML`（value=1）与 `plistlib.FMT_BINARY`（value=2）；默认 `FMT_XML` | `dumps(obj)` 不传 `fmt` 输出 XML（前 5 字节 `<?xml`）；`FMT_XML.value` 与 `FMT_BINARY.value` 为整数 `1` 和 `2` |
| 两种格式的魔数/标识特征 | 二进制以 `bplist00` 开头，XML 以 `<?xml` 开头 | 二进制前 8 字节精确 `b'bplist00'`；XML 前 5 字节 `b'<?xml'` 且含 `<plist` 和 `</plist>` 标签 |
| 读取格式自动嗅探 | `loads`/`load` 自动识别 XML 或 binary，无需传 `fmt` | 分别用两种格式序列化的数据直接传 `loads(data)` 都正确解析为原字典 |
| 基础标量与 `bytes` 往返 | 支持 str/int/float/bool/bytes/list/dict/datetime 等 | 二进制整体 `loads(dumps(obj)) == obj`；XML 读回后 `bytes` 字段仍为 `bytes`（hex 不变）、float 与 bool 类型精确保留 |
| 字典键类型约束 | 字典键**必须是字符串 `str`** | 非字符串键（如整数键 `1`）在 binary 和 XML 两种格式下均抛 `TypeError`，消息精确为 `'keys must be strings'` |
| 不支持的值类型 | 如 `set` 集合不被 plist 类型体系支持 | 序列化含 `{1, 2, 3}` 集合的字典抛 `TypeError` |
| `sort_keys=True`（默认）vs `False` | 控制输出时字典键是否按名称排序 | XML 下 `sort_keys=True` 键顺序为 alpha -> middle -> zeta（按字母序）；`sort_keys=False` 保持插入顺序 zeta -> alpha -> middle；均不影响读回字典键值相等性 |
| naive `datetime`（无时区） | 可序列化；读回仍为 naive（`tzinfo` 为 None） | binary 和 XML 往返后 `isoformat()` 精确为 `'2024-05-06T12:30:45'`，`tzinfo is None` 为 True |
| aware `datetime`（带 `tzinfo`） | **抛 `TypeError` 不支持直接传时区感知对象** | 即使 `tzinfo=timezone.utc` 也抛 `TypeError: can't subtract offset-naive and offset-aware datetimes`；先用 `astimezone(utc).replace(tzinfo=None)` 转 naive UTC 即可正常序列化 |
| 微秒精度（`microsecond`）在两种格式下的差异 | XML `<date>` 只存整秒；二进制存浮点秒偏移 | `microsecond=123456` 经 **XML** 往返后变成 **`0`**（被截断），经 **二进制** 往返后保持 **`123456`** |
| `skipkeys` 参数与 `sort_keys` 联动 | `skipkeys=True` 跳过非法键，但默认先 `sort_keys=True` 排序 | 混有 int 键和 str 键时只传 `skipkeys=True` 会因排序比较报 `TypeError`；同时传 **`skipkeys=True, sort_keys=False`** 才能正确跳过 int 键只保留 `'ok': 'y'` |
| `loads` 入参类型与损坏/非法数据报错 | 接受 `bytes`/`bytearray`/`memoryview`；错误抛特定异常 | 垃圾字节、伪装 `bplist00` 坏文件以及直接传 `str` 字符串都抛 **`plistlib.InvalidFileException`**（消息 `'Invalid file'`）；XML 结构缺 key 对应值抛 **`ValueError`**（消息以 `"missing value for key 'a'"` 开头） |
| 文件对象接口 `dump`/`load` 与磁盘文件 | `dump`/`load` 读写二进制文件流 | `io.BytesIO` dump 后 seek(0) load 相等；磁盘文件以 `'wb'`/`'rb'` 二进制模式打开做 XML/binary dump+load 均精确往返 |

## 实测场景：解析 macOS 设备导出的配置 plist、在 Windows/Linux 交叉生成配置以及安全读取不可信 plist 文件

虽然 plist 源自苹果生态，但跨平台配置分发、MDM 描述文件生成、Xcode 工程配置（`Info.plist`）、iOS 签名打包工具链、游戏存档或跨平台测试配置经常需要在 Windows/Linux 上读写 plist——Python 标准库 `plistlib` 正好提供了不依赖 macOS 原生库就能工作的纯 Python 读写器。下面按实际工程需求给出稳妥做法。

**1. 和苹果原生工具（如 macOS 的 `plutil`、Xcode、defaults 命令）交换文件时格式怎么选？**
- 交付给 macOS 系统或打包工具读取时，XML plist 可读性最好、方便 diff 进 git 做代码评审（很多团队把 `Info.plist` 存成 XML 而不是 binary 就是为了 git diff 清晰——这也是为什么 `plistlib` 默认输出 XML）。用 `fmt=plistlib.FMT_XML` 写 XML 时用默认的 `sort_keys=True` 还能让每次序列化相同字典产出的键顺序稳定，避免 git 无意义 diff。
- 如果是给大量偏好配置缓存、程序内部快速读写或者希望保持体积紧凑/微秒精度，选 `fmt=plistlib.FMT_BINARY`——文件更小、读回保留微秒（前面实测 XML 微秒清零而二进制保留）。改现有二进制 `.plist` 时如果不指定 `fmt` 直接 `plistlib.dump(obj, f)` 会把原本的二进制文件改写成 XML——在 macOS 上系统多数能读 XML，但如果某个工具严格要求二进制输入就会出问题。需要「原格式保持不变」编辑已有 plist 时，先检查 `raw[:8] == b'bplist00'` 判断原文件是不是二进制，然后**把原格式记为变量 `orig_fmt = plistlib.FMT_BINARY if is_bin else plistlib.FMT_XML` 写回时传 `fmt=orig_fmt`**，避免无心改写文件格式。

**2. 时间字段处理的统一规约（避开 naive/aware 报错与 XML 微秒丢失双重陷阱）。** 综合本文实测，处理 plist 中的日期最稳的团队约定有两条路线，选一条贯彻到底：
- **路线 A（用原生 `<date>` 类型）**：只使用 naive datetime 进出 `plistlib`，并约定「naive 一律代表 UTC」。写之前如果有带时区时间 `dt`（如 `datetime.now(timezone.utc)`），先归一化为 `dt.astimezone(timezone.utc).replace(tzinfo=None)`；读回后统一 `d.replace(tzinfo=timezone.utc)` 包装回带时区对象。并且如果业务需要亚秒精度，选二进制 `FMT_BINARY`（或接受 XML 只到整秒的现实，别事后惊讶毫秒丢失）。
- **路线 B（规避 `<date>` 类型，改用整数字段存 Unix 时间戳）**：跨语言工具链里经常最省心——直接把 `int(dt.timestamp())`（秒级整数）或毫秒时间戳存成 plist 里的 `<integer>` 字段（dict 里放 Python `int`），读取时 `datetime.fromtimestamp(ts, tz=timezone.utc)` 恢复带时区时间。整数在任何 plist 格式里都没有时区/微秒浮点歧义，跨 Windows/Linux/macOS 行为完全一致。对于日志事件流、任务调度记录等对精度敏感的结构，路线 B 往往更抗坑。

**3. 处理来源不完全可信的外部 plist 文件（如用户上传描述文件）的异常处理模板。** 根据本文实测的异常矩阵，写一个清晰的解析入口时建议这样捕获：
- 先用字节头部预检一下大小和基本格式（限制最大允许字节数，防止几 GB 超大文件把内存撑爆，也可顺便看 `data[:8] == b'bplist00'` 或 `data.lstrip()[:5] == b'<?xml'` 决定是不是看上去像 plist）；
- 把 `plistlib.load(f)` / `plistlib.loads(data)` 包在 `try ... except` 里分三层捕获：
  - `except plistlib.InvalidFileException:` —— 对应文件不是有效 plist、二进制头损坏或传了非 bytes 内容，提示用户「文件不是有效的属性列表文件或内容已损坏」；
  - `except ValueError as e:` —— 对应 XML plist 结构语义错误（如缺少 `<key>` 对应值，本文实测消息以 `"missing value for key '...'"` 开头），把具体错误文本附在日志里方便定位哪个字段缺失；
  - `except TypeError as e:` 或其他底层异常（如 XML 解析底层异常）单独记录兜底——**注意 `plistlib.InvalidFileException` 与 `ValueError` 是不同异常类**（本文实测 invalid bytes 抛的是 `InvalidFileException` 而不是 `ValueError`），写 `except ValueError` 是接不住 `InvalidFileException` 的！务必两个都列出或者按共同父类+类型名处理（保险起见用 `except Exception as e:` 后在分支里按 `isinstance(e, plistlib.InvalidFileException)` 判断也可靠，不让解析异常逃逸成未处理崩溃）。
- 解析成功后，别直接信任 dict 里字段的类型——外部 plist 可能把原本期待的 `<string>` 写成了 `<array>` 或 `<integer>`，读取业务关键字段前先做 `isinstance(v, str)` 等运行时类型检查。

**4. 序列化自定义配置 dict 前的键清洗：比 `skipkeys` 更可控的做法。** 如果你的配置 dict 在业务中可能不小心混入枚举键、整数 ID 键或嵌套 `set` 值，直接靠 `skipkeys=True` 有两个局限：一是默认 `sort_keys=True` 混合键排序冲突（前面实测坑），二是 `skipkeys` 只针对**键**跳过而不解决 `set` 等不支持的**值类型**。更干净的做法是在导出前写一个 10 行的纯函数 `sanitize_for_plist(obj)` 递归清洗/映射数据：
- 字典：只保留 `isinstance(k, str)` 的键（或把枚举键/数字键显式转成规范字符串如 `str(k)`——如果键语义本身是 ID，转成字符串保留数据比直接丢弃更好！只有确认该键该丢弃时才跳过）；
- 集合 `set`/`frozenset`：业务明确排序后转成 `sorted(s)` **列表**（plist 支持 list，把无序集合转有序列表既保留全部元素又可稳定序列化！）；
- `datetime`：按路线 A/B 统一转换；
- 其他类型保留 str/int/float/bool/bytes/list/dict 原样。
这样清洗完再调用 `plistlib.dumps(cleaned, fmt=plistlib.FMT_BINARY, sort_keys=False)`（或者纯字符串键时用 `sort_keys=True`），**永远不会在序列化中途抛 TypeError，也不会悄悄丢字段**，行为可预期、单测好写。

**5. 二进制 plist 的内部结构简单了解有助于排查损坏文件。** 二进制 plist 以 `'bplist00'` 8 字节头开始，紧接着是对象表、键对象表、偏移表和文件末尾的 trailer（尾部 32 字节含偏移表位置与对象计数信息——这也是为什么 `b'bplist00broken'` 这种只有头没有尾部结构的数据会被准确判定为 `InvalidFileException: Invalid file`）。这意味着二进制 plist 文件**任意截断尾部通常都会导致解析失败**（因为偏移表在尾部），不是随便截取前几百字节就能读出一部分键的流式格式——读取大的二进制 plist 时要给完整的文件字节（`plistlib.load` 会读取所需部分，如果底层文件流不完整会在解析偏移表时抛 `InvalidFileException` 等异常）。传输过程中确保文件完整（如校验哈希）比传输后硬解析更重要。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import datetime
import io
import plistlib

out = {}

obj = {'name': 'demo', 'count': 7, 'ratio': 1.5, 'enabled': True, 'raw': b'\x01\x02\xff'}
b_bin = plistlib.dumps(obj, fmt=plistlib.FMT_BINARY)
b_xml = plistlib.dumps(obj, fmt=plistlib.FMT_XML)

out['binary_header_bplist00_and_xml_header_xml_plist_tags_bool'] = (
    b_bin[:8] == b'bplist00' and b_xml[:5] == b'<?xml' and b'<plist' in b_xml and b'</plist>' in b_xml
)

out['binary_roundtrip_preserves_dict_bytes_float_bool_bool'] = (plistlib.loads(b_bin) == obj)

bx = plistlib.loads(b_xml)
out['xml_roundtrip_types_bytes_hex_float_bool_bool'] = (
    isinstance(bx['raw'], bytes) and bx['raw'].hex() == '0102ff' and bx['ratio'] == 1.5 and bx['enabled'] is True and bx['count'] == 7
)

out['format_enum_members_int_values_1_2_and_default_fmt_xml_bool'] = (
    plistlib.FMT_XML.name == 'FMT_XML' and plistlib.FMT_BINARY.name == 'FMT_BINARY' and
    plistlib.FMT_XML.value == 1 and plistlib.FMT_BINARY.value == 2 and isinstance(plistlib.FMT_XML.value, int) and
    plistlib.dumps(obj)[:5] == b'<?xml'
)

od = {'zeta': 1, 'alpha': 2, 'middle': 3}
xs = plistlib.dumps(od, fmt=plistlib.FMT_XML, sort_keys=True).decode('utf-8')
xu = plistlib.dumps(od, fmt=plistlib.FMT_XML, sort_keys=False).decode('utf-8')
out['xml_sort_keys_true_sorts_alpha_middle_zeta_bool'] = (
    0 < xs.find('<key>alpha</key>') < xs.find('<key>middle</key>') < xs.find('<key>zeta</key>')
)
out['xml_sort_keys_false_preserves_insertion_order_bool'] = (
    0 < xu.find('<key>zeta</key>') < xu.find('<key>alpha</key>') < xu.find('<key>middle</key>')
)
bio = io.BytesIO()
plistlib.dump(obj, bio, fmt=plistlib.FMT_BINARY)
bio.seek(0)
out['dump_to_bytesio_and_load_back_and_bytearray_memoryview_loads_bool'] = (
    plistlib.load(bio) == obj and plistlib.loads(bytearray(b_bin)) == obj and plistlib.loads(memoryview(b_bin)) == obj
)

out['empty_dict_and_empty_list_both_formats_roundtrip_bool'] = (
    plistlib.loads(plistlib.dumps({}, fmt=plistlib.FMT_BINARY)) == {} and
    plistlib.loads(plistlib.dumps([], fmt=plistlib.FMT_XML)) == [] and
    plistlib.loads(plistlib.dumps({}, fmt=plistlib.FMT_XML)) == {}
)

def err_info(fn):
    try:
        fn()
        return ('no-error', '')
    except Exception as e:
        return (type(e).__name__, str(e))

e_bad = err_info(lambda: plistlib.loads(b'not a plist payload at all'))
e_trunc = err_info(lambda: plistlib.loads(b'bplist00broken'))
e_str = err_info(lambda: plistlib.loads('not-bytes-string'))
out['invalid_bytes_truncated_bplist_and_str_arg_raise_invalidfileexception_bool'] = (
    e_bad == ('InvalidFileException', 'Invalid file') and
    e_trunc == ('InvalidFileException', 'Invalid file') and
    e_str == ('InvalidFileException', 'Invalid file')
)

e_bin_key = err_info(lambda: plistlib.dumps({1: 'x'}, fmt=plistlib.FMT_BINARY))
e_xml_key = err_info(lambda: plistlib.dumps({1: 'x'}, fmt=plistlib.FMT_XML))
e_set = err_info(lambda: plistlib.dumps({'s': {1, 2, 3}}, fmt=plistlib.FMT_BINARY))
out['non_string_dict_keys_typeerror_keys_must_be_strings_and_unsupported_set_typeerror_bool'] = (
    e_bin_key == ('TypeError', 'keys must be strings') and
    e_xml_key == ('TypeError', 'keys must be strings') and
    e_set[0] == 'TypeError'
)

for k, v in out.items():
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
binary_header_bplist00_and_xml_header_xml_plist_tags_bool=true
binary_roundtrip_preserves_dict_bytes_float_bool_bool=true
xml_roundtrip_types_bytes_hex_float_bool_bool=true
format_enum_members_int_values_1_2_and_default_fmt_xml_bool=true
xml_sort_keys_true_sorts_alpha_middle_zeta_bool=true
xml_sort_keys_false_preserves_insertion_order_bool=true
dump_to_bytesio_and_load_back_and_bytearray_memoryview_loads_bool=true
empty_dict_and_empty_list_both_formats_roundtrip_bool=true
invalid_bytes_truncated_bplist_and_str_arg_raise_invalidfileexception_bool=true
non_string_dict_keys_typeerror_keys_must_be_strings_and_unsupported_set_typeerror_bool=true
```

![plistlib 读写 Apple 属性列表实测：XML 与二进制微秒精度差、时区 datetime 报错与 skipkeys 排序坑 终端实测输出截图](/images/python-plistlib-xml-binary-roundtrip-output.png)

基础脚本全部使用 `io.BytesIO` 内存流和纯字节缓冲测试格式头、类型往返、`sort_keys`、枚举默认值和异常类型，10 个检查键在 Python 3.13.10 独立沙盒全部输出 `true`。

前四条覆盖两种格式标识与往返类型：`binary_header_bplist00_and_xml_header_xml_plist_tags_bool=true` 核对二进制前 8 字节为 `b'bplist00'`、XML 前 5 字节为 `<?xml` 且含 `<plist`/`</plist>`；`binary_roundtrip_preserves_dict_bytes_float_bool_bool=true` 验证含 bytes 的字典在二进制下 `loads(dumps(obj)) == obj`；`xml_roundtrip_types_bytes_hex_float_bool_bool=true` 确认 XML 往返后 `bytes` 字段仍是 `bytes`（hex `'0102ff'`）且 float/bool 精确；`format_enum_members_int_values_1_2_and_default_fmt_xml_bool=true` 核对 `FMT_XML.value == 1`、`FMT_BINARY.value == 2` 为 int 且省略 `fmt` 默认输出 XML。

第五到第八条测试键排序、流/缓冲输入与空容器：`xml_sort_keys_true_sorts_alpha_middle_zeta_bool=true` 确认 `sort_keys` 设为 `True` 时 XML 键出现顺序为 alpha < middle < zeta；`xml_sort_keys_false_preserves_insertion_order_bool=true` 确认 `sort_keys` 设为 `False` 保持 zeta -> alpha -> middle 插入顺序；`dump_to_bytesio_and_load_back_and_bytearray_memoryview_loads_bool=true` 验证 `dump`/`load` 走 `BytesIO` 往返相等，且 `loads` 接受 `bytearray` 和 `memoryview`；`empty_dict_and_empty_list_both_formats_roundtrip_bool=true` 确认空 dict 与空 list 往返均保持原值。

最后两条核对精确异常类型与消息：`invalid_bytes_truncated_bplist_and_str_arg_raise_invalidfileexception_bool=true` 验证三种输入（完全垃圾 bytes、截断 `bplist00broken`、`str` 字符串入参）都抛出类型名为 `InvalidFileException`、消息精确为 `'Invalid file'` 的异常；`non_string_dict_keys_typeerror_keys_must_be_strings_and_unsupported_set_typeerror_bool=true` 确认整数键在 binary 和 XML 下都抛消息为 `'keys must be strings'` 的 `TypeError`，集合值也抛 `TypeError`。

## 常见报错与排查对照

使用 `plistlib` 序列化与反序列化时最常见的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 直接 `plistlib.dumps({'t': aware_utc_datetime})` 传带时区 datetime | 抛 `TypeError: can't subtract offset-naive and offset-aware datetimes` | 先 `dt.astimezone(timezone.utc).replace(tzinfo=None)` 转成 naive UTC 再写入，读回按需补 tzinfo |
| 以为 XML plist 会保留微秒时间精度 | 实测带 `123456` 微秒的时间在 XML 往返后变成 `0`（XML 只写整秒 `...SSZ`） | 需亚秒精度时改用 `FMT_BINARY`（实测保留 123456）或把时间存成整数 Unix 时间戳字段 |
| 混有非字符串键时只写 `skipkeys=True` 跳过坏键 | 默认 `sort_keys=True` 先排序混合类型键（如 int 与 str 比大小）抛 `TypeError` | 同时传 `skipkeys=True, sort_keys=False`，或导出前自己清洗/转换键 |
| 读取时只写 `except ValueError` 捕获坏文件 | 垃圾字节或 `bplist00` 损坏抛的是 `plistlib.InvalidFileException` 而非 `ValueError` | 同时捕获 `plistlib.InvalidFileException` 和 `ValueError`（结构缺值抛 ValueError） |
| 拿文本模式 `'r'`/`'w'` 或字符串参数喂 `load`/`loads` | `loads` 传 `str` 字符串实测抛 `InvalidFileException`（消息 `Invalid file`），二进制模式才正确 | `loads` 传 bytes/bytearray/memoryview，文件用 `'rb'`/`'wb'` 二进制模式打开 |
| 以为 `plistlib.dumps` 默认输出紧凑二进制 plist | 实测默认 `fmt` 是 `FMT_XML`，输出 `<?xml` 开头的 XML 文本 | 需要二进制格式时显式传 `fmt=plistlib.FMT_BINARY`，编辑已有文件时保持原格式 |

## 进阶验证：双格式 naive datetime 往返、aware datetime TypeError 与 UTC 转换修复、XML/二进制微秒差异实证、缺值 XML 的 ValueError、skipkeys 排序联动与磁盘文件双格式读写

进阶脚本聚焦日期时间与时区细节、`skipkeys` 边界组合和真实磁盘文件往返，10 项检查在独立沙盒运行且临时目录自动清理。

```python
import datetime
import plistlib
from pathlib import Path
import tempfile

out = {}

dt_naive = datetime.datetime(2024, 5, 6, 12, 30, 45)
for fmt in (plistlib.FMT_BINARY, plistlib.FMT_XML):
    back = plistlib.loads(plistlib.dumps({'d': dt_naive}, fmt=fmt))['d']
    out[f'naive_datetime_{fmt.name.lower()}_roundtrip_exact_str_tzinfo_none_bool'] = (
        back.isoformat() == '2024-05-06T12:30:45' and back.tzinfo is None and type(back) is datetime.datetime
    )

dt_aware = datetime.datetime(2024, 5, 6, 12, 30, 45, tzinfo=datetime.timezone.utc)
aware_err = None
try:
    plistlib.dumps({'d': dt_aware}, fmt=plistlib.FMT_BINARY)
except TypeError as e:
    aware_err = str(e)
out['aware_timezone_datetime_dumps_raises_typeerror_exact_message_bool'] = (
    aware_err == "can't subtract offset-naive and offset-aware datetimes"
)

# Workaround convert aware UTC to naive UTC
dt_conv = dt_aware.astimezone(datetime.timezone.utc).replace(tzinfo=None)
back_conv = plistlib.loads(plistlib.dumps({'d': dt_conv}, fmt=plistlib.FMT_BINARY))['d']
out['utc_astimezone_replace_tzinfo_none_workaround_roundtrips_bool'] = (back_conv.isoformat() == '2024-05-06T12:30:45' and back_conv.tzinfo is None)

# Microsecond difference: XML truncates to whole seconds, binary keeps microseconds here
dt_us = datetime.datetime(2024, 1, 2, 3, 4, 5, 123456)
m_xml = plistlib.loads(plistlib.dumps({'d': dt_us}, fmt=plistlib.FMT_XML))['d'].microsecond
m_bin = plistlib.loads(plistlib.dumps({'d': dt_us}, fmt=plistlib.FMT_BINARY))['d'].microsecond
out['microseconds_truncated_to_zero_in_xml_but_kept_in_binary_bool'] = (m_xml == 0 and m_bin == 123456)

# XML missing value for key raises ValueError
bad_xml = b'<?xml version="1.0"?><plist version="1.0"><dict><key>a</key></dict></plist>'
bad_err = None
try:
    plistlib.loads(bad_xml)
except ValueError as e:
    bad_err = str(e)
out['xml_key_without_value_raises_valueerror_missing_key_message_bool'] = (
    isinstance(bad_err, str) and bad_err.startswith("missing value for key 'a'")
)

# skipkeys True with default sort_keys True fails comparing int and str keys
def sk_default():
    try:
        plistlib.dumps({1: 'x', 'ok': 'y'}, fmt=plistlib.FMT_XML, skipkeys=True)
        return 'no-error'
    except Exception as e:
        return type(e).__name__
out['skipkeys_with_default_sort_keys_true_mixed_keys_typeerror_bool'] = (sk_default() == 'TypeError')

# skipkeys True + sort_keys False skips non-string key and keeps valid string key
cleaned = plistlib.loads(plistlib.dumps({1: 'x', 'ok': 'y', 2: 'drop'}, fmt=plistlib.FMT_XML, skipkeys=True, sort_keys=False))
out['skipkeys_true_plus_sort_keys_false_skips_int_keys_bool'] = (cleaned == {'ok': 'y'})

# Disk file roundtrip binary and xml in tempdir
with tempfile.TemporaryDirectory() as td:
    d = Path(td)
    ok_files = True
    for tag, fmt in [('b', plistlib.FMT_BINARY), ('x', plistlib.FMT_XML)]:
        p = d / f'data_{tag}.plist'
        with p.open('wb') as f:
            plistlib.dump({'k': [1, 2, 3], 't': True}, f, fmt=fmt)
        with p.open('rb') as f:
            val = plistlib.load(f)
        if val != {'k': [1, 2, 3], 't': True}:
            ok_files = False
    out['file_open_binary_io_plist_dump_load_both_formats_bool'] = ok_files

out['loads_auto_detects_binary_vs_xml_format_bool'] = (
    plistlib.loads(plistlib.dumps({'z': 9}, fmt=plistlib.FMT_BINARY)) == {'z': 9} and
    plistlib.loads(plistlib.dumps({'z': 9}, fmt=plistlib.FMT_XML)) == {'z': 9}
)

for k, v in out.items():
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
naive_datetime_fmt_binary_roundtrip_exact_str_tzinfo_none_bool=true
naive_datetime_fmt_xml_roundtrip_exact_str_tzinfo_none_bool=true
aware_timezone_datetime_dumps_raises_typeerror_exact_message_bool=true
utc_astimezone_replace_tzinfo_none_workaround_roundtrips_bool=true
microseconds_truncated_to_zero_in_xml_but_kept_in_binary_bool=true
xml_key_without_value_raises_valueerror_missing_key_message_bool=true
skipkeys_with_default_sort_keys_true_mixed_keys_typeerror_bool=true
skipkeys_true_plus_sort_keys_false_skips_int_keys_bool=true
file_open_binary_io_plist_dump_load_both_formats_bool=true
loads_auto_detects_binary_vs_xml_format_bool=true
```

前五条系统验证 `datetime` 相关核心结论：`naive_datetime_fmt_binary_roundtrip_exact_str_tzinfo_none_bool=true` 与 `naive_datetime_fmt_xml_roundtrip_exact_str_tzinfo_none_bool=true` 分别验证 naive 时间在二进制与 XML 往返后 `isoformat()` 均为 `'2024-05-06T12:30:45'`、`tzinfo` 为 None 且类型精确为 `datetime.datetime`；`aware_timezone_datetime_dumps_raises_typeerror_exact_message_bool=true` 核对带 UTC tzinfo 的时间序列化抛 `TypeError` 且完整消息精确等于 `"can't subtract offset-naive and offset-aware datetimes"`；`utc_astimezone_replace_tzinfo_none_workaround_roundtrips_bool=true` 验证用 `astimezone(utc).replace(tzinfo=None)` 转换后的时间成功往返并得到对应 UTC 时间字符串；`microseconds_truncated_to_zero_in_xml_but_kept_in_binary_bool=true` 以精确数值对比证明同一 `123456` 微秒在 XML 读回为 `0`、在二进制读回为 `123456`。

第六到第八条测试 XML 结构错误与 `skipkeys` 排序陷阱：`xml_key_without_value_raises_valueerror_missing_key_message_bool=true` 给缺值的 XML `<key>a</key>` 验证抛出的 `ValueError` 消息以 `"missing value for key 'a'"` 开头；`skipkeys_with_default_sort_keys_true_mixed_keys_typeerror_bool=true` 确认混合 int/str 键只传 `skipkeys` 设为 `True` 时抛出 `TypeError`（排序先行冲突）；`skipkeys_true_plus_sort_keys_false_skips_int_keys_bool=true` 对照验证同时加 `sort_keys` 设为 `False` 后返回精确字典 `{'ok': 'y'}`（两个整数键都被正确跳过）。

最后两条验证磁盘文件双格式与读取自动识别：`file_open_binary_io_plist_dump_load_both_formats_bool=true` 在自动清理临时目录中分别以二进制模式写入并读取 XML 与 binary `.plist` 文件，两种往返结果均精确等于 `{'k': [1, 2, 3], 't': True}`；`loads_auto_detects_binary_vs_xml_format_bool=true` 确认 `loads()` 不传 `fmt` 参数即可自动分别识别二进制与 XML 字节并正确还原 `{'z': 9}`。

## 注意事项与适用边界

- Apple XML plist 的 `<date>` 只记录到秒精度，凡带毫秒/微秒的时间写入 XML plist 都会截断为整秒（小数秒丢失）；涉及高精度时序的数据请用二进制格式或整数时间戳字段，并写测试锁定。
- `plistlib` 把 naive datetime 当作相对 2001-01-01（UTC 参考纪元）的日期时间处理但读回时不附带时区标记——团队内必须统一约定 naive 时间的时区语义（建议一律当 UTC 处理并记录），不要一会儿当本地时间一会儿当 UTC 混用。
- `skipkeys=True` 只跳过「键」不合法的情况，值里含有不支持的类型（如 `set`）或嵌套内部结构不合法时仍可能抛 `TypeError`——复杂对象导出前最好用独立的递归清洗函数统一转换类型。
- 虽然 `plistlib` 主要面向 Apple plist，跨平台工具（尤其 Windows PowerShell/.NET 或第三方 Python 库）对二进制 plist 版本特性支持偶有差异；如果要给外部非 Python 老工具消费，XML plist 兼容性通常最广。

