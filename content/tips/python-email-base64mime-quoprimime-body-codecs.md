---
title: email 正文编码 base64mime 与 quoprimime 实测
slug: python-email-base64mime-quoprimime-body-codecs
summary: base64mime 吃字节出文本；quoprimime 正文 str 进出且 CR 归一化为 LF。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-30'
publishedAt: '2026-12-30'
tags:
- python
- email
- mime
- encoding
---

本篇在 Python 3.13.10 上通过 inspect 源码与纯内存往返测试，拆解 email.base64mime 与 email.quoprimime 模块里正文传输编码函数 body_encode 与 body_decode 的类型契约、折行算法和换行边界。

很多人会默认这两个 MIME 传输编码兄弟模块遵循同一套入参出参约定：底层是字节正文，编码函数大概都收 bytes 再吐文本。本机 3.13.10 实测却相反：base64mime 编码吃 bytes 或 bytearray 出 str，解码宽容吃 str、bytes、bytearray 出 bytes；quoprimime 的编码与解码在同一版本里却是 str 进 str 出。给 quoprimime 编码传 bytes 会抛出极具误导性的 TypeError，文本里抱怨拿到的是 list 而不是你传的 bytes。读源码才看清根因：内部映射表 _QUOPRI_BODY_ENCODE_MAP 是 256 项的 str 列表，str.translate 按下标查列表正常工作，而 bytes.translate 要求映射表本身是字节序列，于是拒绝 list 表。

第二个反直觉点是 base64mime 的 maxlinelen 折行参数。文档只写每行最多按该值折行，默认 76；不少人以为传 19 或 22 只是行宽略不整齐。实测源码按 maxlinelen 乘 3 整除 4 切原始字节，再对每个切片单独编码拼接。maxlinelen 是 4 的倍数时切片字节数是 3 的倍数，中间行无填充等号，往返无损；传 19 或 22 时不仅行长会超限（20 大于 19、24 大于 22），中间行还自带填充等号，导致直接 body_decode 整段拼接文本时在第一处等号截断，只解出 14 或 16 字节且不抛异常。

第三个易混领域是换行与原始字节往返：base64mime 对非空输入末尾固定补一个 eol，quoprimime 用换行连接各行，只有原输入末尾自带换行才留尾换行。quoprimime 把行尾空格与制表符编码保护起来，解码前却对每行做 rstrip 去掉未编码空白；解码 eol 传两字符 CRLF 且输入末尾无换行时，源码固定删一个字符的清理逻辑会留下孤立回车。用 latin-1 把 bytes 桥接进 quoprimime 时，只有回车字节 13 被归一化为换行字节 10，其余 255 个非回车字节可无损往返；要编码任意二进制正文，用 base64mime 才能对全 256 种字节逐字节无损。

## 操作与核心参数

这段核心代码并排演示两种编码：前半段打印 base64mime 默认 76 的四行行长与往返、maxlinelen 取 19 时的首行长度与截断后长度以及尾部换行；后半段打印 quoprimime 无尾换行、行尾空格保护、传 bytes 报含 list 的 TypeError、80 字符软折行首行 76 列，以及 latin-1 桥接在无 CR 与含 CR 字节流上的往返差异。换行统一转成可见标记输出。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import email.base64mime as b64m
import email.quoprimime as qpm

lf = chr(10)
crlf = chr(13) + chr(10)
def show(s):
    return s.replace(chr(13), '<CR>').replace(lf, '<LF>')

raw200 = bytes(range(200))
enc200 = b64m.body_encode(raw200)
lens = [len(x) for x in enc200.splitlines()]
print('b64_lines=' + str(lens) + ' roundtrip=' + str(b64m.body_decode(enc200) == raw200))
enc19 = b64m.body_encode(raw200, maxlinelen=19)
print('b64_ml19_first_len=' + str(len(enc19.splitlines()[0])) + ' decoded_len=' + str(len(b64m.body_decode(enc19))))
print('b64_hello_vis=' + show(b64m.body_encode(b'hello world')))

q1 = qpm.body_encode('hello world')
q2 = qpm.body_encode('hello ' + lf + 'world')
print('qpm_plain=' + show(q1) + ' trail_eol=' + str(q1.endswith(lf)))
print('qpm_space_vis=' + show(q2))
try:
    qpm.body_encode(b'abc')
except TypeError as e:
    print('qpm_bytes_err=TypeError has_list=' + str('list' in str(e)))
