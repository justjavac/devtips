---
title: Python binascii 底层编解码与校验原语：异常边界、strict_mode 与 UU 容错实测
slug: python-binascii-hex-base64-uu-crc-errors
summary: 实测 binascii 编码、CRC 初值与 UU 异常边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-28'
publishedAt: '2026-09-28'
tags:
- python
- binascii
- base64
- crc32
- uuencode
---

binascii 把十六进制、Base64、CRC 校验和 UU 编码压缩成轻量 C 原语，实测它们在异常继承、填充容错和行边界上的细节与高层封装并不等同。

十六进制与 Base64 部分，`b2a_hex` 与 `hexlify` 输出一致的小写 hex `bytes` 但非同一函数对象；`a2b_hex` 对奇数长度报 `Odd-length string`、对非法字符报 `Non-hexadecimal digit found`，`binascii.Error` 继承 `ValueError`，而 `bytes.fromhex` 的报错才带 `fromhex()` 字样。`b2a_base64` 默认带末尾换行且不折行，`a2b_base64` 默认忽略非字母表字符，开启 `strict_mode` 后连换行与填充后尾随字节都拒绝。

CRC 与 UU 部分，`crc32` 标准向量 `123456789` 结果为 `0xcbf43926`（十进制 3421780262），初值按 32 位截断；`crc_hqx` 初值必填并按 16 位截断，初值 `0` 与 `0xffff` 对应 `0x31c3` 与 `0x29b1`。UU 编码单块上限 45 字节，首字符用空格到 `M` 表示长度，`backtick` 把补齐空格换成反引号以防裁剪。

最反直觉的是：Python 3.13.10 上 `a2b_uu` 实测签名只有 `(data, /)`，没有 `quiet` 参数，传 quiet=True 直接抛 `TypeError`；`b2a_hex` 也无法用 `inspect.signature` 自省。以上结论均经纯内存实机验证。

## 操作与核心参数

下面这段核心示例在纯内存中演示十六进制编码分隔符、奇偶长度报错差异、`binascii.Error` 与 `ValueError` 的继承关系、`b2a_base64` 换行与折行行为、`strict_mode` 开启后的精确报错文本、CRC32 与 CRC-HQX 标准向量，以及 UU 编码块上限和 `a2b_uu` 参数签名，所有输出均为 ASCII 文本。

把代码保存为 `binascii_core.py` 后直接用 Python 3.13 运行即可（全程只操作 bytes 与 str，不读写磁盘文件）：

```python
import binascii
import inspect

def show_err(fn):
    try:
        r = fn()
        return 'OK ' + ascii(r)
    except Exception as e:
        mod = type(e).__module__
        return f'{mod}.{type(e).__name__}: {e}'

print('b2a_hex(00 ab ff) =', ascii(binascii.b2a_hex(b'\x00\xab\xff')))
print('b2a_hex sep colon =', ascii(binascii.b2a_hex(b'\xb9\x01\xef', ':')))
print('a2b_hex mixed case =', ascii(binascii.a2b_hex('00AbFf')))
print('hexlify is b2a_hex object =', binascii.hexlify is binascii.b2a_hex)
print('a2b_hex odd length =', show_err(lambda: binascii.a2b_hex(b'abg')))
print('a2b_hex non-hex =', show_err(lambda: binascii.a2b_hex(b'abgg')))
print('binascii.Error is ValueError subclass =', issubclass(binascii.Error, ValueError))
print('bytes.fromhex bad char =', show_err(lambda: bytes.fromhex('abgg')))
try:
    inspect.signature(binascii.b2a_hex)
except ValueError as e:
    print('inspect.signature(b2a_hex) -> ValueError')

print('b2a_base64 default =', ascii(binascii.b2a_base64(b'hello')))
print('b2a_base64 newline off =', ascii(binascii.b2a_base64(b'hello', newline=False)))
print('b2a_base64 empty =', ascii(binascii.b2a_base64(b'')))
long_b64 = binascii.b2a_base64(b'a' * 100)
print('b2a_base64 100 bytes output len and LF count =', len(long_b64), long_b64.count(b'\n'))
print('a2b_base64 loose dirty input =', ascii(binascii.a2b_base64(b'aG Vs\nbG8=\n')))
print('a2b_base64 strict inner LF =', show_err(lambda: binascii.a2b_base64(b'aGVs\nbG8=', strict_mode=True)))
print('a2b_base64 strict trailing LF after pad =', show_err(lambda: binascii.a2b_base64(b'aGVsbG8=\n', strict_mode=True)))
print('a2b_base64 strict non-zero pad bits Zh== =', ascii(binascii.a2b_base64(b'Zh==', strict_mode=True)))

print('crc32(123456789) hex and dec =', hex(binascii.crc32(b'123456789')), binascii.crc32(b'123456789'))
print('crc32 incremental equals whole =', binascii.crc32(b'world', binascii.crc32(b'hello')) == binascii.crc32(b'helloworld'))
print('crc_hqx init 0x0000 and 0xffff =', hex(binascii.crc_hqx(b'123456789', 0)), hex(binascii.crc_hqx(b'123456789', 0xffff)))

print('b2a_uu empty and backtick =', ascii(binascii.b2a_uu(b'')), ascii(binascii.b2a_uu(b'', backtick=True)))
print('b2a_uu 1 byte a =', ascii(binascii.b2a_uu(b'a')), 'backtick =', ascii(binascii.b2a_uu(b'a', backtick=True)))
enc45 = binascii.b2a_uu(b'x' * 45)
print('b2a_uu 45 bytes first char and total len =', ascii(enc45[:1]), len(enc45))
print('b2a_uu 46 bytes error =', show_err(lambda: binascii.b2a_uu(b'x' * 46)))
print('a2b_uu signature =', str(inspect.signature(binascii.a2b_uu)))
print('a2b_uu with quiet=True =', show_err(lambda: binascii.a2b_uu(b' \n', quiet=True)))
```

