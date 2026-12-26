---
title: Python quopri  quoted-printable 编解码：软换行边界、header 下划线与容错解码细节
slug: python-quopri-quoted-printable-codecs
summary: 实测 quopri 编码开关、76 列软换行、header 模式与容错解码。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-02'
publishedAt: '2026-10-02'
tags:
- python
- quopri
- quoted-printable
- encoding
---

Python 标准库 quopri 做 quoted-printable 编解码时，默认不转义普通空格但一定转义行尾空格、tab 和等号、默认按 76 列插入软换行，而解码端对畸形转义和行尾孤等号的容错规则与直觉差异很大。

quoted-printable（QP）是 MIME 邮件正文与头部常见的编码方式：把非 ASCII 字节或特殊字节写成 `=XX` 两位大写十六进制，长行通过行尾加一个 `=` 再接换行符来实现「软换行」，解码时去掉这个 `=` 和换行符让内容重新连成一行。与 base64 会把全部字节重新编码不同，QP 保留了大部分可打印 ASCII 原文，邮件源码里肉眼可读性很好。

当你需要离线构造或解析 MIME 片段、调试邮件头部乱码或处理遗留系统的 QP 字符串时，标准库 quopri 只有 4 个主函数（`encode`、`decode`、`encodestring`、`decodestring`），但参数组合、返回类型和异常容错有不少反直觉细节：`encodestring` 拒绝 `str` 输入而 `decodestring` 却接受 ASCII `str` 并返回 `bytes`；行尾裸 `=` 在解码时被悄悄丢弃而不是报错；header 模式下空格变下划线、下划线本身编码为 `=5F`。

本篇在 Python 3.13.10 上对 quopri 的全部公开函数签名、常量类型、字节映射矩阵、折行精确边界、畸形序列容错、流式接口参数约束以及 `binascii` 别名关系做了实机验证。

## 操作与核心参数

下面这段核心代码演示了 `encodestring`/`decodestring` 与流式 `encode` 的对比、普通空格与行尾空白的不同待遇、header 模式的下划线互换、软换行长度与畸形输入解码行为，全程纯内存字节处理，不读写任何文件。

把内容保存为 `quopri_demo.py` 即可直接运行（所有输出均为 ASCII 可打印字符）：

```python
import io
import quopri

raw = b'trailing space \nnext\tline=x\n'
enc_default = quopri.encodestring(raw)
enc_tab = quopri.encodestring(raw, quotetabs=True)
enc_hdr = quopri.encodestring(b'file_name.txt with space', header=True)

print("default encode =", enc_default)
print("quotetabs=True =", enc_tab)
print("header encode =", enc_hdr)
print("header decode =", quopri.decodestring(enc_hdr, header=True))
print("default roundtrip =", quopri.decodestring(enc_default) == raw)

# 软换行与畸形转义解码
long_enc = quopri.encodestring(b'a' * 100)
print("soft break first line len =", len(long_enc.split(b"\n")[0]))
print("soft crlf/lf decode =", quopri.decodestring(b'ab=\r\ncd=\nef'))
print("bad hex and trailing = decode =", quopri.decodestring(b'bad=ZZand='))

# 流式接口：encode 的 quotetabs 是必填位置参数
src, dst = io.BytesIO(b'hello world'), io.BytesIO()
quopri.encode(src, dst, True)
print("stream encode out =", dst.getvalue())

# str 输入的不对称行为
try:
    quopri.encodestring("abc")
except TypeError as e:
    print("encodestring(str) -> TypeError:", str(e))
print("decodestring(ascii str) =", quopri.decodestring("a=3Db"))
```