q_long = qpm.body_encode('a' * 80)
print('qpm_wrap80_line1_len=' + str(len(q_long.splitlines()[0])) + ' rt=' + str(qpm.body_decode(q_long) == 'a' * 80))
raw_no_cr = bytes(i for i in range(256) if i != 13)
rt_ncr = qpm.body_decode(qpm.body_encode(raw_no_cr.decode('latin-1'))).encode('latin-1')
rt_all = qpm.body_decode(qpm.body_encode(bytes(range(256)).decode('latin-1'))).encode('latin-1')
diff = [i for i in range(256) if rt_all[i] != i]
print('qpm_no_cr_lossless=' + str(rt_ncr == raw_no_cr) + ' cr_diff_idx=' + str(diff))
print('b64_crlf_roundtrip=' + str(b64m.body_decode(b64m.body_encode(raw200, eol=crlf)) == raw200))
```

| 函数 / 参数 / 内部实现 | 默认签名与输入类型 | Python 3.13.10 实测输出与边界 |
|---|---|---|
| base64mime.body_encode | 形参 s、maxlinelen=76、eol 默认 LF，接收 bytes 或 bytearray | 非空 bytes 编码为 str 并自带一个尾部 eol 换行；传 str 抛 TypeError；空 bytes 返回空 str |
| base64mime.body_decode | 唯一形参名 string，无折行参数，接收 str 或 bytes 类字节输入 | 返回 bytes；多传第二个位置参数抛 TypeError；忽略非字母表噪声但仍要求有效填充结构 |
| base64mime 的 maxlinelen | 内部按 maxlinelen 乘 3 整除 4 切原始字节再分段编码 | 取 4 的倍数时往返无损；取 19 或 22 时行超长且中间行带填充等号导致拼接解码截断 |
| quoprimime.body_encode | 形参 body、maxlinelen=76、eol 默认 LF，3.13.10 只收 str | 内部 body.translate 映射表；输出 str 不自动补尾换行；传 bytes 报含 list 的 TypeError |
| quoprimime 的 maxlinelen | 最小合法值为 4，为软换行符与转义序列留出空间 | 取 3 抛 ValueError 提示至少为 4；80 个 a 在 76 宽下首行 75 个 a 加软换行等号 |
| quoprimime.body_decode | 形参 encoded 与 eol 默认 LF，只收 str 并返回 str | 不完整等号十六进制保留原文，软换行整体消去；每行先 rstrip；传 bytes 报拼接类型错 |
| quoprimime 的 latin-1 单字节桥接方案 | 先把 bytes 按 latin-1 解码成一字符对一字节 str 再编码 | 输出编码为纯 ASCII；无 CR 字节流往返 100% 无损，含 CR 时字节 13 被规范化为 10 |

## 为邮件与离线消息正文选择无损正文编码

假设你在实现离线消息归档与投递模块：一部分正文是文本行，希望可读性好且行尾空白不被 SMTP 链路剥掉，适合 quoted-printable 风格；另一部分是压缩包、图片切片或序列化二进制 payload，必须任意字节逐字节还原。两类数据起初都是 bytes，若对两类都直接调同一个 body_encode，走到 quoprimime 会撞类型错，桥接后又可能悄悄改掉回车字节。

选型先看数据本质。文本正文以 str 处理时直接调 quoprimime.body_encode，默认 eol 为 LF，要线格式就显式传 CRLF 的 eol，它能保护行尾空白并对超长行插入软换行；单行无尾换行输入编码后末尾没有换行，拼入 MIME 线格式要由外层封装补分隔。二进制正文一律用 base64mime.body_encode，输入 bytes 输出纯 ASCII str 且自带尾换行，解码端吃 str 或 bytes 都能还原 bytes。

若必须从 bytes 桥接进 quoprimime，只用 latin-1 按一字符对一字节解码，且事前确认负载不含回车字节 13（或允许 CR 被归一化为 LF），否则别用它承载无损二进制。base64 侧自定义折行宽度只选 4 的倍数（默认 76 最稳），别拿 19、22 卡窄列。预期结果是文本空白与软换行往返一致，二进制全字节无损，类型错误在接入层被明确拦截。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
sys.stdout.reconfigure(newline='\n')
import inspect
import email.base64mime as b64m
import email.quoprimime as qpm


def ok(fn):
    try:
        return fn() is True
    except Exception:
        return False


def c_signatures_and_defaults():
    s1 = inspect.signature(b64m.body_encode)
    s2 = inspect.signature(b64m.body_decode)
    s3 = inspect.signature(qpm.body_encode)
    s4 = inspect.signature(qpm.body_decode)
    eol_default = chr(10)
    sig1_ok = list(s1.parameters) == ['s', 'maxlinelen', 'eol'] and s1.parameters['maxlinelen'].default == 76 and s1.parameters['eol'].default == eol_default
    sig2_ok = list(s2.parameters) == ['string'] and s2.parameters['string'].default is inspect.Parameter.empty
    sig3_ok = list(s3.parameters) == ['body', 'maxlinelen', 'eol'] and s3.parameters['maxlinelen'].default == 76 and s3.parameters['eol'].default == eol_default
    sig4_ok = list(s4.parameters) == ['encoded', 'eol'] and s4.parameters['eol'].default == eol_default
    exact_str = str(s1) == "(s, maxlinelen=76, eol='" + chr(92) + "n')" and str(s4) == "(encoded, eol='" + chr(92) + "n')"
    no_const = getattr(b64m, 'MAXLINESIZE', None) is None and getattr(qpm, 'MAXLINESIZE', None) is None
    return sig1_ok and sig2_ok and sig3_ok and sig4_ok and exact_str and no_const


def c_b64_encode_bytes_bytearray_eol():
    r1 = b64m.body_encode(b'hello world')
    r2 = b64m.body_encode(bytearray(b'hello world'))
    expected = 'aGVsbG8gd29ybGQ=' + chr(10)
    return type(r1) is str and r1 == expected and r2 == expected and r1.endswith(chr(10)) and not r1.endswith(chr(13)) and b64m.body_encode(b'') == ''


def c_b64_encode_str_typeerror():
    try:
        b64m.body_encode('hello world')
        return False
    except Exception as e:
        return type(e) is TypeError and str(e) == "a bytes-like object is required, not 'str'"


def c_b64_eol_crlf():
    r = b64m.body_encode(b'hello world', eol=chr(13) + chr(10))
    return type(r) is str and r == 'aGVsbG8gd29ybGQ=' + chr(13) + chr(10) and b64m.body_decode(r) == b'hello world'


def c_b64_wrap_76_on_200_bytes():
    raw = bytes(range(200))
    enc = b64m.body_encode(raw)
    lines = enc.splitlines()
    return b64m.body_decode(enc) == raw and max(len(x) for x in lines) == 76 and [len(x) for x in lines] == [76, 76, 76, 40] and len(lines) == 4 and enc.endswith(chr(10)) and 76 % 4 == 0


def c_b64_custom_maxlinelen_and_rounding():
    raw = bytes(range(60))
    enc20 = b64m.body_encode(raw, maxlinelen=20)
    enc19 = b64m.body_encode(raw, maxlinelen=19)
    enc21 = b64m.body_encode(raw, maxlinelen=21)
    enc22 = b64m.body_encode(raw, maxlinelen=22)
    lines20 = enc20.splitlines()
    lines19 = enc19.splitlines()
    lines21 = enc21.splitlines()
    lines22 = enc22.splitlines()
    l20 = [len(x) for x in lines20]
    l19 = [len(x) for x in lines19]
    l22 = [len(x) for x in lines22]
    mod4_ok = l20 == [20, 20, 20, 20] and not any('=' in x for x in lines20[:-1]) and b64m.body_decode(enc20) == raw
    nonmod19_bad = l19 == [20, 20, 20, 20, 8] and max(l19) == 20 and all('=' in x for x in lines19[:-1]) and b64m.body_decode(enc19) == raw[:14] and b64m.body_decode(enc19) != raw
    ml21_ok = [len(x) for x in lines21] == [20, 20, 20, 20] and b64m.body_decode(enc21) == raw
    nonmod22_bad = l22 == [24, 24, 24, 16] and max(l22) == 24 and b64m.body_decode(enc22) == raw[:16] and b64m.body_decode(enc22) != raw
    return mod4_ok and nonmod19_bad and ml21_ok and nonmod22_bad


def c_b64_decode_str_bytes_bytearray():
    a = b64m.body_decode('aGVsbG8gd29ybGQ=')
    b = b64m.body_decode(b'aGVsbG8gd29ybGQ=')
    c = b64m.body_decode(bytearray(b'aGVsbG8gd29ybGQ='))
    d = b64m.body_decode('')
    sig_type_ok = False
    try:
        b64m.body_decode('aGk=', 10)
    except Exception as e:
        sig_type_ok = type(e) is TypeError
    return type(a) is bytes and a == b'hello world' and b == b'hello world' and c == b'hello world' and d == b'' and sig_type_ok


def c_b64_decode_noise_keeps_quantum():
    ok1 = b64m.body_decode('!!aG Vs!bG8=##') == b'hello'
    ok2 = b64m.body_decode('aG\nVs!bG8=') == b'hello'
    bad_padding_raised = False
    try:
        b64m.body_decode('a G V s b G 8')
    except Exception as e:
        bad_padding_raised = type(e).__name__ == 'Error' or type(e).__name__ == 'binascii.Error' or isinstance(e, ValueError)
    return ok1 and ok2 and bad_padding_raised


def c_qpm_plain_and_internal_space():
    r1 = qpm.body_encode('hello world')
    r2 = qpm.body_encode('a b')
    r3 = qpm.body_encode('.from test=1')
    r4 = qpm.body_encode('')
    return type(r1) is str and r1 == 'hello world' and not r1.endswith(chr(10)) and r2 == 'a b' and '_' not in r2 and r3 == '.from test=3D1' and r4 == ''


def c_qpm_line_end_whitespace_and_eol():
    lf = chr(10)
    crlf = chr(13) + chr(10)
    tab = chr(9)
    r1 = qpm.body_encode('hello ' + lf + 'world')
    r2 = qpm.body_encode('a' + tab + lf + 'b')
    r3 = qpm.body_encode('a' + tab + lf + 'b', eol=crlf)
    r4 = qpm.body_encode('a ')
    return r1 == 'hello=20' + lf + 'world' and r2 == 'a=09' + lf + 'b' and r3 == 'a=09' + crlf + 'b' and r4 == 'a=20' and qpm.body_decode(r3) == 'a' + tab + lf + 'b'


results = [
    ('signatures_and_default_eol_lf', ok(c_signatures_and_defaults)),
    ('b64_encode_bytes_bytearray_trailing_eol', ok(c_b64_encode_bytes_bytearray_eol)),
    ('b64_encode_str_raises_typeerror', ok(c_b64_encode_str_typeerror)),
    ('b64_eol_crlf_controls_line_end', ok(c_b64_eol_crlf)),
    ('b64_wrap76_four_lines_roundtrip', ok(c_b64_wrap_76_on_200_bytes)),
    ('b64_maxlinelen_mod4_chunk_pitfall', ok(c_b64_custom_maxlinelen_and_rounding)),
    ('b64_decode_accepts_str_bytes_bytearray', ok(c_b64_decode_str_bytes_bytearray)),
    ('b64_decode_noise_tolerant_needs_padding', ok(c_b64_decode_noise_keeps_quantum)),
    ('qpm_plain_str_no_trail_eol_space_kept', ok(c_qpm_plain_and_internal_space)),
    ('qpm_eol_whitespace_and_crlf_param', ok(c_qpm_line_end_whitespace_and_eol)),
]
assert len(results) == 10 and all(v is True for _, v in results), results
assert len({k for k, _ in results}) == 10
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
signatures_and_default_eol_lf=true
b64_encode_bytes_bytearray_trailing_eol=true
b64_encode_str_raises_typeerror=true
b64_eol_crlf_controls_line_end=true
b64_wrap76_four_lines_roundtrip=true
b64_maxlinelen_mod4_chunk_pitfall=true
b64_decode_accepts_str_bytes_bytearray=true
b64_decode_noise_tolerant_needs_padding=true
qpm_plain_str_no_trail_eol_space_kept=true
qpm_eol_whitespace_and_crlf_param=true
```