| 调用与排错要点 | 本机实测行为与精确数值 | 调用与排错要点 |
|---|---|---|
| b2a_hex 与 hexlify | 返回小写 hex 字节串；支持 sep 与 bytes_per_sep，正数从右分组负数从左分组 | 两者是不同函数对象但结果一致；sep 长度必须为 1 否则抛 ValueError |
| a2b_hex 与 unhexlify | 奇数长度报 Odd-length string，偶数非法字符报 Non-hexadecimal digit found | 长度检查优先于字符检查；非 ASCII 的 str 抛 ValueError 而非 binascii.Error |
| b2a_base64 的 newline | 默认 newline 为 True 在末尾加 LF；空输入默认输出单换行，关闭后为空 bytes | 单行编码不折行：100 字节输入编成 136 个字母加 1 个换行共 137 字节 |
| a2b_base64 的 strict_mode | 默认跳过非字母表字符并容忍填充后多余字节；开启后非字母表字符报 Only base64 data is allowed | strict_mode 为仅关键字参数；开启后填充后的换行也报 Excess data after padding |
| crc32 与 crc_hqx 初值 | crc32 初值默认 0 按 32 位截断；crc_hqx 初值必填且按 16 位无符号掩码截断 | 两者都是位置参数不可写关键字名；分块递增计算的中间初值可直接串联传递 |
| b2a_uu 与 a2b_uu | b2a_uu 单次最多 45 字节、支持 backtick 关键字；a2b_uu 签名仅为 (data, /) | a2b_uu 在 3.13.10 无 quiet 参数；传第二位置参数或 quiet 关键字都抛 TypeError |

## 解析混合编码固件清单并区分脏数据的容错与严格模式

假设你在处理一份嵌入式工具链导出的文本清单：里面既有寄存器转储里的十六进制串（偶尔混入奇数位半字节或复制时多出的字符），又有单行 Base64 编码的配置块（有的来自 MIME 邮件被折行并夹带空格，有的来自接口要求严格单行、不允许任何多余字符），末尾还有 CRC32 校验值与一段从老式邮件附件摘出来的 UU 编码行。直接拿一套默认参数一把梭，最常见的结果是「能解开但解错了」或者「明明格式干净却报错」，而这两类失败的根源完全不同。

先说十六进制这一段。当输入为 `abg` 这种三个字符里既有非 hex 字符又是奇数长度时，实测 `a2b_hex` 报的是 `Odd-length string` 而不是非 hex 字符错误，说明底层先做长度奇偶判断再做字符映射。如果你的业务校验流程只捕获 `ValueError` 以为能兜住所有格式错误，这里恰好能兜住（因为 `binascii.Error` 继承 `ValueError`），但如果你打印统一的「非十六进制」提示，就会把奇数截断误判成非法字符。反过来，`bytes.fromhex` 不仅允许字符串里夹空白字符跳过（实测字符串 ab cd 会跳过空格解成两字节），报错文本还会写明出错位置，例如 `non-hexadecimal number found in fromhex() arg at position 2`，排查时不要把这两套报错体系混为一谈。

Base64 部分更考验对传输链路的了解。来自邮件正文的 Base64 常被按 76 列折行并带换行，用 `a2b_base64` 默认模式解码夹带空格与换行的字节串会得到正确的 `hello` 字节值；可一旦把 `strict_mode` 设为 `True`，同样的折行输入立刻抛 `Only base64 data is allowed`。更反直觉的是，哪怕数据字符完全合法，只要末尾填充等号之后多了一个换行，严格模式也会报 `Excess data after padding`，而默认模式却照常解出 `hello`。另外实测 `strict_mode` 并不检查填充位的零值规范性，非规范末组 Zh== 在两种模式下都解成字节 `f`。因此严格模式不是安全万能开关，调用方必须明确知道对端产出是否本身就不含换行。

CRC 校验部分建议用两段不同实现交叉验证：标准库 `crc32` 走 32 位反射多项式算法，初值传 `-1` 与传 `0xffffffff` 结果完全一致，把数据切成任意块后把上一次返回值当下一次初值传入，结果与一次性算整段完全相等；而 `crc_hqx` 是非反射的 CRC-CCITT 算法，初值只保留低 16 位，传 `0x12345` 与传 `0x2345` 等价。UU 部分最稳妥的做法是发送端按 45 字节切块逐行调用 `b2a_uu`，接收端按物理行逐行调用 `a2b_uu`，不要把多行拼成一个字节串一次性塞进去——实测把两行 UU 编码拼在一起传入会直接抛 `Trailing garbage`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import binascii
import inspect
import warnings

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


def err_info(fn):
    try:
        fn()
        return None
    except Exception as e:
        return (type(e), str(e), isinstance(e, ValueError))


def crc32_ref(data, crc=0):
    c = (crc & 0xFFFFFFFF) ^ 0xFFFFFFFF
    for b in data:
        c ^= b
        for _ in range(8):
            if c & 1:
                c = (c >> 1) ^ 0xEDB88320
            else:
                c >>= 1
    return (c ^ 0xFFFFFFFF) & 0xFFFFFFFF


def crc_hqx_ref(data, crc):
    c = crc & 0xFFFF
    for b in data:
        c ^= b << 8
        for _ in range(8):
            if c & 0x8000:
                c = ((c << 1) ^ 0x1021) & 0xFFFF
            else:
                c = (c << 1) & 0xFFFF
    return c