| 使用要点 | 实测取值与含义 | 使用要点 |
|---|---|---|
| quotetabs=False（默认） | 正文中间的空格（0x20）与制表符 tab（0x09）保持原样不编码 | 纯可读邮件正文用默认；希望所有空格都转 `=20` 时传 True |
| quotetabs=True | 普通空格与 tab 一律编成 `=20` 与 `=09`；无论真假行尾空白都强制编码 | 生成 header 之外的防折损参数行或严格字段时开启 |
| header=True | 空格编码为下划线 `_`，原始 `_` 编码为 `=5F`；解码时 `_` 还原为空格 | 仅用于 RFC 2047 头部编码片段风格处理；注意它不做完整 encoded-word 的 `=?UTF-8?Q?...?=` 外壳 |
| MAXLINESIZE = 76 | 模块常量值是整数 76；无折行时单行最长可为 76 字节，触发折行时首段含 `=` 共 76 字节 | 计算软换行位置时把行尾那个软换行 `=` 本身计入行长 |
| ESCAPE 与 EMPTYSTRING 常量 | `quopri.ESCAPE` 是 `bytes` 类型 `b'='`，`quopri.EMPTYSTRING` 是 `b''`，`HEX` 是 16 字节 `bytes` | 自行扩展或调试时别把 `ESCAPE` 当整数或字符 str 用 |
| encode 的 quotetabs 参数 | `quopri.encode(input, output, quotetabs, header=False)` 的 `quotetabs` 没有默认值 | 流式调用必须显式传第 3 个参数，漏传直接 TypeError |

## 手工构造 MIME 邮件头部与排查「末尾等号凭空消失」

假设你在写一个不走完整 `email` 高层 API 的轻量邮件网关调试器，需要把一段包含非 ASCII 字符的文件名或主题编成 Q 编码片段。如果你只写 `quopri.encodestring(text.encode('utf-8'), header=True)` 就塞进邮件头，你会发现它确实把空格换成了 `_`、把下划线换成了 `=5F`、汉字编成了 `=E4=B8=AD` 这类大写十六进制（实测 `'file_name.txt with space'` 编码为 `b'file=5Fname.txt_with_space'`，解码后精确还原），但它**不会**帮你加上 RFC 2047 要求的 `=?UTF-8?Q?` 前缀和 `?=` 后缀，也不会按 header encoded-word 的 75 字符上限拆分。所以 header=True 只是做 Q 编码的核心字符映射，外层协议包裹需要你自己补齐（完整邮件发送仍优先推荐 `email.header.Header` 或 `email.message.EmailMessage`）。

另一个在日志里反复出现的怪现象是「原文末尾明明有个等号，解码完就没了」。实测 `quopri.decodestring(b'abc=')` 返回的是 `b'abc'`，`quopri.decodestring(b'bad=ZZand=')` 返回的是 `b'bad=ZZand'`——解码器把字符串最末尾的单个裸 `=` 当成了换行软连接的残缺尾部（或 EOF 截断）直接吞掉了，既不抛异常也不保留 `=`！而中间的非法十六进制如 `=ZZ` 或不足两位的 `=4` 反而原样保留（实测 `b'bad=ZZand='` 中间的 `=ZZ` 原样保留、`b'abc=4'` 原样保留 `b'abc=4'`）。这对传输中被人为去掉了末尾换行的文本尤其重要：如果你的 QP 文本最后一行恰好以软换行 `=` 结束（后面换行符被某些工具 strip 掉了），解码就会静默丢掉这个终止符导致内容看起来正常但末尾少字符——做完整性校验时别只看解码是否报错（quopri 解码几乎不抛错），关键场景要核对原始字节哈希或长度。

还有跨语言编码时的输入类型不对称：Python 里写 `quopri.encodestring('hello')` 会立刻抛 `TypeError: a bytes-like object is required, not 'str'`，逼着你先 `.encode('utf-8')`；可反过来写 `quopri.decodestring('a=3Db')` 却不会报错，而是返回字节 `b'a=b'`（底层 `binascii.a2b_qp` 接受 ASCII str 并统一输出 `bytes`）。写封装函数时务必统一返回类型约定，别让返回值一会儿 `str` 一会儿 `bytes`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import quopri
import warnings

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


add('signatures_defaults_and_maxlinesize_constant', lambda: (
    str(inspect.signature(quopri.encodestring)) == '(s, quotetabs=False, header=False)'
    and str(inspect.signature(quopri.decodestring)) == '(s, header=False)'
    and str(inspect.signature(quopri.encode)) == '(input, output, quotetabs, header=False)'
    and str(inspect.signature(quopri.decode)) == '(input, output, header=False)'
    and quopri.MAXLINESIZE == 76
))

add('plain_ascii_space_kept_by_default_encoded_when_quotetabs_true', lambda: (
    quopri.encodestring(b'hello world') == b'hello world'
    and quopri.encodestring(b'hello world', quotetabs=True) == b'hello=20world'
))