![email 正文编码 base64mime 与 quoprimime 实测 终端实测输出截图](/images/python-email-base64mime-quoprimime-body-codecs-output.png)

前两组键 `signatures_and_default_eol_lf=true` 与 `b64_encode_bytes_bytearray_trailing_eol=true` 先把接口签名与基础类型摆清楚。inspect.signature 实测四个函数签名分别为：b64m 的 body_encode 形参顺序 s、maxlinelen、eol（后两个默认值分别是整数 76 和单字符 LF，签名字符串里 eol 默认显示为转义形式），b64m 的 body_decode 只有一个形参且名字就叫 string（没有 maxlinelen 也没有 eol 参数），qpm 的 body_encode 形参为 body、maxlinelen、eol，qpm 的 body_decode 形参为 encoded 与 eol——注意解码端也有 eol 参数，它不是用来限制输入行尾的，而是决定解析行后往结果里拼什么换行字符串。四个函数的 eol 默认值全是 chr(10) 即 LF，并不是 SMTP 线协议常见的 CRLF，直接拼线上报文时要显式传 eol。两个模块里都没有 MAXLINESIZE 模块常量，getattr 查它返回 None，行长默认值就写在函数签名里。对 b"hello world"（11 字节）调 b64m.body_encode 返回类型严格是 str，精确值是 aGVsbG8gd29ybGQ= 紧跟一个 LF 换行符，传 bytearray 包同一批字节结果一模一样；非空输入末尾自带这个换行是源码每段调用编码后保留行尾并拼接的结果，而空输入 b"" 会直接提前返回空字符串 ""（没有尾换行）——用 .rstrip 或按行处理时要留意空与非空的区别。