add('hex_aliases_distinct_objects_same_lowercase_bytes_output', lambda: (
    binascii.hexlify is not binascii.b2a_hex
    and binascii.unhexlify is not binascii.a2b_hex
    and binascii.b2a_hex(b'\x00\xab\xff') == b'00abff'
    and binascii.hexlify(b'\x00\xab\xff') == b'00abff'
    and binascii.a2b_hex('00ABff') == b'\x00\xab\xff'
    and binascii.unhexlify(b'00ABff') == b'\x00\xab\xff'
    and type(binascii.b2a_hex(b'\x01')) is bytes
    and type(binascii.a2b_hex(b'01')) is bytes
    and binascii.b2a_hex(b'') == b'' and binascii.a2b_hex(b'') == b''
))


def c_b2a_hex_sep():
    sig_ok = False
    try:
        inspect.signature(binascii.b2a_hex)
    except ValueError:
        sig_ok = True
    bad_sep = err_info(lambda: binascii.b2a_hex(b'ab', '::'))
    return (
        sig_ok and str(inspect.signature(binascii.a2b_hex)) == '(hexstr, /)'
        and binascii.b2a_hex(b'\xb9\x01\xef', ':') == b'b9:01:ef'
        and binascii.b2a_hex(b'\xb9\x01\xef', b'_', 2) == b'b9_01ef'
        and binascii.b2a_hex(b'\xb9\x01\xef\xab', b'-', -1) == b'b9-01-ef-ab'
        and binascii.b2a_hex(b'\xb9\x01\xef\xab', b':', 2) == b'b901:efab'
        and binascii.b2a_hex(b'\xb9\x01', sep=':') == b'b9:01'
        and bad_sep is not None and bad_sep[0] is ValueError and bad_sep[1] == 'sep must be length 1.'
    )
add('b2a_hex_sep_and_bytes_per_sep_positive_right_negative_left', c_b2a_hex_sep)


def c_a2b_hex_errors():
    e1 = err_info(lambda: binascii.a2b_hex(b'abc'))
    e2 = err_info(lambda: binascii.a2b_hex(b'abgg'))
    e3 = err_info(lambda: binascii.a2b_hex(b'abg'))
    return (
        issubclass(binascii.Error, ValueError)
        and binascii.Error.__mro__[1] is ValueError
        and e1 is not None and e1[0] is binascii.Error and e1[1] == 'Odd-length string' and e1[2]
        and e2 is not None and e2[0] is binascii.Error and e2[1] == 'Non-hexadecimal digit found' and e2[2]
        and e3 is not None and e3[1] == 'Odd-length string'
        and all('fromhex' not in e[1] for e in (e1, e2, e3) if e is not None)
    )
add('a2b_hex_odd_vs_nonhex_messages_and_error_is_valueerror', c_a2b_hex_errors)


def c_fromhex_vs_binascii():
    e1 = err_info(lambda: bytes.fromhex('abgg'))
    e2 = err_info(lambda: bytes.fromhex('abc'))
    e3 = err_info(lambda: binascii.a2b_hex('\u4e2d'))
    e4 = err_info(lambda: binascii.b2a_hex('ab'))
    return (
        e1 is not None and e1[0] is ValueError and e1[0] is not binascii.Error
        and e1[1] == 'non-hexadecimal number found in fromhex() arg at position 2'
        and e2 is not None and e2[1] == 'non-hexadecimal number found in fromhex() arg at position 3'
        and e3 is not None and e3[0] is ValueError and e3[1] == 'string argument should contain only ASCII characters'
        and e4 is not None and e4[0] is TypeError and not e4[2]
        and bytes.fromhex('ab cd') == b'\xab\xcd'
    )
add('bytes_fromhex_message_contains_fromhex_and_ascii_str_rules', c_fromhex_vs_binascii)


def c_b2a_base64():
    enc100 = binascii.b2a_base64(b'a' * 100)
    enc57 = binascii.b2a_base64(b'a' * 57)
    return (
        str(inspect.signature(binascii.b2a_base64)) == '(data, /, *, newline=True)'
        and binascii.b2a_base64(b'hello') == b'aGVsbG8=\n'
        and binascii.b2a_base64(b'hello', newline=False) == b'aGVsbG8='
        and binascii.b2a_base64(b'') == b'\n'
        and binascii.b2a_base64(b'', newline=False) == b''
        and len(enc100) == 137 and enc100.count(b'\n') == 1 and enc100.endswith(b'\n')
        and len(binascii.b2a_base64(b'a' * 100, newline=False)) == 136
        and len(enc57) == 77 and enc57.count(b'\n') == 1
    )
add('b2a_base64_newline_default_empty_and_no_76_col_wrap', c_b2a_base64)


def c_a2b_base64_default_vs_strict():
    e_nl = err_info(lambda: binascii.a2b_base64(b'aGVs\nbG8=', strict_mode=True))
    e_bang = err_info(lambda: binascii.a2b_base64(b'aG!V', strict_mode=True))
    e_sp = err_info(lambda: binascii.a2b_base64(b'aG Vs', strict_mode=True))
    e_pos = err_info(lambda: binascii.a2b_base64(b'aGVsbG8=', True))
    return (
        str(inspect.signature(binascii.a2b_base64)) == '(data, /, *, strict_mode=False)'
        and binascii.a2b_base64(b'aG Vs\nbG8=\n') == b'hello'
        and binascii.a2b_base64(b'aGVsbG8=\n') == b'hello'
        and binascii.a2b_base64(b'aGVsbG8=!!!') == b'hello'
        and binascii.a2b_base64(b'aGVsbG8=', strict_mode=True) == b'hello'
        and all(e is not None and e[0] is binascii.Error and e[1] == 'Only base64 data is allowed' for e in (e_nl, e_bang, e_sp))
        and e_pos is not None and e_pos[0] is TypeError
    )
add('a2b_base64_default_ignores_junk_strict_rejects_nonalphabet', c_a2b_base64_default_vs_strict)