add('trailing_space_and_tab_always_encoded_and_newlines_preserved', lambda: (
    quopri.encodestring(b'trailing space \nnext\t\n') == b'trailing space=20\nnext=09\n'
    and quopri.encodestring(b'trailing space \nnext\t\n', quotetabs=True) == b'trailing=20space=20\nnext=09\n'
))

add('equals_sign_always_encoded_as_uppercase_3D', lambda: (
    quopri.encodestring(b'equals=sign') == b'equals=3Dsign'
    and quopri.encodestring(b'a=b=c') == b'a=3Db=3Dc'
))

add('utf8_chinese_bytes_hex_encoded_uppercase_and_lowercase_decoded', lambda: (
    quopri.encodestring('\u4e2d\u6587abc'.encode('utf-8')) == b'=E4=B8=AD=E6=96=87abc'
    and quopri.decodestring(b'=E4=B8=AD=E6=96=87abc') == '\u4e2d\u6587abc'.encode('utf-8')
    and quopri.decodestring(b'=e4=b8=ad') == b'\xe4\xb8\xad'
))

add('control_and_high_bytes_encoded_tab_kept_unless_quotetabs', lambda: (
    quopri.encodestring(b'\x00\x01\t\x7f\x80\xff') == b'=00=01\t=7F=80=FF'
    and quopri.encodestring(b'\x00\x01\t\x7f\x80\xff', quotetabs=True) == b'=00=01=09=7F=80=FF'
))

def c_softbreak():
    el = quopri.encodestring(b'a' * 100)
    parts = el.split(b'\n')
    el2 = quopri.encodestring(b'a' * 74 + b'=' + b'b' * 10)
    p2 = el2.split(b'\n')
    return (parts == [b'a' * 75 + b'=', b'a' * 25]
            and quopri.decodestring(el) == b'a' * 100
            and p2 == [b'a' * 74 + b'=', b'=3Dbbbbbbbbbb']
            and quopri.decodestring(el2) == b'a' * 74 + b'=' + b'b' * 10)
add('soft_line_break_wraps_with_equals_and_lf_and_never_splits_escape', c_softbreak)

add('decoder_handles_crlf_and_lf_soft_breaks', lambda: (
    quopri.decodestring(b'abc=\r\ndef') == b'abcdef'
    and quopri.decodestring(b'abc=\ndef') == b'abcdef'
))

add('header_mode_underscore_space_and_space_to_underscore_encode', lambda: (
    quopri.encodestring(b'a_b c=d', header=True) == b'a=5Fb_c=3Dd'
    and quopri.encodestring(b'hello world', header=True) == b'hello_world'
    and quopri.encodestring(b'a b\nc d', header=True) == b'a_b\nc_d'
    and quopri.decodestring(b'a_b=20c', header=True) == b'a b c'
    and quopri.decodestring(b'a_b', header=False) == b'a_b'
))