第三、四行 `b64_encode_str_raises_typeerror=true` 与 `b64_eol_crlf_controls_line_end=true` 验证编码端严格的字节入口和 eol 控制。给 b64m.body_encode 传普通 Python 字符串 hello world 会抛精确的 TypeError，异常文本严格是 a bytes-like object is required, not 'str'（单引号包裹 str），与标准字节编码器对非字节输入的拒绝行为一致。传 eol 为 chr(13)+chr(10)（CRLF）时返回值精确是 aGVsbG8gd29ybGQ= 加 CRLF 两字符结尾，既不含多余 LF 也不缺 CR；把这段结果再交给 b64m.body_decode 仍能无损还原回 b"hello world"，因为 base64 解码本身忽略换行空白，行尾换行风格不影响字节恢复。`b64_wrap76_four_lines_roundtrip=true` 用 200 字节序列 bytes(range(200)) 实测默认折行：这 200 字节对应未折叠 base64 长度 268 字符，编码结果按行 splitlines 后是 4 行，每行长度列表精确为 [76, 76, 76, 40]，最大行长精确 76（76 是 4 的倍数，也符合 MIME 正文每行最多 76 字符的常用上限），结果以 LF 结尾，解码回原始 200 字节完全相等。这验证了默认参数下折行器既卡住了 76 上限又保证行间不带截断填充。