def c_a2b_base64_padding_and_excess():
    long_msg = 'Invalid base64-encoded string: number of data characters (1) cannot be 1 more than a multiple of 4'
    e_ex1 = err_info(lambda: binascii.a2b_base64(b'aGVsbG8=\n', strict_mode=True))
    e_ex2 = err_info(lambda: binascii.a2b_base64(b'aGVsbG8=AAAA', strict_mode=True))
    e_pad1 = err_info(lambda: binascii.a2b_base64(b'aGVsbG8'))
    e_pad2 = err_info(lambda: binascii.a2b_base64(b'aGVsbG8', strict_mode=True))
    e_weird = err_info(lambda: binascii.a2b_base64(b'a==='))
    return (
        all(e is not None and e[1] == 'Excess data after padding' for e in (e_ex1, e_ex2))
        and e_pad1 is not None and e_pad1[1] == 'Incorrect padding'
        and e_pad2 is not None and e_pad2[1] == 'Incorrect padding'
        and e_weird is not None and e_weird[1] == long_msg
        and binascii.a2b_base64(b'Zh==', strict_mode=True) == b'f'
        and binascii.a2b_base64(b'Zh==') == b'f'
    )
add('a2b_base64_strict_excess_after_padding_and_padding_errors', c_a2b_base64_padding_and_excess)


def c_crc32():
    datasets = [b'', b'123456789', b'hello world', bytes(range(256))]
    inits = [0, 1, 0xffffffff, 0x12345678]
    ref_ok = all(binascii.crc32(d, i) == crc32_ref(d, i) for d in datasets for i in inits)
    e_kw = err_info(lambda: binascii.crc32(b'abc', crc=1))
    return (
        binascii.crc32(b'123456789') == 0xcbf43926 == 3421780262
        and binascii.crc32(b'') == 0 and ref_ok
        and binascii.crc32(b'abc', -1) == binascii.crc32(b'abc', 0xffffffff)
        and binascii.crc32(b'world', binascii.crc32(b'hello')) == binascii.crc32(b'helloworld')
        and e_kw is not None and e_kw[0] is TypeError
    )
add('crc32_known_vector_and_pure_python_bitwise_reference', c_crc32)


def c_crc_hqx():
    datasets = [b'', b'123456789', b'hello', bytes(range(256))]
    inits = [0, 0xffff, 0x1234, 1]
    ref_ok = all(binascii.crc_hqx(d, i) == crc_hqx_ref(d, i) for d in datasets for i in inits)
    e_missing = err_info(lambda: binascii.crc_hqx(b'abc'))
    e_kw = err_info(lambda: binascii.crc_hqx(b'abc', crc=1))
    return (
        binascii.crc_hqx(b'123456789', 0) == 0x31c3 == 12739
        and binascii.crc_hqx(b'123456789', 0xffff) == 0x29b1 == 10673
        and ref_ok
        and binascii.crc_hqx(b'abc', 0x12345) == binascii.crc_hqx(b'abc', 0x2345)
        and binascii.crc_hqx(b'abc', -1) == binascii.crc_hqx(b'abc', 0xffff)
        and e_missing is not None and e_missing[0] is TypeError
        and e_kw is not None and e_kw[0] is TypeError
    )
add('crc_hqx_initial_value_vectors_bitwise_reference_and_16bit_mask', c_crc_hqx)


def c_uu_basic():
    raw = bytes(range(256)) + b'\x00\xfftail'
    chunks = [raw[i:i + 45] for i in range(0, len(raw), 45)]
    rt_space = b''.join(binascii.a2b_uu(binascii.b2a_uu(c, backtick=False)) for c in chunks) == raw
    rt_bt = b''.join(binascii.a2b_uu(binascii.b2a_uu(c, backtick=True)) for c in chunks) == raw
    e46 = err_info(lambda: binascii.b2a_uu(b'a' * 46))
    e_quiet = err_info(lambda: binascii.a2b_uu(b' \n', quiet=True))
    enc45 = binascii.b2a_uu(b'a' * 45)
    return (
        str(inspect.signature(binascii.b2a_uu)) == '(data, /, *, backtick=False)'
        and str(inspect.signature(binascii.a2b_uu)) == '(data, /)'
        and e_quiet is not None and e_quiet[0] is TypeError
        and binascii.b2a_uu(b'') == b' \n'
        and binascii.b2a_uu(b'', backtick=True) == b'`\n'
        and binascii.b2a_uu(b'a') == b'!80  \n'
        and binascii.b2a_uu(b'a', backtick=True) == b'!80``\n'
        and len(enc45) == 62 and enc45[:1] == b'M'
        and e46 is not None and e46[0] is binascii.Error and e46[1] == 'At most 45 bytes at once'
        and rt_space and rt_bt
    )