add('all_variants_roundtrip_and_bytearray_input_returns_bytes', lambda: (
    quopri.decodestring(quopri.encodestring(b'trailing space \nnext\t\n', False, False)) == b'trailing space \nnext\t\n'
    and quopri.decodestring(quopri.encodestring(b'trailing space \nnext\t\n', True, False), False) == b'trailing space \nnext\t\n'
    and quopri.decodestring(quopri.encodestring(b'abc', True, True), True) == b'abc'
    and quopri.decodestring(bytearray(b'abc=20d')) == b'abc d'
    and type(quopri.decodestring(bytearray(b'abc=20d'))).__name__ == 'bytes'
))

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
signatures_defaults_and_maxlinesize_constant=true
plain_ascii_space_kept_by_default_encoded_when_quotetabs_true=true
trailing_space_and_tab_always_encoded_and_newlines_preserved=true
equals_sign_always_encoded_as_uppercase_3D=true
utf8_chinese_bytes_hex_encoded_uppercase_and_lowercase_decoded=true
control_and_high_bytes_encoded_tab_kept_unless_quotetabs=true
soft_line_break_wraps_with_equals_and_lf_and_never_splits_escape=true
decoder_handles_crlf_and_lf_soft_breaks=true
header_mode_underscore_space_and_space_to_underscore_encode=true
all_variants_roundtrip_and_bytearray_input_returns_bytes=true
```

![Python quopri  quoted-printable 编解码：软换行边界、header 下划线与容错解码细节 终端实测输出截图](/images/python-quopri-quoted-printable-codecs-output.png)

基础脚本 10 个断言全部 `=true`，用真实输出键名对应下面四组结论：

- 默认映射与空白规则：`plain_ascii_space_kept_by_default_encoded_when_quotetabs_true=true` 与 `trailing_space_and_tab_always_encoded_and_newlines_preserved=true` 说明：默认 `quotetabs` 对应值 `False` 时 `'hello world'` 原样输出 `b'hello world'`、`quotetabs` 对应值 `True` 变成 `b'hello=20world'`；但行尾空格与行尾 tab 无论 `quotetabs` 真假都编成 `=20`/`=09`（`b'trailing space \nnext\t\n'` 编成 `b'trailing space=20\nnext=09\n'`），`\n` 换行本身原样保留。`control_and_high_bytes_encoded_tab_kept_unless_quotetabs=true` 确认 0x00、0x01、0x7f、0x80、0xff 都编成 `=XX`，而字符串中间的 `\t` 在 `quotetabs` 对应值 `False` 时保留为字面 tab 字节，设 True 才编成 `=09`。
- 等号、UTF-8 与 hex 大小写：`equals_sign_always_encoded_as_uppercase_3D=true` 确认 `=` 恒为 `=3D`；`utf8_chinese_bytes_hex_encoded_uppercase_and_lowercase_decoded=true` 确认编码输出全是大写 hex（`中文abc` -> `=E4=B8=AD=E6=96=87abc`），解码对小写 hex（`=e4=b8=ad`）同样兼容。
- 软换行精确行为：`soft_line_break_wraps_with_equals_and_lf_and_never_splits_escape=true` 里 100 个 `'a'` 编码后按 `\n` 切分得到两段长度 `[76, 25]`——首段是 **75 个 `'a'` 加一个软换行 `=`**（75+1=76 字节），第二段是剩下 25 个 `'a'`，软换行符在 `encodestring` 输出里是 `\n` 而不是 `\r\n`。另一个用例把内容设成 74 个 `'a'` + 字面 `'='` + 10 个 `'b'`，结果切分两段为 `b'a'*74 + b'='`（长度 75，这个末尾 `=` 是软换行标记）和 `b'=3Dbbbbbbbbbb'`（长度 13，字面 `=` 被完整编成 `=3D` 挪到了下一行行首，绝不被劈成半个转义序列！），解码后完整还原。`decoder_handles_crlf_and_lf_soft_breaks=true` 进一步证明 `decodestring` 对 `=\r\n` 和 `=\n` 两种软换行都能正确拼接成 `b'abcdef'`。
- header 映射与返回类型：`header_mode_underscore_space_and_space_to_underscore_encode=true` 验证 `b'a_b c=d'` 在 header 模式下编成 `b'a=5Fb_c=3Dd'`，解码 `b'a_b=20c'` 得到 `b'a b c'`，`header` 对应值 `False` 时 `b'a_b'` 原样不动；`all_variants_roundtrip_and_bytearray_input_returns_bytes=true` 确认 `bytearray` 输入传给 `decodestring` 也能解码，且返回类型严格是 `bytes`。

## 常见报错与排查对照

quopri 的解码器设计哲学是「尽可能容错、不抛格式异常」，因此下面的排查重点不在捕获异常，而在识别静默丢字符或静默改变字节的风险。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: a bytes-like object is required, not 'str'（编码时） | 把 Python 字符串直接传给 `encodestring` 或流式 `encode` 的输入输出用了文本模式 | 先 `.encode('utf-8')` 转成 bytes；流式接口使用 `io.BytesIO` 或二进制文件句柄 |
| TypeError: quopri.encode() missing 1 required positional argument: 'quotetabs'（或对应位置参数报错） | 调流式 `quopri.encode(in, out)` 时省略了第 3 个参数 `quotetabs` | 显式写成 `quopri.encode(src, dst, False)`（注意流式 encode 与 encodestring 不同，quotetabs 无默认值） |
| 解码结果末尾少了一个 `=` 字符，但程序没报任何错 | 输入末尾存在孤立的裸 `=`（例如软换行后的换行符被 strip 掉，或原文残缺） | 对传输完整性有要求时额外校验长度/哈希；或先用原始字节检查末尾是否为孤立 `=` |
| 编码后的字符串包含原始空格，贴进 HTTP 头或 MIME 头后格式被破坏 | 使用了默认 `quotetabs=False` 或非 header 模式处理头部空白 | 头部场景用 `header=True` 并自行加 RFC 2047 外壳，或显式 `quotetabs=True` |
| `decodestring` 收到 `str` 没报错但下游按 `str` 处理报 AttributeError | `decodestring` 接受 ASCII str 输入且永远返回 `bytes` | 在解码头函数出口显式 `.decode('utf-8')` 或统一标注返回类型为 bytes |
| 长字符串解码后出现 `bad=ZZand` 这类残留 `=XX` 文本 | 原文里本来就有非法 hex（如 `=ZZ`）或单个 hex 位（如 `=4`），解码器容错原样保留 | 排查上游编码器是否输出非 hex 字符；不要在业务侧简单把所有 `=` 删掉 |

## 进阶实测：折行临界值 74/75/76/77、全字节往返与 binascii 底层别名

进阶脚本把边界值压到了临界点，并验证了流式接口返回值、`binascii` 底层复用关系以及 1 到 255 全部非零字节（跳过会在文本模式下有特殊含义的 0 字节单独讨论）在默认与 `quotetabs=True` 两种模式下的无损往返。

关于行长还有一个精确到单字节的边界现象值得单独记住：输入为 74、75、76 个普通 ASCII 字符 `'x'` 时，`encodestring` 的结果都**不含换行**（长度依次为 74、75、76 的一整行）；而输入达到 77 个 `'x'` 时，结果按 `\n` 切开的两段长度变为 `[76, 2]`，即首行是 75 个 `'x'` 加软换行 `=`（共 76 字节），第二行是 2 个 `'x'`。原因在于编码器只在「再追加一个字节会超出行长预算、必须为软换行符 `=` 预留位置」时才插入 `=\n`：76 个普通字符刚好等于 `MAXLINESIZE` 不需要软换行，第 77 个字符放不下了，于是把前 75 个留在首行并加 `=` 占满第 76 列，后 2 个放到下一行。

```python
import binascii
import inspect
import io
import quopri
import warnings

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