第五行 `b64_maxlinelen_mod4_chunk_pitfall=true` 是本轮实测中最值得单独记住的发现，直接读 b64m.body_encode 源码就能看清机制：源码先算 max_unencoded 等于 maxlinelen 乘 3 再整除 4，然后按步长 max_unencoded 把原始输入字节切成若干小块，对每一小块单独编码成带行尾换行的 base64 文本并替换成指定 eol 后拼接。关键在于 max_unencoded 是不是 3 的倍数。当 maxlinelen 为 20（4 的倍数）时 max_unencoded 为 15 字节，恰好是 3 的倍数，15 字节编码出来正好 20 个 base64 字符且没有填充等号；60 字节切成 4 块各 15 字节，行长列表精确 [20,20,20,20]，中间行没有等号，body_decode 拼起来解码完全等于原 60 字节。当 maxlinelen 改成非 4 倍数的 19 时，max_unencoded 变成 14 字节（不是 3 的倍数），14 字节编码结果是 20 个字符且末尾带等号填充——于是第一行实际长度 20 反而超过了设定的 maxlinelen 19，行长列表精确 [20,20,20,20,8]，且前四行每一行都含填充等号！把这样多段各自带填充的 base64 拼成一个字符串后直接调 body_decode，解码器遇到第一个等号就判定分组结束，实测返回值精确等于 raw 的前 14 字节（长度只有 14 而不是 60），与完整原字节不相等且全程不抛异常。maxlinelen 取 21 时 max_unencoded 为 15（向下取整正好落回 3 的倍数），行长 [20,20,20,20] 且往返无损，只是行宽用不满 21；maxlinelen 取 22 时 max_unencoded 为 16，编码行长变成 [24,24,24,16]（24 超出 22），同样因前 3 行带等号而只解出 raw 的前 16 字节。结论非常硬：自定义 maxlinelen 必须选 4 的倍数，非 4 倍数不仅是美观问题，还会静默破坏 body_decode 的整体往返。

最后四行 `b64_decode_accepts_str_bytes_bytearray=true`、`b64_decode_noise_tolerant_needs_padding=true`、`qpm_plain_str_no_trail_eol_space_kept=true`、`qpm_eol_whitespace_and_crlf_param=true` 收束解码宽容度与 QP 文本规则。base64mime 的 body_decode 对输入类型明显比它的编码端宽容：传普通 str 的 aGVsbG8gd29ybGQ=、传 bytes、甚至传 bytearray 包同一内容，三者返回类型都严格是 bytes 且值都精确为 b"hello world"；空字符串解码返回空 bytes；但形参只有一个 string，多塞第二个位置参数会立刻抛 TypeError。宽容还体现在噪声处理：在 base64 串里掺入感叹号、空格、井号（如 !!aG Vs!bG8=##）或嵌入换行，解码器会跳过非字母表字符照样解出 b"hello"；但宽容不等于可以省填充——把带等号的那串去成不配平的分组再夹杂空格输入，会因有效字符分组不完整而抛底层解码错误（本机实测抛出类型名为 Error 的异常）而不给补全。所以 body_decode 不能当作严格 base64 格式校验器用。quoprimime 侧在纯 str 域里规则完全不同：body_encode("hello world") 原样返回 hello world，末尾没有换行（源码最后用 eol.join 连接各行，只有原 body 最后一个字符属于 CR 或 LF 时才追加空段补尾换行，这与文档字符串里笼统说法不完全一致，也与 b64m 非空必带尾换行形成鲜明对照）；正文内部普通空格原样保留（a b 编码后仍是 a b，不变成下划线），前导点号也不用转义（.from test=1 只把等号转成 3D 形式得到 .from test=3D1），空 str 输入返回空 str。换行前的空白则被重点保护：hello 加空格再加 LF 的输入编码精确是 hello=20 接 LF 再接 world（行尾空格变 =20 后即使传输链路剥行尾空白也剥不到它），Tab 在换行前同样编码成 =09，自定义 eol 为 CRLF 时输出是 a=09 加 CRLF 再加 b，行尾换行风格完全由 eol 参数决定，而无换行结尾的单行尾部空格 a 加空格也编码为 a=20。

## 常见报错与排查对照

下表汇总两种 MIME 正文编码在类型入口、折行参数、噪声容错与换行参数上最容易触发的异常或静默数据变化。异常文本均来自本机 Python 3.13.10 实测捕获，第三列给出明确处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: a bytes-like object is required, not 'str' | 给 base64mime.body_encode 传了 str 而非字节序列 | 先把文本按明确字符集 encode 成 bytes 再交给 body_encode |
| TypeError 报错里出现 not 'list' 很困惑 | 给 quoprimime.body_encode 传 bytes，内部列表映射表被 bytes.translate 拒绝 | 改用 str 输入（原始字节先按 latin-1 解码）或直接换 base64mime |
| quoprimime 解码报 can only concatenate str 错 | 给 qpm.body_decode 传了 bytes，迭代字节得到 int 与 str 拼接失败 | 解码前先 decode 成 str，或改用接收 bytes 的 base64 解码器 |
| 自定义 maxlinelen 为 19 后往返数据变短 | 原始字节切片 14 字节非 3 倍数，中间行带等号导致整体解码截断 | maxlinelen 只用 4 的倍数（推荐默认 76），并对往返结果做等值断言 |
| base64 解码混入脏字符没报错但结果不符预期 | body_decode 丢弃非字母表噪声继续解码而非严格校验 | 若要求严格输入，解码前先用白名单正则检查字符集与填充格式 |
| quoprimime 单行结果末尾没有 eol 换行 | 源码用 eol.join 拼行，只有原输入末尾有换行才补尾部空段 | 拼接 MIME 线格式时由外层封装统一补 eol，或显式处理末尾行分隔 |
| 解码设置 eol 为 CRLF 后结果末尾多一个回车 | 输入末尾无换行时源码固定只删一个字符，留下 eol 里的回车符 | 保持默认单字符 LF eol 解码，或确保输入以 CRLF 结尾并核对末尾字符 |