add('uu_signatures_no_quiet_param_basic_line_encoding_and_roundtrip', c_uu_basic)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
hex_aliases_distinct_objects_same_lowercase_bytes_output=true
b2a_hex_sep_and_bytes_per_sep_positive_right_negative_left=true
a2b_hex_odd_vs_nonhex_messages_and_error_is_valueerror=true
bytes_fromhex_message_contains_fromhex_and_ascii_str_rules=true
b2a_base64_newline_default_empty_and_no_76_col_wrap=true
a2b_base64_default_ignores_junk_strict_rejects_nonalphabet=true
a2b_base64_strict_excess_after_padding_and_padding_errors=true
crc32_known_vector_and_pure_python_bitwise_reference=true
crc_hqx_initial_value_vectors_bitwise_reference_and_16bit_mask=true
uu_signatures_no_quiet_param_basic_line_encoding_and_roundtrip=true
```

![Python binascii 底层编解码与校验原语：异常边界、strict_mode 与 UU 容错实测 终端实测输出截图](/images/python-binascii-hex-base64-uu-crc-errors-output.png)

基础脚本在干净临时目录中运行，10 项内置断言全部为 true，退出码为 0 且没有任何标准错误输出。各项检查对应的实测机制与精确返回值如下：

- 别名对象与分隔参数：`hex_aliases_distinct_objects_same_lowercase_bytes_output` 确认 `hexlify` 和 `b2a_hex` 用 `is` 比较为 False，即它们是不同的内建函数对象，但对相同字节产出的十六进制小写 `bytes` 完全一致，`unhexlify` 与 `a2b_hex` 同理且都能接受大小写混合的 hex 输入。`b2a_hex_sep_and_bytes_per_sep_positive_right_negative_left` 进一步验证 `sep` 可传字符或单字节 bytes，`bytes_per_sep` 为正时从右侧数字节分组、为负时从左侧分组；同时 `inspect.signature(b2a_hex)` 抛 `ValueError`，而 `sep` 长度传 2 时抛消息为 `sep must be length 1.` 的 `ValueError`。
- 十六进制异常细节：`a2b_hex_odd_vs_nonhex_messages_and_error_is_valueerror` 固定了两条精确报错消息与优先级——长度为 3 的 `abc` 和 `abg` 都报 `Odd-length string`，长度为 4 的 `abgg` 报 `Non-hexadecimal digit found`，且它们的类型精确等于 `binascii.Error`、同时是 `ValueError` 的实例，`binascii.Error.__mro__` 的第二项正是 `ValueError`。`bytes_fromhex_message_contains_fromhex_and_ascii_str_rules` 对比了 `bytes.fromhex`：它对 `abgg` 抛纯 `ValueError`（不是 `binascii.Error`），消息为 `non-hexadecimal number found in fromhex() arg at position 2`，这里才出现 `fromhex()` 字样；此外给 `a2b_hex` 传非 ASCII 字符串会抛消息为 `string argument should contain only ASCII characters` 的 `ValueError`，给 `b2a_hex` 传文本字符串则抛 `TypeError`。
- Base64 编码与宽松解码：`b2a_base64_newline_default_empty_and_no_76_col_wrap` 验证了默认参数 `newline` 为 True 时连空字节输入都会输出一个换行字节，关闭 `newline` 后空输入返回空字节串；100 字节输入默认编成 136 个字母加 1 个换行共 137 字节，57 字节输入编成 76 个字母加换行共 77 字节，全程不折行。`a2b_base64_default_ignores_junk_strict_rejects_nonalphabet` 显示默认模式能忽略空格与换行，也能忽略填充后的感叹号串；而严格模式下数据中间换行、感叹号或空格统一报 `Only base64 data is allowed`，把 `strict_mode` 当第二个位置参数传还会直接抛 `TypeError`。
- Base64 严格填充与 CRC 标准向量：`a2b_base64_strict_excess_after_padding_and_padding_errors` 证明填充之后多出的换行或 `AAAA` 在严格模式下都报 `Excess data after padding`，而缺少填充的 `aGVsbG8` 报 `Incorrect padding`，非规范填充位 Zh== 在严格与宽松模式下都解码为单字节 `f`。`crc32_known_vector_and_pure_python_bitwise_reference` 与 `crc_hqx_initial_value_vectors_bitwise_reference_and_16bit_mask` 不只比对了 `0xcbf43926`、`0x31c3`、`0x29b1` 常量，还用纯 Python 逐位多项式参考实现在多组数据与初值矩阵上交叉核对通过，并验证了关键字传初值抛 `TypeError`。
- UU 编码基础边界：`uu_signatures_no_quiet_param_basic_line_encoding_and_roundtrip` 固定了 `b2a_uu` 的签名含仅位置参数 `data` 与仅关键字参数 `backtick`（默认 False），而 `a2b_uu` 签名仅为 `(data, /)`，确认传 `quiet` 为 True 抛 `TypeError`；空输入默认编码为一个空格加换行两个 ASCII 字节（开启 `backtick` 后变为一个 0x60 反引号字符加换行），单字节字母 `a` 编码后长度为 8 字节且首字符为感叹号，45 字节满块首字符为 `M`、总长 62 字节，46 字节输入抛 `At most 45 bytes at once`，包含 0x00 到 0xff 全字节值的混合数据按 45 字节分块后两种模式均可无损还原。

## 常见报错与排查对照

binascii 的大部分异常都属于 `binascii.Error`（即 `ValueError` 的子类），但消息字符串差异很大；排错时应先区分是输入长度、字符集、填充位置还是参数签名层面的问题，避免把所有报错笼统归为一类而误删有效数据。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `binascii.Error: Odd-length string` | 十六进制字符串长度为奇数（如多删了一个半字节），长度检查先于字符合法性检查 | 先核对原始字节长度是否为偶数，确认是否在上游字符串拼接或截断时丢了半个字节 |
| `Non-hexadecimal digit found` 与 fromhex 报错并存 | 混用了 `a2b_hex` 与 `bytes.fromhex` 两套接口，前者消息短且无位置，后者报 position | 按使用的接口分别匹配错误消息；需要跳过空白分隔时用 `bytes.fromhex` |
| `Only base64 data is allowed` 在换行数据上出现 | 对带 MIME 折行或末尾换行的输入打开了 `strict_mode`，严格模式禁止任何非字母表字节 | 确认上游是否含换行：可信内部单行数据才用严格模式，邮件来源先用默认模式 |
| `Excess data after padding` 仅在严格模式出现 | Base64 的填充等号结束后仍有换行、空格或其他字符，默认模式忽略而严格模式拒绝 | 逐行处理并在送严格解码前检查填充后不应有任何尾随字节，不要用粗暴截断删内部数据 |
| `At most 45 bytes at once` 或 `Trailing garbage` | 前者单次传给 `b2a_uu` 超过 45 字节；后者把多行 UU 拼成一行传入或行尾有多余非空字符 | 编码前按 45 字节步长切片逐块编码；解码按物理行迭代每行单独调用 `a2b_uu` |
| `TypeError` 提示不接受关键字参数 | 给位置参数-only 函数传关键字参数（如 crc32 写初值关键字）或给 `a2b_uu` 传 `quiet` | 先查 `inspect.signature` 或按位置传参；`a2b_uu` 只接受 1 个参数，不要依赖 quiet 开关 |

## 进阶实测：UU 解码边界容错、Buffer 输入兼容与 CRC 分块等价性

进阶脚本把焦点放在最容易被文档一句话带过的解码端容错规则上：UU 编码中零字节在空格与反引号两种填充字符下的还原、缺少换行或 CRLF 行尾、多余尾部垃圾与非法控制字符的不同报错、短行被零字节补齐的真实表现，以及空字节串喂给 `a2b_uu` 时的特殊返回值。

此外还覆盖了 buffer 协议对象（`bytearray` 与 `memoryview`）输入、URL 安全字母表 `-` 与 `_` 在标准 Base64 下的实际遭遇、256 个单字节 CRC 全量位运算比对、37 字节不规则分块递增校验，以及 `binascii.Error` 与 `TypeError` 两条异常支线的严格区分。

```python
import binascii
import warnings

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