add('malformed_hex_kept_literal_but_trailing_bare_equals_dropped', lambda: (
    quopri.decodestring(b'bad=ZZand=') == b'bad=ZZand'
    and quopri.decodestring(b'abc=4') == b'abc=4'
    and quopri.decodestring(b'abc=') == b'abc'
    and quopri.decodestring(b'=') == b''
))

def c_stream_encode():
    b_in = io.BytesIO(b'hello world\nx=y')
    b_out = io.BytesIO()
    ret = quopri.encode(b_in, b_out, True, False)
    t_err = None
    try:
        quopri.encode(io.BytesIO(b'a'), io.BytesIO())
    except Exception as e:
        t_err = type(e).__name__
    return ret is None and b_out.getvalue() == b'hello=20world\nx=3Dy' and t_err == 'TypeError'
add('stream_encode_writes_to_binary_stream_returns_none_quotetabs_required_positional', c_stream_encode)

def c_stream_decode():
    b_dec_in = io.BytesIO(b'hello=20world\nx=3Dy\nsoft=\nline')
    b_dec_out = io.BytesIO()
    ret = quopri.decode(b_dec_in, b_dec_out, False)
    ret2 = quopri.decode(io.BytesIO(b'hello_world'), io.BytesIO(), True)
    out_hdr = io.BytesIO()
    quopri.decode(io.BytesIO(b'hello_world=21'), out_hdr, True)
    return ret is None and b_dec_out.getvalue() == b'hello world\nx=y\nsoftline' and ret2 is None and out_hdr.getvalue() == b'hello world!'
add('stream_decode_binary_streams_header_flag_underscore_to_space', c_stream_decode)

def c_str_input_asymmetry():
    enc_err = None
    try:
        quopri.encodestring('abc')
    except Exception as e:
        enc_err = type(e).__name__ + ': ' + str(e)
    d1 = quopri.decodestring('a=3Db')
    d2 = quopri.decodestring('hello world')
    return (enc_err == "TypeError: a bytes-like object is required, not 'str'"
            and d1 == b'a=b' and type(d1) is bytes and d2 == b'hello world')