## 进阶实测：映射表源码机制、软折行与字节桥接

进阶部分深入两个模块的内部实现与边界：从 inspect 源码确认 quoprimime 映射表与折行保护分支，精确捕获三个不同 TypeError 文案背后的机制差异，核对十六进制大写与软换行细节、解码 rstrip 和多字符 eol 残留回车现象，最后用全字节 latin-1 桥接与 base64 往返给出二进制选型结论。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import inspect
import email.base64mime as b64m
import email.quoprimime as qpm


def ok(fn):
    try:
        return fn() is True
    except Exception:
        return False


def c_qpm_map_and_source():
    m = qpm._QUOPRI_BODY_ENCODE_MAP
    src = inspect.getsource(qpm.body_encode)
    return type(m) is list and len(m) == 256 and all(isinstance(x, str) for x in m) and m[32] == ' ' and m[61] == '=3D' and m[255] == '=FF' and '.translate(_QUOPRI_BODY_ENCODE_MAP)' in src and 'eol.join(encoded_body)' in src


def c_qpm_encode_bytes_typeerror_list():
    msgs = []
    types_ok = True
    for arg in (b'abc', bytearray(b'abc')):
        try:
            qpm.body_encode(arg)
            return False
        except Exception as e:
            types_ok = types_ok and type(e) is TypeError
            msgs.append(str(e))
    return types_ok and msgs == ["a bytes-like object is required, not 'list'", "a bytes-like object is required, not 'list'"]


def c_qpm_decode_bytes_typeerror_concat():
    try:
        qpm.body_decode(b'abc=20def')
        return False
    except Exception as e:
        err_ok = type(e) is TypeError and str(e) == 'can only concatenate str (not "int") to str'
    empty_ret = qpm.body_decode(b'')
    return err_ok and type(empty_ret) is bytes and empty_ret == b''


def c_qpm_hex_uppercase_and_chr():
    special = qpm.body_encode(chr(61) + chr(0) + chr(255) + chr(127) + ' A')
    c128 = qpm.body_encode(chr(128))
    return special == '=3D=00=FF=7F A' and c128 == '=80' and qpm.body_decode(special) == chr(61) + chr(0) + chr(255) + chr(127) + ' A'


def c_qpm_wrap80_and_min_maxlinelen():
    enc = qpm.body_encode('a' * 80)
    expected = 'a' * 75 + '=' + chr(10) + 'aaaaa'
    lines = enc.splitlines()
    shape_ok = enc == expected and len(lines) == 2 and len(lines[0]) == 76 and lines[0].endswith('=') and len(lines[1]) == 5 and qpm.body_decode(enc) == 'a' * 80
    m4 = qpm.body_encode('abcdef', maxlinelen=4)
    m4_ok = m4 == 'abc=' + chr(10) + 'def' and qpm.body_decode(m4) == 'abcdef'
    min_err = False
    try:
        qpm.body_encode('abcdef', maxlinelen=3)
    except Exception as e:
        min_err = type(e) is ValueError and str(e) == 'maxlinelen must be at least 4'
    return shape_ok and m4_ok and min_err


def c_qpm_decode_four_cases_and_rstrip():
    got = (qpm.body_decode('abc=20def'), qpm.body_decode('abc=0'), qpm.body_decode('abc='), qpm.body_decode('abc=' + chr(10) + 'xyz'))
    strip_tail = qpm.body_decode('ab  ' + chr(10) + 'cd')
    strip_tab = qpm.body_decode('ab' + chr(9) + chr(10) + 'cd')
    return got == ('abc def', 'abc=0', 'abc', 'abcxyz') and strip_tail == 'ab' + chr(10) + 'cd' and strip_tab == 'ab' + chr(10) + 'cd' and qpm.body_decode('') == ''


def c_qpm_decode_crlf_eol_dangling_cr():
    crlf = chr(13) + chr(10)
    plain_crlf = qpm.body_decode('abc', eol=crlf)
    plain_lf = qpm.body_decode('abc', eol=chr(10))
    soft_crlf = qpm.body_decode('a=' + crlf + 'b', eol=crlf)
    body_text = 'line1' + crlf + 'line2' + crlf
    full_rt = qpm.body_decode(qpm.body_encode(body_text, eol=crlf), eol=crlf)
    return plain_crlf == 'abc' + chr(13) and plain_lf == 'abc' and soft_crlf == 'ab' + chr(13) and full_rt == body_text