def err_info(fn):
    try:
        fn()
        return None
    except Exception as e:
        return (type(e), str(e))


def crc32_ref(data, crc=0):
    c = (crc & 0xFFFFFFFF) ^ 0xFFFFFFFF
    for b in data:
        c ^= b
        for _ in range(8):
            c = ((c >> 1) ^ 0xEDB88320) if (c & 1) else (c >> 1)
    return (c ^ 0xFFFFFFFF) & 0xFFFFFFFF


def crc_hqx_ref(data, crc):
    c = crc & 0xFFFF
    for b in data:
        c ^= b << 8
        for _ in range(8):
            c = ((c << 1) ^ 0x1021) & 0xFFFF if (c & 0x8000) else ((c << 1) & 0xFFFF)
    return c


add('uu_zero_byte_uses_space_or_backtick_padding_both_decode_same', lambda: (
    binascii.b2a_uu(b'\x00') == b'!    \n'
    and binascii.b2a_uu(b'\x00', backtick=True) == b'!````\n'
    and binascii.a2b_uu(b'!    \n') == b'\x00'
    and binascii.a2b_uu(b'!````\n') == b'\x00'
    and binascii.a2b_uu(b'!   \n') == b'\x00'
    and binascii.a2b_uu(b'!    \r\n') == b'\x00'
    and binascii.a2b_uu(b'!    ') == b'\x00'
))


def c_uu_line_endings_and_empty():
    line = binascii.b2a_uu(b'hello')
    return (
        line == b'%:&5L;&\\ \n'
        and binascii.a2b_uu(line) == b'hello'
        and binascii.a2b_uu(line[:-1]) == b'hello'
        and binascii.a2b_uu(line[:-1] + b'\r\n') == b'hello'
        and binascii.a2b_uu(line[:-1] + b' \n') == b'hello'
        and binascii.a2b_uu(b' \n') == b''
        and binascii.a2b_uu(b'`\n') == b''
        and binascii.a2b_uu(b'`') == b''
    )
add('a2b_uu_accepts_missing_lf_crlf_and_trailing_space', c_uu_line_endings_and_empty)


def c_uu_trailing_garbage():
    line = binascii.b2a_uu(b'hello')
    cases = [
        lambda: binascii.a2b_uu(b'!80  Z\n'),
        lambda: binascii.a2b_uu(line[:-1] + b'\t\n'),
        lambda: binascii.a2b_uu(b' 8F`Q\n'),
        lambda: binascii.a2b_uu(line + binascii.b2a_uu(b'world')),
    ]
    errs = [err_info(f) for f in cases]
    return all(e is not None and e[0] is binascii.Error and e[1] == 'Trailing garbage' for e in errs)
add('a2b_uu_rejects_trailing_garbage_with_exact_message', c_uu_trailing_garbage)


def c_uu_illegal_vs_short():
    e_tab = err_info(lambda: binascii.a2b_uu(b'!\t8F\n'))
    e_ctrl = err_info(lambda: binascii.a2b_uu(b'!\x1f8F`Q\n'))
    return (
        e_tab == (binascii.Error, 'Illegal char')
        and e_ctrl == (binascii.Error, 'Illegal char')
        and binascii.a2b_uu(b'!\n') == b'\x00'
        and binascii.a2b_uu(b'#8F\n') == b'b`\x00'
        and binascii.a2b_uu(b'') == b'\x00' * 32
        and binascii.a2b_uu(b'\n') == b'\x00' * 42
    )
add('a2b_uu_illegal_char_vs_short_body_zero_fill', c_uu_illegal_vs_short)


def c_uu_arg_types():
    e_kw = err_info(lambda: binascii.a2b_uu(b' \n', quiet=True))
    e_two = err_info(lambda: binascii.a2b_uu(b' \n', True))
    e_uni = err_info(lambda: binascii.a2b_uu('\u4e2d\n'))
    s = binascii.b2a_uu(b'abc').decode('ascii')
    return (
        e_kw == (TypeError, 'binascii.a2b_uu() takes no keyword arguments')
        and e_two == (TypeError, 'binascii.a2b_uu() takes exactly one argument (2 given)')
        and e_uni == (ValueError, 'string argument should contain only ASCII characters')
        and binascii.a2b_uu(s) == b'abc'
        and type(binascii.a2b_uu(s)) is bytes
    )
add('a2b_uu_no_quiet_keyword_and_exactly_one_positional_arg', c_uu_arg_types)