add('encodestring_rejects_str_but_decodestring_accepts_ascii_str_and_returns_bytes', c_str_input_asymmetry)

add('header_trailing_space_uses_underscore_not_equals20_but_tab_encoded', lambda: (
    quopri.encodestring(b'trailing space \nnext\t\n', False, True) == b'trailing_space_\nnext=09\n'
    and quopri.decodestring(b'trailing_space_', True) == b'trailing space '
    and quopri.decodestring(quopri.encodestring(b'trailing space \nnext\t\n', False, True), True) == b'trailing space \nnext\t\n'
))

add('binascii_aliases_a2b_qp_and_b2a_qp_exposed', lambda: (
    quopri.a2b_qp is binascii.a2b_qp
    and quopri.b2a_qp is binascii.b2a_qp
    and callable(quopri.a2b_qp) and callable(quopri.b2a_qp)
))

def c_binary_byte_values_all_roundtrip():
    data = bytes(range(1, 256))
    enc_default = quopri.encodestring(data)
    enc_tab = quopri.encodestring(data, quotetabs=True)
    dec_d = quopri.decodestring(enc_default)
    dec_t = quopri.decodestring(enc_tab)
    has_nul_encoding = b'=00' not in enc_default
    return dec_d == data and dec_t == data and has_nul_encoding and len(data) == 255
add('all_nonzero_byte_values_1_to_255_roundtrip_exact_and_tab_default_raw', c_binary_byte_values_all_roundtrip)

def c_boundary_line_lengths():
    parts = {n: quopri.encodestring(b'x' * n).split(b'\n') for n in (74, 75, 76, 77)}
    return (parts[74] == [b'x' * 74] and parts[75] == [b'x' * 75] and parts[76] == [b'x' * 76]
            and parts[77] == [b'x' * 75 + b'=', b'x' * 2]
            and all(quopri.decodestring(quopri.encodestring(b'x' * n)) == b'x' * n for n in (74, 75, 76, 77)))
add('line_length_boundary_74_75_76_77_wrap_rule_max_76_including_soft_equals', c_boundary_line_lengths)

def c_header_utf8_mime_like_decode():
    hdr_enc = quopri.encodestring('\u4e3b\u9898 subject'.encode('utf-8'), header=True)
    hdr_dec = quopri.decodestring(hdr_enc, header=True)
    literal_underscore_header = quopri.encodestring(b'_', header=True)
    dec_q_in_header = quopri.decodestring(b'=5f', header=True)
    return (hdr_dec == '\u4e3b\u9898 subject'.encode('utf-8')
            and b'_' in hdr_enc and b' ' not in hdr_enc
            and literal_underscore_header == b'=5F'
            and dec_q_in_header == b'_')
add('header_mode_nonascii_utf8_and_underscore_escape_lowercase_decode', c_header_utf8_mime_like_decode)

def c_main_and_public_helpers_present():
    names = ['EMPTYSTRING', 'ESCAPE', 'HEX', 'MAXLINESIZE', 'encode', 'decode', 'encodestring', 'decodestring', 'main']
    return (all(hasattr(quopri, n) for n in names)
            and quopri.EMPTYSTRING == b''
            and quopri.ESCAPE == b'='
            and isinstance(quopri.HEX, bytes) and len(quopri.HEX) == 16)