def c_qpm_latin1_bridge_cr_to_lf():
    raw256 = bytes(range(256))
    s = qpm.body_encode(raw256.decode('latin-1'))
    dec = qpm.body_decode(s)
    out = dec.encode('latin-1')
    diff_idx = [i for i in range(256) if out[i] != raw256[i]]
    return s.isascii() and type(dec) is str and len(dec) == 256 and dec == raw256.decode('latin-1').replace(chr(13), chr(10)) and diff_idx == [13] and out[13] == 10 and raw256[13] == 13


def c_qpm_no_cr_bridge_lossless():
    raw_nocr = bytes(i for i in range(256) if i != 13)
    s = qpm.body_encode(raw_nocr.decode('latin-1'))
    dec = qpm.body_decode(s)
    back = dec.encode('latin-1')
    return len(raw_nocr) == 255 and s.isascii() and back == raw_nocr and back.decode('latin-1') == dec


def c_b64_all256_lossless_binary():
    raw256 = bytes(range(256))
    enc1 = b64m.body_encode(raw256)
    enc2 = b64m.body_encode(raw256, eol=chr(13) + chr(10))
    return b64m.body_decode(enc1) == raw256 and b64m.body_decode(enc2) == raw256 and b64m.body_decode(enc1) == b64m.body_decode(enc2) and type(b64m.body_decode(enc1)) is bytes