def c_uu_boundaries():
    e46 = err_info(lambda: binascii.b2a_uu(b'x' * 46))
    raw = bytes((i * 7) & 0xFF for i in range(200))
    chunks = [raw[i:i + 45] for i in range(0, len(raw), 45)]
    lens = [len(c) for c in chunks]
    expected_first = [bytes([(len(c) + 32) if len(c) else 32]) for c in chunks]
    lines = [binascii.b2a_uu(c, backtick=False) for c in chunks]
    return (
        len(chunks) == 5 and lens == [45, 45, 45, 45, 20]
        and binascii.b2a_uu(b'a' * 44)[:1] == b'L'
        and binascii.b2a_uu(b'a' * 45)[:1] == b'M'
        and [ln[:1] for ln in lines] == expected_first
        and all(len(ln) == 1 + ((len(c) + 2) // 3) * 4 + 1 for ln, c in zip(lines, chunks))
        and b''.join(binascii.a2b_uu(ln) for ln in lines) == raw
        and e46 == (binascii.Error, 'At most 45 bytes at once')
        and isinstance(e46, tuple) and issubclass(e46[0], ValueError)
    )
add('b2a_uu_45_byte_boundary_length_char_and_multiline_chunks', c_uu_boundaries)


def c_hex_buffers_and_case():
    e_int = err_info(lambda: binascii.a2b_hex(12))
    return (
        binascii.a2b_hex(bytearray(b'00aB')) == b'\x00\xab'
        and binascii.a2b_hex(memoryview(b'00ab')) == b'\x00\xab'
        and binascii.b2a_hex(memoryview(b'\x00\xab')) == b'00ab'
        and binascii.b2a_hex(bytearray(b'\xde\xad\xbe\xef')) == b'deadbeef'
        and binascii.a2b_hex('DeAdBeEf') == b'\xde\xad\xbe\xef'
        and binascii.a2b_hex('deadbeef') == bytes.fromhex('deadbeef')
        and e_int is not None and e_int[0] is TypeError
    )
add('hex_buffer_protocol_inputs_and_case_insensitive_decode', c_hex_buffers_and_case)


def c_base64_urlsafe_and_buffers():
    e_def = err_info(lambda: binascii.a2b_base64(b'-_8='))
    e_strict = err_info(lambda: binascii.a2b_base64(b'-_8=', strict_mode=True))
    long_msg = 'Invalid base64-encoded string: number of data characters (1) cannot be 1 more than a multiple of 4'
    return (
        e_def == (binascii.Error, long_msg)
        and e_strict == (binascii.Error, 'Only base64 data is allowed')
        and binascii.b2a_base64(bytearray(b'abc')) == b'YWJj\n'
        and binascii.a2b_base64(bytearray(b'aGVsbG8='), strict_mode=True) == b'hello'
        and err_info(lambda: binascii.a2b_base64(123)) is not None
        and err_info(lambda: binascii.a2b_base64(123))[0] is TypeError
    )
add('base64_urlsafe_chars_skipped_loose_strict_and_buffers', c_base64_urlsafe_and_buffers)


def c_crc_single_bytes_and_chunking():
    singles32 = all(binascii.crc32(bytes([i])) == crc32_ref(bytes([i])) for i in range(256))
    singles16 = all(binascii.crc_hqx(bytes([i]), 0) == crc_hqx_ref(bytes([i]), 0) for i in range(256))
    data = bytes(range(256)) * 3
    c32 = 0xdeadbeef
    c16 = 0x1234
    for i in range(0, len(data), 37):
        part = data[i:i + 37]
        c32 = binascii.crc32(part, c32)
        c16 = binascii.crc_hqx(part, c16)
    return (
        singles32 and singles16
        and c32 == binascii.crc32(data, 0xdeadbeef)
        and c16 == binascii.crc_hqx(data, 0x1234)
        and binascii.crc32(bytearray(b'abc')) == binascii.crc32(b'abc')
        and binascii.crc_hqx(bytearray(b'abc'), 0xffff) == binascii.crc_hqx(b'abc', 0xffff)
        and binascii.crc32(b'') == 0 and binascii.crc_hqx(b'', 0x9999) == 0x9999
    )
add('crc_single_bytes_and_incremental_chunking_match_reference', c_crc_single_bytes_and_chunking)


def c_error_hierarchy_consistency():
    funcs = [
        lambda: binascii.a2b_hex(b'abc'),
        lambda: binascii.a2b_hex(b'zz'),
        lambda: binascii.a2b_base64(b'aG!V', strict_mode=True),
        lambda: binascii.a2b_base64(b'abc'),
        lambda: binascii.b2a_uu(b'a' * 46),
        lambda: binascii.a2b_uu(b'!80  Z\n'),
        lambda: binascii.a2b_uu(b'!\t8F\n'),
    ]
    all_bin_err = True
    for f in funcs:
        try:
            f()
            all_bin_err = False
        except Exception as e:
            if not (type(e) is binascii.Error and isinstance(e, ValueError) and not isinstance(e, TypeError)):
                all_bin_err = False
    type_errs = True
    for f in (lambda: binascii.b2a_hex('a'), lambda: binascii.crc32('abc'), lambda: binascii.crc_hqx(b'a', '0'), lambda: binascii.a2b_base64(123)):
        try:
            f()
            type_errs = False
        except Exception as e:
            if not (type(e) is TypeError and not isinstance(e, binascii.Error)):
                type_errs = False
    return all_bin_err and type_errs
add('binascii_error_is_valueerror_while_type_mismatch_is_typeerror', c_error_hierarchy_consistency)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
uu_zero_byte_uses_space_or_backtick_padding_both_decode_same=true
a2b_uu_accepts_missing_lf_crlf_and_trailing_space=true
a2b_uu_rejects_trailing_garbage_with_exact_message=true
a2b_uu_illegal_char_vs_short_body_zero_fill=true
a2b_uu_no_quiet_keyword_and_exactly_one_positional_arg=true
b2a_uu_45_byte_boundary_length_char_and_multiline_chunks=true
hex_buffer_protocol_inputs_and_case_insensitive_decode=true
base64_urlsafe_chars_skipped_loose_strict_and_buffers=true
crc_single_bytes_and_incremental_chunking_match_reference=true
binascii_error_is_valueerror_while_type_mismatch_is_typeerror=true
```

进阶脚本同样在独立沙盒中以退出码 0 跑完，10 个输出键全部为 true。下面解释这些容易被误判的结果背后的精确行为：

- 零字节与填充字符互换：`uu_zero_byte_uses_space_or_backtick_padding_both_decode_same` 显示单个零字节经 `b2a_uu` 默认编码为长度字符感叹号加四个空格再加换行（`!` 表示 1 字节，四个空格是补齐一个三位组产生的填充位），开启 `backtick` 后填充位变成四个反引号，但两种编码连同少一个空格的变体、CRLF 结尾与无换行版本传给 `a2b_uu` 都精确还原为单个零字节。`b2a_uu_45_byte_boundary_length_char_and_multiline_chunks` 进一步验证 44 字节首字符是 `L`、45 字节是 `M`，每行长度恰好是 1 个长度字符加 4 倍向上取整的组数再加 1 个换行，200 字节拆成 45、45、45、45、20 的五段后拼回完全一致。
- 行尾容忍与尾部垃圾的分界线：`a2b_uu_accepts_missing_lf_crlf_and_trailing_space` 确认 `hello` 的编码行不带末尾 LF、改成 CRLF 或在行尾补一个普通空格都能正常解码，长度字符为空格或反引号的零长度行返回空字节串。但只要行尾多出非空白的有效字符，或把两行编码拼在一起传入，`a2b_uu_rejects_trailing_garbage_with_exact_message` 验证它们一律抛 `binascii.Error` 且消息精确为 `Trailing garbage`——连在行尾多补一个制表符 tab 也会触发这条错误。
- 非法字符与短行补零：`a2b_uu_illegal_char_vs_short_body_zero_fill` 揭示了一个与直觉相反的点——行体里出现控制字符（如 tab 或 0x1f）时抛消息为 `Illegal char` 的 `binascii.Error`，但如果行体短于长度首字符要求的字符数，`a2b_uu` 不报错，而是把缺失的位当作零补齐（仅一个换行的行解出 1 个零字节）。更极端的是直接传空字节串会返回 32 个零字节，传单个换行字节会返回 42 个零字节，这源于 C 实现对首字节减 32 再按 63 取掩码的底层运算结果。
- 参数与 buffer 协议约束：`a2b_uu_no_quiet_keyword_and_exactly_one_positional_arg` 把几条异常消息逐字固定下来：传 `quiet` 关键字报 `binascii.a2b_uu() takes no keyword arguments`，传第二个位置参数报 `binascii.a2b_uu() takes exactly one argument (2 given)`，传非 ASCII 的文本串报 `string argument should contain only ASCII characters`；而 ASCII 文本形式的编码行可以直接传入并返回 `bytes`。`hex_buffer_protocol_inputs_and_case_insensitive_decode` 与 `base64_urlsafe_chars_skipped_loose_strict_and_buffers` 证明 `bytearray` 和 `memoryview` 都能作为输入缓冲，且 URL 安全字符 `-` 和 `_` 不属于标准 Base64 字母表：在默认模式下它们被当作噪声跳过导致有效数据字符只剩 1 个，报数据字符数模 4 余 1 的长错误，在严格模式下则直接报 `Only base64 data is allowed`。
- CRC 全字节与增量一致性及异常分层：`crc_single_bytes_and_incremental_chunking_match_reference` 对 0 到 255 全部单字节输入逐个比对纯 Python 位运算参考实现，并用固定步长 37 字节把全字节序列重复三次后的数据切片递增传入 `crc32` 与 `crc_hqx`，结果与一次性计算完全相等。最后的 `binascii_error_is_valueerror_while_type_mismatch_is_typeerror` 汇总验证：所有格式与编码类错误都精确是 `binascii.Error` 且属于 `ValueError` 分支，而所有输入类型不匹配（如给编码器传文本、给 CRC 传非缓冲类型）都精确抛 `TypeError` 且不属于 `binascii.Error`。

## 注意事项与适用边界

- `binascii.Error` 继承自 `ValueError`，因此业务代码写 `except ValueError` 会同时捕获参数值错误与编码格式错误；若需区分编码层失败与参数取值错误，应显式捕获 `binascii.Error` 并用精确类型判断或消息匹配进一步核对，不要只看异常基类。
- `b2a_base64` 的 `newline`、`strict_mode` 与 `b2a_uu` 的 `backtick` 都是仅关键字参数，`crc32` 与 `crc_hqx` 初值却只能按位置传；封装前先查签名，不要对 `b2a_hex` 依赖 `inspect.signature` 自省。
- `a2b_uu` 在 Python 3.13.10 没有 `quiet` 参数，且对短行会静默补零、对空字节串会返回 32 个零字节；处理不可信 UU 文本时必须先按物理行拆分、拒绝空行并核对首字符声明长度与实际行宽，再调用解码器，不能把整段多行文本直接塞给解码器。
- 标准库 `crc32` 返回 0 到 `0xffffffff` 之间的非负整数，`crc_hqx` 返回 0 到 `0xffff` 之间的整数；两者初值分别按 32 位和 16 位截断，与外部协议文档对不上时先核对初值约定（例如 `0xffff` 对应 `0x29b1` 还是 `0` 对应 `0x31c3`）与多项式方向。