add('module_internal_public_constants_types_sane', c_main_and_public_helpers_present)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
malformed_hex_kept_literal_but_trailing_bare_equals_dropped=true
stream_encode_writes_to_binary_stream_returns_none_quotetabs_required_positional=true
stream_decode_binary_streams_header_flag_underscore_to_space=true
encodestring_rejects_str_but_decodestring_accepts_ascii_str_and_returns_bytes=true
header_trailing_space_uses_underscore_not_equals20_but_tab_encoded=true
binascii_aliases_a2b_qp_and_b2a_qp_exposed=true
all_nonzero_byte_values_1_to_255_roundtrip_exact_and_tab_default_raw=true
line_length_boundary_74_75_76_77_wrap_rule_max_76_including_soft_equals=true
header_mode_nonascii_utf8_and_underscore_escape_lowercase_decode=true
module_internal_public_constants_types_sane=true
```

进阶输出全部 `=true`，每条结论对应的实测依据如下：

- 容错解码细节：`malformed_hex_kept_literal_but_trailing_bare_equals_dropped=true` 用四组精确断言固定了边界——`b'bad=ZZand='` -> `b'bad=ZZand'`、`b'abc=4'` -> `b'abc=4'`、`b'abc='` -> `b'abc'`、`b'='` -> `b''`。也就是说「非法 hex」原样保留，唯独字符串末尾那个找不到后续字符的裸 `=` 被丢弃。
- 流式与类型：`stream_encode_writes_to_binary_stream_returns_none_quotetabs_required_positional=true` 验证流式 `encode` 返回 `None`（结果只写进 output 流），对 `b'hello world\nx=y'` 传 `quotetabs` 对应值 `True` 写出 `b'hello=20world\nx=3Dy'`，省略 `quotetabs` 抛 TypeError。`stream_decode_binary_streams_header_flag_underscore_to_space=true` 里流式 `decode` 同样返回 `None`；输入 `b'hello=20world\nx=3Dy\nsoft=\nline'` 解码得到 `b'hello world\nx=y\nsoftline'`（注意最后的 `=\n` 是软换行，所以拼成了 `softline` 而不是 `soft` 对应值 `line`！），header 模式 `b'hello_world=21'` 解出 `b'hello world!'`。`encodestring_rejects_str_but_decodestring_accepts_ascii_str_and_returns_bytes=true` 确认 `decodestring('a=3Db')` 返回 `b'a=b'` 且类型为 `bytes`。
- header 与底层绑定：`header_trailing_space_uses_underscore_not_equals20_but_tab_encoded=true` 说明 header 模式下行尾空格也走 `_` 规则——`b'trailing space \nnext\t\n'` 编成 `b'trailing_space_\nnext=09\n'`（第一个空格因为行尾变 `_`，tab 仍是 `=09`），而 `quopri.decodestring(b'trailing_space_', True)` 解出的末尾是一个**空格**（`b'trailing space '`，含尾部空格！）。`binascii_aliases_a2b_qp_and_b2a_qp_exposed=true` 确认 `quopri.a2b_qp is binascii.a2b_qp` 和 `quopri.b2a_qp is binascii.b2a_qp` 均为 True（quopri 底层直接复用 `binascii` 的 QP 原语）。
- 全字节与常量：`all_nonzero_byte_values_1_to_255_roundtrip_exact_and_tab_default_raw=true` 用 `bytes(range(1, 256))` 全部 255 个非零字节验证两种 `quotetabs` 取值下解码均严格还原，且默认编码输出中不含 `=00`（因为测试字节里没有 0）。`line_length_boundary_74_75_76_77_wrap_rule_max_76_including_soft_equals=true` 验证了上文 74/75/76/77 的精确切分结果。`header_mode_nonascii_utf8_and_underscore_escape_lowercase_decode=true` 证明 `=5f` 小写 hex 解码也是 `b'_'`。`module_internal_public_constants_types_sane=true` 确认 `quopri.EMPTYSTRING == b''`、`quopri.ESCAPE == b'='`（字节串）、`quopri.HEX` 是长度为 16 的 `bytes`。

## 注意事项与适用边界

- quopri 只做 quoted-printable 核心转换，不是完整的 MIME 编解码器：`header=True` 不会生成 `=?charset?Q?` 与 `?=` 包装，处理正式邮件请优先使用标准库 `email.header` 与 `email.message` 模块。
- 解码端对末尾孤立 `=` 静默丢弃（`decodestring(b"abc=")` 得 `b"abc"`），且对非法 hex 原样保留不报错；处理经过多层管道传输的 QP 数据时，不要用「解码没抛异常」当作数据完整无损的依据。
- 流式 `quopri.encode(input, output, quotetabs, ...)` 的第 3 个参数 `quotetabs` 是必填位置参数（而 `encodestring` 的同名参数有默认值 False），跨两个接口迁移代码时容易漏传触发 TypeError。
- `encodestring`/`decode`/`encode` 面向 bytes-like 对象（`encodestring` 收到 `str` 抛 TypeError），而 `decodestring` 却接受 ASCII `str` 并返回 `bytes`；团队代码规范里应统一先编解码为 bytes 再调 quopri，最后在出口统一 `.decode()`。