results = [
    ('qpm_internal_map_list_source_translate', ok(c_qpm_map_and_source)),
    ('qpm_encode_bytes_list_typeerror_msg', ok(c_qpm_encode_bytes_typeerror_list)),
    ('qpm_decode_bytes_concat_typeerror_msg', ok(c_qpm_decode_bytes_typeerror_concat)),
    ('qpm_hex_uppercase_special_chars', ok(c_qpm_hex_uppercase_and_chr)),
    ('qpm_wrap80_softbreak_minlen4', ok(c_qpm_wrap80_and_min_maxlinelen)),
    ('qpm_decode_edge_cases_and_rstrip', ok(c_qpm_decode_four_cases_and_rstrip)),
    ('qpm_crlf_eol_dangling_cr_quirk', ok(c_qpm_decode_crlf_eol_dangling_cr)),
    ('qpm_latin1_bridge_only_cr_changes', ok(c_qpm_latin1_bridge_cr_to_lf)),
    ('qpm_no_cr_bridge_lossless_255', ok(c_qpm_no_cr_bridge_lossless)),
    ('b64_all256_lossless_with_eol_choice', ok(c_b64_all256_lossless_binary)),
]
assert len(results) == 10 and all(v is True for _, v in results), results
assert len({k for k, _ in results}) == 10
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
qpm_internal_map_list_source_translate=true
qpm_encode_bytes_list_typeerror_msg=true
qpm_decode_bytes_concat_typeerror_msg=true
qpm_hex_uppercase_special_chars=true
qpm_wrap80_softbreak_minlen4=true
qpm_decode_edge_cases_and_rstrip=true
qpm_crlf_eol_dangling_cr_quirk=true
qpm_latin1_bridge_only_cr_changes=true
qpm_no_cr_bridge_lossless_255=true
b64_all256_lossless_with_eol_choice=true
```

源码与类型错误的前三行 `qpm_internal_map_list_source_translate=true`、`qpm_encode_bytes_list_typeerror_msg=true`、`qpm_decode_bytes_concat_typeerror_msg=true` 把报错怪象讲透。模块内部 _QUOPRI_BODY_ENCODE_MAP 的类型精确是 list、长度 256，元素全是 str：下标 32（空格）对应单空格本身，下标 61（等号）对应三字符 =3D，下标 255 对应 =FF。inspect.getsource(qpm.body_encode) 里能看到 `body.translate` 配合该映射表转换，末尾用 `eol.join` 拼行——str.translate 接受按下标返回字符串的普通序列（list 正好满足），所以 str 输入按码点查表工作。给 qpm.body_encode 传 bytes 或 bytearray 时走的是 `bytes.translate(table)`，它强制要求 table 为字节序列，收到内部这个 list 表立刻拒绝，抛 TypeError 且文本精确是 a bytes-like object is required, not 'list'（两种输入测得文本一致）——报错里的 list 指内部映射表而非调用者传了列表。qpm.body_decode 传 b"abc=20def" 也抛 TypeError，但文本精确为 can only concatenate str (not "int") to str：源码用 str 变量做字符串拼接，迭代 bytes 每步拿到 int 字节值，普通字符分支直接拼接即因 str 拼 int 失败。几处 TypeError 文案各不相同，捕获只能按 TypeError 类型写，别匹配报错字符串。特例是空字节：qpm.body_decode(b"") 返回 bytes 类型空值 b""，因为源码开头对空输入直接原样 return，没走到拼接——空字节不报错反返回 bytes，做类型假设要当心。

编码精确值看 `qpm_hex_uppercase_special_chars=true` 与 `qpm_wrap80_softbreak_minlen4=true`。用 chr 构造码点依次为 61、0、255、127、空格和 A 的字符串调编码，返回精确字符串 =3D=00=FF=7F A：等号变 =3D、NUL 变 =00、255 变 =FF、127 变 =7F（十六进制大写），空格与字母 A 原样保留；码点 128 编码为 =80，解码 =3D=00=FF=7F A 又精确还原原字符序列。80 个 a 的长行在默认 76 宽下编码精确为 75 个 a 加等号加 LF 再接 5 个 a：splitlines 后 2 行，第一行长度精确 76（75 个字符加软换行等号）且以等号结尾，第二行长度 5 无尾换行；body_decode 把等号连同换行整体消去，还原 80 个 a。源码按 maxlinelen 减 1 预留末尾等号位，并检查切点前两格或前一格是否等号（防止把三位 =XX 转义劈开），命中就回退切点一格或两格。maxlinelen 取 4 合法：abcdef 编码为 abc= 加 LF 加 def 并无损还原；取 3 抛 ValueError，文本精确为 maxlinelen must be at least 4，原因正是要给三位转义与软换行留空间。

解码细节由 `qpm_decode_edge_cases_and_rstrip=true` 与 `qpm_crlf_eol_dangling_cr_quirk=true` 锁定。四个输入的解码结果四元组精确是 (abc def, abc=0, abc, abcxyz)：abc=20def 把合法 =20 还原成空格；abc=0 因等号后不足两位十六进制而不转义，源码 else 分支只追加当前等号前进一格，原样保留为 abc=0；末尾落单的 abc= 中最后等号命中「位于行尾」分支直接跳过，只剩 abc；abc= 紧跟 LF 再接 xyz 走软换行跳过等号继续拼 xyz，且因原输入末尾非换行去掉最后补的 eol，无缝得到 abcxyz。源码还先对每行执行 `line.rstrip()`：行尾未编码空格或 Tab 在解码前就被剥掉，实测 ab 加两空格加换行加 cd 解出 ab 加 LF 加 cd；所以正规编码必须把行尾空白变成可见的 =20 或 =09，rstrip 才剥不到。空 str 输入同样提前返回空 str。多字符 eol 怪癖来自源码清理分支：每行非软换行结束会往结果追加 eol，若原输入末尾不在 CRLF 中且结果以 eol 结尾，源码固定切片只删最后一个字符而非按 eol 长度删。当 eol 是两字符 CRLF 且输入末尾无换行时，只删了 LF 留下 CR：实测 body_decode("abc", eol=CRLF) 精确返回 abc 加一个 chr(13)（长度 4），body_decode("a=" 加 CRLF 加 "b", eol=CRLF) 也精确返回 ab 加一个孤立 CR；默认单字符 LF eol 下同输入干净得到 abc。若输入本身以换行结尾（如 line1 加 CRLF 加 line2 加 CRLF 经 CRLF eol 编码再以 CRLF eol 解码），因输入末字符是换行，清理分支不触发，往返与原 CRLF 字符串完全相等。

收尾三行 `qpm_latin1_bridge_only_cr_changes=true`、`qpm_no_cr_bridge_lossless_255=true` 与 `b64_all256_lossless_with_eol_choice=true` 给出选型铁证。原始 bytes 必须走 quoprimime 时，latin-1 桥把 0 到 255 每字节映射到同码点字符，恰好对齐 256 项映射表下标。对完整 bytes(range(256)) 先 latin-1 解码再编码，得到的 s 满足 isascii() 为 True（非 ASCII 字节全变 =XX），body_decode(s) 返回 str 且长度仍 256，内容精确等于原字符串把每个 chr(13) 换成 chr(10) 的版本。再 encode 回 latin-1 字节逐位比对，不同下标列表精确只有 [13]：该位置从 13 变 10，其余 255 个字节全同。原因是编码与解码里的 splitlines 都把 CR、LF、CRLF 当行分隔切掉再按默认 LF eol 重连，单独 CR 被归一化成 LF。若排除回车字节（取 0 到 255 中非 13 的 255 个字节）做同样 latin-1 桥往返，还原 bytes 与原 255 字节 100% 相等——LF 值 10 本来就是默认 eol 往返不变，只有 CR 13 被改写。因此含回车的二进制 payload（数据包、压缩流、加密块）不能靠 latin-1 桥加 quoprimime 做无损编码。反观 base64mime：同一完整 256 字节分别用默认 LF 和自定义 CRLF eol 编码再解码，两次都与原 256 字节完全相等，返回类型严格是新的 bytes 实例，也无映射表类型冲突。结论落地：文本行正文要可读与空白保护选 str 域的 quoprimime，任意二进制无损编码选 base64mime。

## 注意事项与适用边界

- base64mime 自定义 maxlinelen 必须取 4 的倍数；传 19 或 22 这类值会让中间编码块自带填充等号，拼接后整体 body_decode 只解出第一块而静默丢数据。
- Python 3.13.10 的 quoprimime 正文编码与解码都是 str 域函数；只有空 bytes 解码因提前返回会原样返回空 bytes，非空 bytes 一律抛 TypeError。
- quoprimime 解码器对每行先执行 rstrip 剥掉未编码行尾空白；手写测试输入或外部未规范编码的数据若依赖行尾空格，应先确认是 =20 或 =09 编码形式。
- 对任意含回车字节 13 的二进制负载不要用 latin-1 桥走 quoprimime，回车会被行归一化改成换行 10；此类数据直接用 base64mime 往返。

