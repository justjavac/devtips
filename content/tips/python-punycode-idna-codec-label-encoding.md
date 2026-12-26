---
title: Python punycode 与 idna：前缀映射与单标签接口边界
slug: python-punycode-idna-codec-label-encoding
summary: 裸 punycode 不加前缀，IDNA 会小写映射并加 xn--，单标签与完整域名接口不可混用
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-16'
publishedAt: '2026-09-16'
tags:
- python
- idna
- punycode
- encoding
- stdlib
---

Python 标准库把 punycode 与 idna 注册为两套不同的文本编码器，前者只做 RFC 3492 字符重编码，后者叠加了 Nameprep 映射、ACE 前缀与域名标签校验，混淆它们处理国际化域名时极易出现静默错码与接口误用。

产物差异最先出现：`'bücher'` 经 `'punycode'` 得 `b'bcher-kva'`，无 `xn--`；纯 ASCII 的 `'example'` 也变 `b'example-'`。`'idna'` 先做 Nameprep 映射（大写转小写、`ß` 变 `'ss'`），仍含非 ASCII 才加 `xn--`，所以 `'faß.de'` 得 `b'fass.de'`，与浏览器 UTS #46 非过渡规则的 `xn--fa-hia.de` 不同，跨端比对要看映射标准。

接口粒度是第二个坑：`ToASCII` 与 `ToUnicode` 只处理单标签、不拆句点。`ToASCII` 接收 `'bücher.de'` 不报错却返回错误串 `b'xn--bcher.de-65a'`，`ToUnicode` 接收 `b'xn--bcher-kva.de'` 则抛 `UnicodeDecodeError`。单标签才用这两个函数，带点域名统一走 `.encode('idna')` 与 `.decode('idna')`，由 codec 拆分标签。

第三层差异在安全边界：IDNA 编解码强制只接受 `'strict'` 错误处理策略，传 `'ignore'` 或 `'replace'` 直接抛 `UnicodeError`，防止非法字符被静默删改后把恶意域名洗成另一个域名；裸 `'punycode'` 解码却允许 `'ignore'` 和 `'replace'`，且不剥离 `xn--` 也不校验规范性。把带 ACE 前缀的字节误交给裸 punycode 解码不会报错，只会安静地产出错误单词，这正是分清两层职责后最该记住的教训。

## 操作与核心参数

下面的核心脚本在 Python 3.13.10 上直接调用 `'punycode'` 与 `'idna'` 两种标准编码器，对比单标签编码表、大小写与 `ß` 往返差异、`ToASCII`/`ToUnicode` 喂入带点域名的后果、拿错解码器的静默错误输出，以及 `errors`、标签 63 字节上限与整域总长度的实测边界。

```python
import encodings.idna as idna

print('--- 单标签编码对照 ---')
for s in ['bücher', 'Bücher', 'example', 'faß', '中文']:
    print(f'{s!r}: puny={s.encode("punycode")} ToASCII={idna.ToASCII(s)} idna={s.encode("idna")}')

print('--- 大小写与 sharp s 的往返差异 ---')
print('Bücher puny 往返:', 'Bücher'.encode('punycode').decode('punycode') == 'Bücher')
print('faß.de 编码:', 'faß.de'.encode('idna'), '解码:', b'fass.de'.decode('idna'))

print('--- 单标签函数与完整域名 codec 的分工 ---')
print("ToASCII('bücher.de') 错误整体编码:", idna.ToASCII('bücher.de'))
print("'bücher.de'.encode('idna') 正确分标签:", 'bücher.de'.encode('idna'))
print("b'xn--bcher-kva.de' 用 codec 解码:", b'xn--bcher-kva.de'.decode('idna'))
try:
    idna.ToUnicode(b'xn--bcher-kva.de')
except UnicodeDecodeError as e:
    print('ToUnicode 喂带点域名报错:', type(e).__name__, e.reason, '0x2e' in str(e))

print('--- 拿错 codec 静默解错不报错 ---')
wrong = b'xn--bcher-kva'.decode('punycode')
print('ACE 串误用 punycode 解码:', ascii(wrong), '与正确值相等:', wrong == 'bücher')
print("无分隔符 b'abc' 解码码点:", [ord(c) for c in b'abc'.decode('punycode')])

print('--- 严格 errors、长度与总量边界 ---')
for label, fn in [
    ("errors='ignore'", lambda: 'bücher'.encode('idna', errors='ignore')),
    ('64 个 a 单标签', lambda: ('a' * 64).encode('idna')),
    ("57 个 ü 标签长度", lambda: len(('ü' * 57).encode('idna'))),
    ('5 段 63 字节标签总长', lambda: len(('.'.join(['a' * 63] * 5)).encode('idna'))),
]:
    try:
        print(label, '->', fn())
    except UnicodeError as e:
        print(label, '->', type(e).__name__, getattr(e, 'reason', str(e)))
```

| 本机实测表现与使用边界 | 默认行为与所属层级 | 本机实测表现与使用边界 |
|---|---|---|
| `str.encode('punycode')` 与 `bytes.decode('punycode')` | RFC 3492 纯 Punycode 编解码，不处理 IDNA 前缀与字符串映射 | 编码返回 `bytes` 且纯 ASCII 末尾也加 `-` 分隔符，解码不剥离 `xn--` 前缀 |
| `idna.ToASCII(label)` 单标签编码函数 | Nameprep 映射后纯 ASCII 直接返回，否则 punycode 编码再拼 `xn--` | `bücher` 得 `b'xn--bcher-kva'`，带点域名被当成一个标签静默编错 |
| `idna.ToUnicode(label)` 单标签解码函数 | 校验长度上限、剥 `xn--` 后解码并做 `ToASCII` 往返一致性复核 | 单标签返回 `str`；带点输入抛 `UnicodeDecodeError` 且消息含 `0x2e` |
| `str.encode('idna')` 与 `bytes.decode('idna')` | 多标签完整域名接口，按点拆分逐个标签调用 `ToASCII` 或 `ToUnicode` | 保留末尾单个根点，把中文句号与全角句点归一为 ASCII 句点分隔 |
| `nameprep` 字符串准备映射（RFC 3454） | 仅在标签无法走纯 ASCII 快速路径时执行大小写折叠与映射 | 非 ASCII 标签里 `B` 变 `b`、`ß` 变 `ss`；纯 ASCII 快速路径保留原大小写 |
| 单标签字节长度上限规则（小于 64 字节） | 校验最终 ACE 编码后的字节长度，最大允许 63 字节而非 64 | `'a'*63` 通过，`'a'*64` 抛 `UnicodeEncodeError` 且原因字段为 `label too long` |
| `errors` 容错参数与错误处理策略 | IDNA 层强制只允许 `strict`，punycode 解码层额外允许容错策略 | IDNA 传 `ignore` 或 `replace` 抛基类 `UnicodeError` 报不支持该处理策略 |
| `ToUnicode` 的 1024 与往返双重护栏 | 输入长度先过大于 1024 上限防资源耗尽，解码后再编码比对原标签 | 1024 字节 ASCII 原样返回，1025 字节抛 `label way too long` 防异常输入 |

## 跨境电商后台批量转换国际化域名时的接口分流

想象你在维护一个跨境电商后台的多语言域名导入任务：运营从表格里粘贴进来的条目既有裸品牌词 `'bücher'`、`'faß'`，也有带国家后缀的完整域名 `'bücher.de'`、带根尾点的 `'bücher.de.'`，还有运营顺手用中文句号或全角句点分隔的 `'bücher。de'`。系统需要把这些输入统一转换成可写入 DNS 与 HTTP 客户端配置的 ASCII 域名，同时把库里的 `xn--` 记录还原成可读品牌名做人工复核。

正确的落地步骤是把「域名规整与 ACE 编解码」和「单标签底层重编码」彻底分开：导入端一律先检查输入是否非空、是否混入异常空白字符，然后直接对字符串调用 `.encode('idna')` 得到完整域名的 ASCII 字节（中文句号 U+3002、全角句点 U+FF0E 与半角句点 U+FF61 会被映射层统一成英文句点），随后你自己再检查最终 `ace_bytes` 总长度不超过 DNS 允许的 253 字节上限。千万不要为了方便对每个 `.` 切分后的片段去调用 `punycode` 编码再手工拼前缀，也不要把整串带点域名丢给 `idna.ToASCII` 图省事，后者会把句点揉进 punycode 流里产出错误标签。

回显与审核端反过来，从数据库读出的 `bytes` 类型 ACE 域名直接调用 `.decode('idna')` 还原多标签可读域名。如果某个接口传来的是 `str` 文本，先确认它是 ASCII 后用 `.encode('ascii')` 转成 `bytes` 再调 `.decode('idna')`，避开 `codecs.decode` 直接传 `str` 给 `'idna'` 解码器时触发 `TypeError` 的底层类型分支。最后所有捕获都围绕 `UnicodeError` 展开并记录 `type(e).__name__` 与错误原因，不要试图加 `errors = 'ignore'` 让报错静默消失——宁可拒绝单条脏数据进入人工队列，也不要让一个被悄悄删字的域名进入解析配置。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import codecs
import io
import encodings.idna as idna
import encodings.punycode as pm


def grab_exc(fn, exc_type, needle=None, exact_type_name=None):
    try:
        fn()
    except Exception as exc:
        if not isinstance(exc, exc_type):
            return None
        if exact_type_name is not None and type(exc).__name__ != exact_type_name:
            return None
        if needle is not None and needle not in str(exc):
            return None
        return exc
    return None


def c01():
    p_info = codecs.lookup('punycode')
    i_info = codecs.lookup('idna')
    assert p_info.name == 'punycode' and i_info.name == 'idna'
    assert p_info.incrementalencoder is not None and i_info.incrementalencoder is not None
    assert p_info.incrementaldecoder is not None and i_info.incrementaldecoder is not None
    assert pm.punycode_encode('bücher') == b'bcher-kva'
    assert pm.punycode_decode(b'bcher-kva', 'strict') == 'bücher'
    assert not hasattr(pm, 'ToASCII') and not hasattr(pm, 'ToUnicode')
    assert callable(idna.ToASCII) and callable(idna.ToUnicode) and callable(idna.nameprep)
    assert pm.Codec().encode('bücher') == (b'bcher-kva', 6)
    assert pm.Codec().decode(b'bcher-kva', 'strict') == ('bücher', 9)
    return True


def c02():
    table = {
        'bücher': b'bcher-kva',
        'Bücher': b'Bcher-kva',
        'example': b'example-',
        'ab': b'ab-',
        'faß': b'fa-hia',
        '中文': b'fiq228c',
    }
    for src, expected in table.items():
        assert src.encode('punycode') == expected
        assert expected.decode('punycode') == src
        assert src.encode('punycode').decode('punycode') == src
    assert 'Bücher'.encode('punycode').decode('punycode') == 'Bücher'
    assert b'example-'.decode('punycode') == 'example'
    assert ''.encode('punycode') == b'' and b''.decode('punycode') == ''
    return True


def c03():
    assert 'bücher'.encode('idna') == b'xn--bcher-kva'
    assert idna.ToASCII('bücher') == b'xn--bcher-kva'
    assert 'Bücher'.encode('idna') == b'xn--bcher-kva'
    assert 'Bücher'.encode('punycode') == b'Bcher-kva'
    assert 'faß'.encode('idna') == b'fass' and idna.ToASCII('faß') == b'fass'
    assert 'faß.de'.encode('idna') == b'fass.de'
    assert 'faß'.encode('punycode') == b'fa-hia' and b'fa-hia'.decode('punycode') == 'faß'
    assert '中文'.encode('idna') == b'xn--fiq228c'
    assert idna.nameprep('BÜCHER') == 'bücher'
    assert idna.ace_prefix == b'xn--' and idna.sace_prefix == 'xn--'
    return True


def c04():
    assert b'bcher-kva'.decode('punycode') == 'bücher'
    wrong = b'xn--bcher-kva'.decode('punycode')
    assert [ord(ch) for ch in wrong] == [0x78, 0x6E, 0x2D, 0x2D, 0x62, 0xCA, 0x63, 0x68, 0x65, 0x72]
    assert wrong == 'xn--b\xca' + 'cher'
    assert wrong != 'xn--b\xe4cher'
    assert b'abc-'.decode('punycode') == 'abc'
    assert b'-'.decode('punycode') == ''
    assert b'bcher-kva-'.decode('punycode') == 'bcher-kva'
    assert [ord(ch) for ch in b'abc'.decode('punycode')] == [0x82, 0x81, 0x80]
    return True


def c05():
    assert b'xn--bcher-kva'.decode('idna') == 'bücher'
    assert b'bcher-kva'.decode('idna') == 'bcher-kva'
    assert b'xn--bcher-kva.de'.decode('idna') == 'bücher.de'
    assert b'fass.de'.decode('idna') == 'fass.de'
    assert b''.decode('idna') == ''
    assert b'a..b'.decode('idna') == 'a..b'
    assert b'xn--bcher-kva.'.decode('idna') == 'bücher.'
    assert '.xn--bcher-kva'.encode('ascii').decode('idna') == '.bücher'
    return True


def c06():
    assert idna.ToASCII('bücher') == b'xn--bcher-kva'
    assert idna.ToUnicode(b'xn--bcher-kva') == 'bücher'
    assert idna.ToUnicode(b'example') == 'example'
    bad_ascii = idna.ToASCII('bücher.de')
    good_ascii = 'bücher.de'.encode('idna')
    assert bad_ascii == b'xn--bcher.de-65a' and good_ascii == b'xn--bcher-kva.de'
    assert bad_ascii != good_ascii
    assert idna.ToASCII('bücher.de.') == b'xn--bcher.de.-q9a'
    assert 'bücher.de.'.encode('idna') == b'xn--bcher-kva.de.'
    e1 = grab_exc(lambda: idna.ToUnicode(b'xn--bcher-kva.de'), UnicodeDecodeError, '0x2e')
    e2 = grab_exc(lambda: idna.ToUnicode('xn--bcher-kva.de'), UnicodeDecodeError, '0x2e')
    assert e1 is not None and e2 is not None
    return True


def c07():
    assert ''.encode('idna') == b''
    e_empty = grab_exc(lambda: idna.ToASCII(''), UnicodeEncodeError, 'label empty')
    assert e_empty is not None
    for bad in ('bücher..de', '.de', '.', '..', 'a..', 'bücher。。de'):
        exc = grab_exc(lambda b=bad: b.encode('idna'), UnicodeEncodeError, 'label empty')
        assert exc is not None, repr(bad)
    assert 'bücher.de.'.encode('idna') == b'xn--bcher-kva.de.'
    assert 'bücher。bücher'.encode('idna') == b'xn--bcher-kva.xn--bcher-kva'
    assert 'bücher．de'.encode('idna') == b'xn--bcher-kva.de'
    assert 'bücher｡de'.encode('idna') == b'xn--bcher-kva.de'
    assert idna.ToASCII('bücher..de') == b'xn--bcher..de-q9a'
    return True


def c08():
    assert 'BUCHER.DE'.encode('idna') == b'BUCHER.DE'
    assert idna.ToASCII('BUCHER') == b'BUCHER'
    assert 'bücher.DE'.encode('idna') == b'xn--bcher-kva.DE'
    assert 'BÜCHER.DE'.encode('idna') == b'xn--bcher-kva.DE'
    assert idna.nameprep('BUCHER.DE') == 'bucher.de'
    assert 'a b'.encode('idna') == b'a b'
    assert idna.ToASCII('a b') == b'a b'
    assert 'a b.c'.encode('idna') == b'a b.c'
    assert b'BUCHER.DE'.decode('idna') == 'BUCHER.DE'
    return True


def c09():
    assert len(('a' * 63).encode('idna')) == 63
    e64 = grab_exc(lambda: ('a' * 64).encode('idna'), UnicodeEncodeError, 'label too long')
    e64b = grab_exc(lambda: idna.ToASCII('a' * 64), UnicodeEncodeError, 'label too long')
    assert e64 is not None and e64b is not None and isinstance(e64, UnicodeError)
    u40 = ('ü' * 40).encode('idna')
    assert len(u40) == 46 and len(u40) < 64
    assert ('ü' * 40).encode('punycode') == b'td' + b'a' * 40
    assert len(('ü' * 57).encode('idna')) == 63
    e58 = grab_exc(lambda: ('ü' * 58).encode('idna'), UnicodeEncodeError, 'label too long')
    e100 = grab_exc(lambda: ('ü' * 100).encode('idna'), UnicodeEncodeError, 'label too long')
    assert e58 is not None and e100 is not None
    long_domain = '.'.join(['a' * 63] * 5)
    assert len(long_domain.encode('idna')) == 319
    assert len(idna.ToUnicode(b'a' * 1024)) == 1024
    e1025 = grab_exc(lambda: idna.ToUnicode(b'a' * 1025), UnicodeDecodeError, 'label way too long')
    assert e1025 is not None
    return True


def c10():
    for call, msg in [
        (lambda: 'bücher'.encode('idna', errors='ignore'), 'Unsupported error handling: ignore'),
        (lambda: b'xn--bcher-kva'.decode('idna', errors='replace'), 'Unsupported error handling: replace'),
        (lambda: b'xn--bcher-kva'.decode('idna', errors='ignore'), 'Unsupported error handling: ignore'),
    ]:
        exc = grab_exc(call, UnicodeError, msg, exact_type_name='UnicodeError')
        assert exc is not None
    assert b'bcher-kva'.decode('punycode', errors='ignore') == 'bücher'
    assert b'a-b'.decode('punycode', errors='ignore') == 'a'
    for bad in ('xn--üabc', 'XN--üabc'):
        e = grab_exc(lambda b=bad: b.encode('idna'), UnicodeEncodeError, 'Label starts with ACE prefix')
        assert e is not None
    rt = grab_exc(lambda: idna.ToUnicode(b'xn--bcher-kva-'), UnicodeDecodeError, 'IDNA does not round-trip')
    assert rt is not None
    assert idna.ToUnicode(b'xn--bcher-kva') == 'bücher'
    return True


CHECKS = [
    ('codec_registry_and_module_api', c01),
    ('raw_punycode_table_and_case_roundtrip', c02),
    ('idna_nameprep_prefix_and_sharp_s', c03),
    ('punycode_decode_no_ace_and_raw_digits', c04),
    ('idna_codec_decode_fastpath_and_labels', c05),
    ('single_label_functions_dot_pitfall', c06),
    ('empty_label_root_dot_and_unicode_dots', c07),
    ('ascii_fastpath_case_and_space_quirks', c08),
    ('length_limits_label_and_1024_guard', c09),
    ('strict_errors_ace_conflict_and_roundtrip_guard', c10),
]

results = []
for key, fn in CHECKS:
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))

if len(results) != 10 or not all(v for _, v in results):
    print('FAILED:' + ','.join(k for k, v in results if not v))
    raise SystemExit(1)

for key, _ in results:
    print(f'{key}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
codec_registry_and_module_api=true
raw_punycode_table_and_case_roundtrip=true
idna_nameprep_prefix_and_sharp_s=true
punycode_decode_no_ace_and_raw_digits=true
idna_codec_decode_fastpath_and_labels=true
single_label_functions_dot_pitfall=true
empty_label_root_dot_and_unicode_dots=true
ascii_fastpath_case_and_space_quirks=true
length_limits_label_and_1024_guard=true
strict_errors_ace_conflict_and_roundtrip_guard=true
```

![Python punycode 与 idna：前缀映射与单标签接口边界 终端实测输出截图](/images/python-punycode-idna-codec-label-encoding-output.png)

先看编码层与注册结构：`codec_registry_and_module_api=true` 说明 `codecs.lookup('punycode').name` 与 `codecs.lookup('idna').name` 就是标准编码名，且两者的 `CodecInfo` 都提供非空的 `incrementalencoder` 与 `incrementaldecoder` 属性。但要注意模块底层函数与类方法的返回形态不同：`encodings.punycode.punycode_encode('bücher')` 直接返回 `bytes` 值 `b'bcher-kva'`，而 `punycode_decode(text, errors)` 的第二个位置参数 `errors` 是必填的（只传一个参数会抛 `TypeError`）；相比之下 `Codec().encode` 与 `Codec().decode` 遵循 Python codec 协议返回二元组，例如 `('bücher', 9)` 中的第二个元素表示消费的输入长度。`ToASCII` 和 `ToUnicode` 只存在于 `encodings.idna` 模块，`encodings.punycode` 里没有这两个名字。`raw_punycode_table_and_case_roundtrip=true` 实测确认了 `'bücher'` 编成 `b'bcher-kva'`、`'Bücher'` 编成 `b'Bcher-kva'` 且解码精确还原大写 `'B'`、`'example'` 编成 `b'example-'`、`'faß'` 编成 `b'fa-hia'`、空串编成 `b''`。纯 ASCII 串末尾那个短横线是 Punycode 算法的分隔符：源码 `punycode_decode` 用 `text.rfind(b"-")` 找最后一个短横线，前半截作为基本 ASCII 段 `base`，后半截作为扩展数字段 `extended`；末尾带分隔符表示扩展段为空，所以解码能剥掉分隔符还原 `'example'`。`idna_nameprep_prefix_and_sharp_s=true` 则验证了 IDNA 层的职责：非 ASCII 标签经 `nameprep` 映射后 `'Bücher'` 的大写被抹平成 `b'xn--bcher-kva'`，德文 `ß`（U+00DF）在 IDNA 2003 的 Nameprep 里映射成两个 ASCII 字母 `'ss'`，于是 `'faß'` 直接产出 `b'fass'`，连 `xn--` 前缀都不需要加；而裸 punycode 保留 `ß` 编成 `b'fa-hia'` 且往返不变。如果系统拿 Python 结果去和现代浏览器地址栏的 UTS #46 非过渡映射结果逐字节比较，`faß` 类域名出现 `'fass'` 与 `'xn--fa-hia'` 两种形态就不足为奇了。

解码层的两个「不报错但结果不对」是这套编码器最危险的地方，`punycode_decode_no_ace_and_raw_digits=true` 和 `idna_codec_decode_fastpath_and_labels=true` 把它们钉死了。把 `b'xn--bcher-kva'` 喂给 `'punycode'` 解码得到的是 `'xn--b\xca' + 'cher'`（`ascii()` 打印为 `'xn--b\xcacher'`，十个码位依次是 `0x78, 0x6e, 0x2d, 0x2d, 0x62, 0xca, 0x63, 0x68, 0x65, 0x72`），而不是网上有些资料误写的 `\xe4` 版本：原因是解码器只在最后一个短横线处切开，把 `xn--bcher` 全部当成基本字符原样保留，再对 `kva` 扩展段解码插入了一个码位 `U+00CA`。同理 `b'abc-'` 解码得到 `'abc'`，单独一个 `b'-'` 解码得到空字符串 `''`，而完全不带短横线的 `b'abc'` 会走 `pos == -1` 分支把整串大写后当扩展数字流处理，产出 `[0x82, 0x81, 0x80]` 三个控制码位——所以绝不能用 `'punycode'` 解码器去解普通 ASCII 文本。反过来 `'idna'` 解码器在 `Codec.decode` 开头有 `if ace_prefix not in input.lower()` 快速路径：`b'bcher-kva'.decode('idna')` 不含 `xn--`，直接按普通 ASCII 解码返回 `'bcher-kva'`，不会替你做 punycode 解码。一旦包含 `xn--`（不区分大小写），codec 就按 `b'.'` 拆成多个标签逐个调 `ToUnicode` 再用 `'.'.join` 拼回，所以 `b'xn--bcher-kva.de'.decode('idna')` 得到 `'bücher.de'`，`b'fass.de'` 得到 `'fass.de'`，空字节输入返回 `''`，末尾根点 `b'xn--bcher-kva.'` 保留为 `'bücher.'`。另外解码路径不像编码路径那样拒绝空标签：`b'a..b'.decode('idna')` 得到 `'a..b'`，`b'.xn--bcher-kva'` 解码得到 `'.bücher'`，因为非 ACE 的空标签经过 `ToUnicode` 时直接走 `str(label, 'ascii')` 返回空串，编码与解码在空标签上的严格程度并不对称。

接口粒度与空标签边界由 `single_label_functions_dot_pitfall=true`、`empty_label_root_dot_and_unicode_dots=true` 和 `ascii_fastpath_case_and_space_quirks=true` 三项共同验证。`idna.ToASCII` 和 `idna.ToUnicode` 都是单标签函数：`ToASCII('bücher.de')` 对带点域名完全不报错，而是把 `'bücher.de'` 整体送进 punycode 编码，拼出错误的 `b'xn--bcher.de-65a'`，与正确分标签编码 `b'xn--bcher-kva.de'` 不相等；带根点调用 `ToASCII('bücher.de.')` 也得到怪结果 `b'xn--bcher.de.-q9a'`。`ToUnicode` 遇到带点输入则更直接地抛 `UnicodeDecodeError`，字节与字符串两种入参都报，消息里含 `0x2e`（`.` 的 ASCII 十六进制），底层原因文本是 punycode 扩展码点 `'46'`（46 正是句点的十进制值）。空输入方面，`''.encode('idna')` 因 `Codec.encode` 开头特判 `if not input` 返回 `b''`，而单标签 `idna.ToASCII('')` 抛 `'label empty'`；`'bücher..de'`、`'.de'`、`'.'`、`'..'`、`'a..'` 经 codec 编码都会因空标签报 `'label empty'`，但 `idna.ToASCII('bücher..de')` 不拆分点所以返回 `b'xn--bcher..de-q9a'`。好在末尾单个根点 `'bücher.de.'` 经 codec 编码合法保留为 `b'xn--bcher-kva.de.'`。Nameprep 的分隔符映射也很省心：U+3002 `。`、U+FF0E `．`、U+FF61 `｡` 都会被统一映射成普通英文句点，`'bücher。bücher'` 编码成 `b'xn--bcher-kva.xn--bcher-kva'`。最容易打破直觉的是 ASCII 快速路径：源码第 1 步先试 `label.encode('ascii')` 成功就跳过 Nameprep 直接返回，所以 `'BUCHER.DE'.encode('idna')` 结果仍是全大写 `b'BUCHER.DE'`；混排时 `'bücher.DE'` 得到 `b'xn--bcher-kva.DE'`（非 ASCII 标签被映射成小写，ASCII 标签 `'DE'` 走快速路径保留大写），尽管单独调用 `idna.nameprep('BUCHER.DE')` 确实会返回小写 `'bucher.de'`。另外源码注释明确写着 `UseSTD3ASCIIRules is false`，ASCII 快速路径只查长度 `0 < len < 64`，因此 `'a b'.encode('idna')` 和 `idna.ToASCII('a b')` 都会原样返回含空格的 `b'a b'`——标准库 IDNA codec 不替你过滤空格或校验主机名字符合法性，对外部输入做严格主机名校验时必须自己补一道字符白名单。

最后是长度护栏、错误处理与防伪装校验：`length_limits_label_and_1024_guard=true` 证实单标签限制的是编码后的字节数 `< 64` 而非原字符串字符数。`'a' * 63` 恰好 63 字节通过，`'a' * 64` 抛 `UnicodeEncodeError`（消息 reason 为 `'label too long'`）；非 ASCII 压缩后长度差异很大，40 个 `'ü'` 的 punycode 结果是 `b'td'` 加 40 个 `'a'` 共 42 字节，加 `xn--` 后总长是 46 字节（本机实测 46，不是某些记录里的 49），按 `n + 6` 字节推算 `'ü' * 57` 恰好达到 63 字节上限通过，而 `'ü' * 58` 变成 64 字节就抛 `'label too long'`。整域总长度完全不检查：5 个 63 字节标签用点连成的 315 字符域名编码后总长 319 字节依然成功返回，因此写入 DNS 配置前必须自己补 `len(ace_bytes) <= 253`（含根尾点不超过 254）的检查。`ToUnicode` 另有两道独有防线：第一道是解码前的 `len(label) > 1024` 检查，1024 字节 ASCII 原样返回，1025 字节抛 `'label way too long'` 防止超长输入拖垮 Nameprep；第二道是第 6、7 步的往返一致性校验，解码后再调一次 `ToASCII` 并小写比对。`strict_errors_ace_conflict_and_roundtrip_guard=true` 验证了三组安全规则：IDNA 编码与解码传 `'ignore'`、`'replace'` 都会抛出类型名恰好为 `'UnicodeError'` 的基类异常（注意基类实例没有 `UnicodeEncodeError` 那样的 `.reason` 属性，读 `.reason` 会再抛 `AttributeError`），消息为 `'Unsupported error handling: ignore'` 或 `'replace'`；而 `'punycode'` 解码允许 `'ignore'`。以 `xn--` 开头却含非 ASCII 的标签（包括大写 `'XN--üabc'`）在 `ToASCII` 第 5 步被 `'Label starts with ACE prefix'` 拒绝，防止双重编码与伪装 ACE 前缀；非规范编码如 `b'xn--bcher-kva-'` 在 `ToUnicode` 往返比对时因与原串不一致而抛含 `'IDNA does not round-trip'` 的 `UnicodeDecodeError`，而裸 punycode 解码根本不会做这道校验。

## 常见报错与排查对照

下表汇总了在 Python 3.13.10 上调用 punycode 与 idna 编解码器时最常见的报错现象、异常文本特征与根因，并给出对应的安全改法，便于在日志排障时按异常类型和原因字段快速定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `AttributeError` 提示模块无 `ToASCII` 属性 | 把 `ToASCII` 当成 punycode 模块的函数调用，混淆了两个模块结构 | `ToASCII` 只在 `encodings.idna`；日常优先直接用 `.encode('idna')` 走 codec 接口 |
| `UnicodeDecodeError` 且消息含 `0x2e` | 给单标签函数 `idna.ToUnicode` 传入了带英文句点的完整域名 | 改用 `bytes.decode('idna')` 处理完整多标签域名，句点由 codec 负责拆分 |
| `UnicodeEncodeError` 原因 `label empty` | 编码连续点、前导点、单独的 `.` 或对空串直接调单标签 `ToASCII` | 编码前先拒绝内部空标签，完整域名用 `.encode('idna')` 并确认根点需求 |
| `UnicodeEncodeError` 原因 `label too long` | 最终 ACE 标签字节长度达到 64 字节或更多（含加 `xn--` 后的长度） | 按编码后字节数校验不超过 63，超长非 ASCII 标签缩短并检查 punycode 膨胀 |
| 基类 `UnicodeError` 报不支持错误处理 | 给 `'idna'` 编码或解码传了 `errors = 'ignore'` 或 `'replace'` 容错策略 | IDNA 必须保持默认 `strict`；需要容错处理时不要施加在域名编码层 |
| 报 `Label starts with ACE prefix` | 标签本身以 `xn--`（大小写均可）开头但 Nameprep 后仍含非 ASCII 字符 | 先检查输入是否已是编码后的 ACE 域名；已是 `xn--` 纯 ASCII 才可直接复用 |
| `TypeError` 报缺少 encoding 参数 | 调用 `codecs.decode` 给 `'idna'` 传了 Python `str` 而非 `bytes` | 统一使用 `bytes.decode('idna')`；确为文本时先显式 `.encode('ascii')` 转字节 |
| 编码通过但域名总长超标或含空格 | codec 只查单标签不超过 63 字节且不启用 STD3 ASCII 规则、不查总长 | 编码后自行检查域名总字节不超过 253，并对主机名做严格字符白名单校验 |

## 增量缓冲、流式切片与错误处理边界的源码级对照

基础用法之外，进阶脚本深入 `encodings/idna.py` 与 `encodings/punycode.py` 的增量编码器、流读写器与底层模块函数，验证 Nameprep 的 Nothing 字符与 BIDI 规则、代理码位在纯算法层的待遇、大小写标记位细节，以及为什么 `StreamWriter` 分次写单词会拼出损坏标签而增量编码器却能按标签边界缓冲。

```python
import codecs
import io
import encodings.idna as idna
import encodings.punycode as pm


def grab_exc(fn, exc_type, needle=None, exact_type_name=None):
    try:
        fn()
    except Exception as exc:
        if not isinstance(exc, exc_type):
            return None
        if exact_type_name is not None and type(exc).__name__ != exact_type_name:
            return None
        if needle is not None and needle not in str(exc):
            return None
        return exc
    return None


def a01():
    assert idna.nameprep('bu\u00adcher') == 'bucher'
    assert 'bu\u00adcher'.encode('idna') == b'bucher'
    assert idna.nameprep('ΟΣ') == 'οσ'
    e_soft = grab_exc(lambda: '\u00ad'.encode('idna'), UnicodeEncodeError, 'label empty')
    assert e_soft is not None
    e_bidi = grab_exc(lambda: 'a\u05d0'.encode('idna'), UnicodeEncodeError, 'BIDI')
    assert e_bidi is not None and 'BIDI' in str(e_bidi)
    assert '\u05d0\u05d1'.encode('idna') == b'xn--4dbc'
    assert b'xn--4dbc'.decode('idna') == '\u05d0\u05d1'
    return True


def a02():
    assert '😀'.encode('punycode') == b'e28h'
    assert '😀'.encode('idna') == b'xn--e28h'
    assert b'xn--e28h'.decode('idna') == '😀'
    lone = chr(0xD800)
    raw_enc = lone.encode('punycode')
    assert raw_enc == b'ib9b'
    assert lone.encode('punycode', errors='ignore') == b'ib9b'
    raw_dec = raw_enc.decode('punycode')
    assert len(raw_dec) == 1 and ord(raw_dec) == 0xD800
    e_idna = grab_exc(lambda: lone.encode('idna'), UnicodeEncodeError)
    assert e_idna is not None and 'Invalid character' in str(e_idna)
    assert b'ib9b'.decode('punycode', errors='replace').encode('utf-8', 'backslashreplace') == b'\\ud800'
    return True


def a03():
    assert idna.ToUnicode(b'') == '' and idna.ToUnicode('') == ''
    assert idna.ToUnicode(b'example') == 'example'
    e1 = grab_exc(lambda: idna.ToUnicode(b'xn--'), UnicodeEncodeError, 'label empty')
    e2 = grab_exc(lambda: b'xn--'.decode('idna'), UnicodeDecodeError, 'label empty')
    assert e1 is not None and e2 is not None
    e3 = grab_exc(lambda: idna.ToUnicode(b'xn--a'), UnicodeEncodeError)
    assert e3 is not None and 'Invalid character' in str(e3)
    e4 = grab_exc(lambda: idna.ToUnicode('ü'), UnicodeEncodeError, 'Invalid character in IDN label')
    assert e4 is not None
    e5 = grab_exc(lambda: b'\xff'.decode('idna'), UnicodeDecodeError, 'ordinal not in range(128)')
    assert e5 is not None
    return True


def a04():
    assert 'Bücher'.encode('punycode') == b'Bcher-kva'
    assert b'BCHER-KVA'.decode('punycode') == 'B\u00fcCHER'
    assert 'BÜCHER'.encode('punycode') == b'BCHER-2pa'
    assert b'BCHER-2pa'.decode('punycode') == 'BÜCHER'
    assert 'XN--BCHER-KVA'.encode('idna') == b'XN--BCHER-KVA'
    assert b'XN--BCHER-KVA'.decode('idna') == 'B\u00fcCHER'
    assert idna.ToUnicode(b'XN--BCHER-KVA') == 'B\u00fcCHER'
    assert b'xn--bcher-kva'.decode('idna') == 'bücher'
    return True


def a05():
    enc = codecs.getincrementalencoder('idna')()
    p1 = enc.encode('bü')
    p2 = enc.encode('cher.de')
    p3 = enc.encode('', final=True)
    assert p1 == b'' and p2 == b'xn--bcher-kva.' and p3 == b'de'
    assert p1 + p2 + p3 == 'bücher.de'.encode('idna')
    e_inc = grab_exc(lambda: codecs.getincrementalencoder('idna')(errors='ignore').encode('abc'), UnicodeError, 'Unsupported error handling: ignore')
    assert e_inc is not None
    e_kw = grab_exc(lambda: codecs.getincrementalencoder('idna')().encode('abc', errors='ignore'), TypeError)
    assert e_kw is not None
    enc_pos = codecs.getincrementalencoder('idna')()
    assert enc_pos.encode('abc', False) == b'' and enc_pos.encode('', True) == b'abc'
    return True


def a06():
    enc = codecs.getincrementalencoder('punycode')()
    p1 = enc.encode('bü')
    p2 = enc.encode('cher')
    p3 = enc.encode('', final=True)
    assert p1 == b'b-eha' and p2 == b'cher-' and p3 == b''
    assert p1 + p2 != 'bücher'.encode('punycode')
    assert 'bücher'.encode('punycode') == b'bcher-kva'
    dec = codecs.getincrementaldecoder('punycode')()
    assert dec.decode(b'bcher-kva') == 'bücher' and dec.decode(b'', final=True) == ''
    dec_split = codecs.getincrementaldecoder('punycode')()
    assert dec_split.decode(b'bcher-') == 'bcher'
    assert codecs.getincrementalencoder('punycode')(errors='bad').encode('abc') == b'abc-'
    e_dec = grab_exc(lambda: codecs.getincrementaldecoder('punycode')(errors='bad').decode(b'abc'), UnicodeError)
    assert e_dec is not None
    return True


def a07():
    dec = codecs.getincrementaldecoder('idna')()
    d1 = dec.decode(b'xn--bcher-')
    d2 = dec.decode(b'kva.de')
    d3 = dec.decode(b'', final=True)
    assert d1 == '' and d2 == 'bücher.' and d3 == 'de'
    assert d1 + d2 + d3 == 'bücher.de' == b'xn--bcher-kva.de'.decode('idna')
    e_ctor = grab_exc(lambda: codecs.getincrementaldecoder('idna')(errors='ignore').decode(b'xn--'), UnicodeError)
    assert e_ctor is not None
    e_str = grab_exc(lambda: codecs.getincrementaldecoder('idna')().decode('xn--bcher-kva.', final=True), TypeError, "can't concat str to bytes")
    assert e_str is not None
    e_raw = grab_exc(lambda: codecs.getincrementaldecoder('idna')().decode(b'\xff'), UnicodeDecodeError, 'ordinal not in range(128)')
    assert e_raw is not None
    return True


def a08():
    assert codecs.decode('bcher-kva', 'punycode') == 'bücher'
    assert codecs.decode(b'bcher-kva', 'punycode') == 'bücher'
    e_t = grab_exc(lambda: codecs.decode('xn--bcher-kva', 'idna'), TypeError, 'string argument without an encoding')
    assert e_t is not None
    assert codecs.decode(b'xn--bcher-kva', 'idna') == 'bücher'
    assert codecs.encode('bücher', 'idna') == b'xn--bcher-kva'
    assert codecs.encode('bücher', 'punycode') == b'bcher-kva'
    e_attr = grab_exc(lambda: codecs.encode('bücher'.encode('utf-8'), 'idna'), AttributeError, "'bytes' object has no attribute 'encode'")
    assert e_attr is not None
    assert pm.punycode_decode('bcher-kva', 'strict') == 'bücher'
    assert pm.punycode_encode('') == b''
    return True


def a09():
    buf = io.BytesIO()
    writer_cls = codecs.getwriter('idna')
    w = writer_cls(buf)
    assert type(w).encode is idna.Codec.encode
    w.write('bü')
    w.write('cher.de')
    got_split = buf.getvalue()
    assert got_split == b'xn--b-ehacher.de'
    assert got_split != 'bücher.de'.encode('idna')
    buf_single = io.BytesIO()
    ws = writer_cls(buf_single)
    ws.write('bücher.de')
    assert buf_single.getvalue() == b'xn--bcher-kva.de'
    buf_p = io.BytesIO()
    wp = codecs.getwriter('punycode')(buf_p)
    assert type(wp).encode is pm.Codec.encode
    wp.write('bücher')
    assert buf_p.getvalue() == b'bcher-kva'
    sr = codecs.getreader('idna')(io.BytesIO(b'xn--bcher-kva.de'))
    assert sr.read() == 'bücher.de'
    sr_p = codecs.getreader('punycode')(io.BytesIO(b'bcher-kva'))
    assert sr_p.read() == 'bücher'
    return True


def a10():
    sr = codecs.getreader('idna')(io.BytesIO(b'xn--bcher-kva.de'))
    parts = []
    while True:
        ch = sr.read(3)
        if not ch:
            break
        parts.append(ch)
    assert parts == ['xn-', '-bc', 'her', '-kv', 'a.d', 'e']
    assert ''.join(parts) == 'xn--bcher-kva.de'
    sr_p = codecs.getreader('punycode')(io.BytesIO(b'bcher-kva'))
    e_p = grab_exc(lambda: sr_p.read(2), UnicodeDecodeError, 'incomplete punycode string')
    assert e_p is not None
    assert b'b\xffcher-kva'.decode('punycode', errors='ignore') == 'bücher'
    e_strict = grab_exc(lambda: b'b\xffcher-kva'.decode('punycode', errors='strict'), UnicodeDecodeError)
    assert e_strict is not None and e_strict.encoding == 'ascii'
    assert b'a-b'.decode('punycode', errors='replace') == 'a'
    assert b'###'.decode('punycode', errors='replace') == ''
    e_br = grab_exc(lambda: b'bcher-kva'.decode('punycode', errors='backslashreplace'), UnicodeError, 'Unsupported error handling: backslashreplace')
    assert e_br is not None
    return True


CHECKS = [
    ('nameprep_nothing_sigma_and_bidi_rules', a01),
    ('astral_emoji_and_surrogate_codepoint_math', a02),
    ('bare_ace_and_nonascii_str_input_errors', a03),
    ('punycode_case_flags_and_uppercase_ace', a04),
    ('idna_incremental_encoder_buffers_unfinished_label', a05),
    ('punycode_incremental_encoder_no_cross_chunk_memory', a06),
    ('idna_incremental_decoder_dot_boundary_and_types', a07),
    ('codecs_module_encode_decode_input_type_asymmetry', a08),
    ('stream_writer_split_writes_corrupts_labels', a09),
    ('stream_reader_sized_reads_and_puny_base_errors', a10),
]

results = []
for key, fn in CHECKS:
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))

if len(results) != 10 or not all(v for _, v in results):
    print('FAILED:' + ','.join(k for k, v in results if not v))
    raise SystemExit(1)

for key, _ in results:
    print(f'{key}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
nameprep_nothing_sigma_and_bidi_rules=true
astral_emoji_and_surrogate_codepoint_math=true
bare_ace_and_nonascii_str_input_errors=true
punycode_case_flags_and_uppercase_ace=true
idna_incremental_encoder_buffers_unfinished_label=true
punycode_incremental_encoder_no_cross_chunk_memory=true
idna_incremental_decoder_dot_boundary_and_types=true
codecs_module_encode_decode_input_type_asymmetry=true
stream_writer_split_writes_corrupts_labels=true
stream_reader_sized_reads_and_puny_base_errors=true
```

先把视线收回到 Nameprep 内部映射和特殊码位处理，`nameprep_nothing_sigma_and_bidi_rules=true`、`astral_emoji_and_surrogate_codepoint_math=true` 与 `bare_ace_and_nonascii_str_input_errors=true` 三项给出了与日常直觉不同的底层结果。Nameprep 不仅小写化，还会执行 RFC 3454 的 Nothing 字符删除表：`idna.nameprep('bu\u00adcher')` 把软连字符 U+00AD 彻底删掉变成 `'bucher'`，因此 `'bu\u00adcher'.encode('idna')` 映射后已是纯 ASCII，直接返回 `b'bucher'`；但如果整个标签只有一个软连字符 `'\u00ad'`，映射后标签长度变成 0，`ToASCII` 长度检查就会以 `'label empty'` 拒绝它。希腊字母也走 `casefold` 式映射，`idna.nameprep('ΟΣ')` 返回小写 `'οσ'` 而不是保留词尾变形。BIDI 双向文本规则同样在 `nameprep` 里强制执行：把拉丁字母 `a` 与希伯来字母混合成 `'a\u05d0'` 会抛 `UnicodeEncodeError` 且原因含 `'BIDI'`（违反 BIDI requirement 2），而纯希伯来串 `'\u05d0\u05d1'` 正常编成 `b'xn--4dbc'` 且能解码还原。码位层面，punycode 本质是对非负整数码点做广义整数编码，完全不关心 Unicode 语义分类：非 BMP 表情 `'😀'`（U+1F600）编码为 `b'e28h'`、IDNA 编码为 `b'xn--e28h'` 并可完整解码还原；更出人意料的是用运行时 `chr(0xD800)` 构造的代理码位交给裸 `'punycode'` 编码竟能得到 `b'ib9b'`，再解码回来 `ord` 仍是 `55296`（即 `0xD800`），连传 `errors = 'ignore'` 也不会过滤它，因为编码阶段只把它当一个整数处理。而 `'idna'` 编码在 `nameprep` 阶段就把孤立代理码位判为非法并抛 `UnicodeEncodeError`。另外 `idna.ToUnicode` 的异常类型分层非常细：空输入 `b''` 或 `''` 返回空串 `''`；`b'xn--'` 剥前缀后为空在 `ToUnicode` 内部第 6 步调 `ToASCII('')` 时直接抛 `UnicodeEncodeError`（不是 `UnicodeDecodeError`），而 `b'xn--'.decode('idna')` 经 `Codec.decode` 捕获包装后抛 `UnicodeDecodeError` 且原因仍是 `'label empty'`；`ToUnicode(b'xn--a')` 解出控制码位后在 `ToASCII` 复检阶段抛 `UnicodeEncodeError`；给 `ToUnicode` 传非 ASCII 的 `str`（如 `'ü'`）会在第 2 步转 ASCII 失败处抛 `UnicodeEncodeError` 且原因为 `'Invalid character in IDN label'`；给 `'idna'` codec 解码纯高位字节 `b'\xff'` 则报 `UnicodeDecodeError`，原因文本是 `'ordinal not in range(128)'`。所以上层兜底捕获应当抓 `UnicodeError`（同时覆盖 `UnicodeEncodeError` 和 `UnicodeDecodeError`），不要只抓其中一个子类。

大小写标记位与增量编码器的行为在 `punycode_case_flags_and_uppercase_ace=true`、`idna_incremental_encoder_buffers_unfinished_label=true` 和 `punycode_incremental_encoder_no_cross_chunk_memory=true` 里展现得淋漓尽致。Punycode 规范本身有大小写标记机制，但只对基本 ASCII 段的字符记录大小写标志：`'Bücher'` 编成 `b'Bcher-kva'`，而 `'BÜCHER'` 编成 `b'BCHER-2pa'` 且解码能还原 `'BÜCHER'`；反过来如果你手工把基本段改成全大写的 `b'BCHER-KVA'`，基本段字母 `C,H,E,R` 变成大写而扩展段解码出的 `ü` 不在原基本段位置，最终得到的是 `'BüCHER'`（码位序列中 `ü` 为小写 U+00FC）而不是 `'BÜCHER'`。IDNA 层的 ACE 前缀识别则是不区分大小写的：`'XN--BCHER-KVA'` 走纯 ASCII 快速路径编码原样返回 `b'XN--BCHER-KVA'`，而 `b'XN--BCHER-KVA'.decode('idna')` 与 `idna.ToUnicode(b'XN--BCHER-KVA')` 都识别大写 `XN--` 前缀并解出 `'BüCHER'`。增量编码器方面两者差异巨大：`idna` 的 `IncrementalEncoder` 继承 `BufferedIncrementalEncoder`，会缓冲尚未遇到分隔点的末尾标签——先喂 `'bü'` 返回 `b''`，再喂 `'cher.de'` 一次性吐出 `b'xn--bcher-kva.'`（含完整第一个标签和句点），最后 `encode('', final=True)` 吐出剩余的 `b'de'`，三段拼接与 `'bücher.de'.encode('idna')` 完全相等，所以按网络包分块喂入 `idna` 增量编码器只要拼接返回字节就是安全的。而 `punycode` 的 `IncrementalEncoder` 源码只有一行 `return punycode_encode(input)`，完全不使用 `final` 也不缓冲任何字符：分两次喂 `'bü'` 和 `'cher'` 分别得到 `b'b-eha'` 和 `b'cher-'`，拼起来 `b'b-ehacher-'` 与整体编码 `b'bcher-kva'` 毫不相同！同样 `punycode` 的 `IncrementalDecoder` 逐块独立调用 `punycode_decode`：`dec.decode(b'bcher-')` 当场把 `b'bcher'` 当完整串解出 `'bcher'`，跨块拆开的单词会被切碎。给 `punycode` 增量编码器构造时传 `errors = 'bad'` 也不会报错（它的 `encode` 根本不检查 `self.errors`），但 `IncrementalDecoder` 会检查 `self.errors` 是否在 `'strict'`、`'replace'`、`'ignore'` 三个允许值内，否则抛 `UnicodeError`。反过来看 `idna` 增量编码器，它对 `errors` 的检查放在 `_buffer_encode` 里且只认 `'strict'`：构造时传 `errors = 'ignore'` 再调 `.encode('abc')` 抛 `UnicodeError`（消息 `'Unsupported error handling: ignore'`）；而直接在 `.encode('abc', errors='ignore')` 上传 `errors` 关键字则会因 `BufferedIncrementalEncoder.encode(self, input, final=False)` 签名只收两个参数而抛 `TypeError`——不过第二个位置参数可以传，例如 `enc.encode('abc', False)` 返回 `b''` 缓冲，接着 `enc.encode('', True)` 返回 `b'abc'` 完成收尾。

解码端增量缓冲与 `codecs` 模块入口的类型差异由 `idna_incremental_decoder_dot_boundary_and_types=true` 和 `codecs_module_encode_decode_input_type_asymmetry=true` 验证。`idna` 的 `IncrementalDecoder` 同样继承 `BufferedIncrementalDecoder` 按句点切分缓冲：第一次喂 `b'xn--bcher-'` 因为没有句点所以返回空串 `''`（字节暂存在内部缓冲），第二次续上 `b'kva.de'` 吐出 `'bücher.'`，最后一次 `decode(b'', final=True)` 把末尾不足一个句点的 `de` 标签以 `'de'` 交出，拼起来正好是 `'bücher.de'` 且等于整体 `decode('idna')` 的结果。这里有两个容易忽视的边界：一是 `_buffer_decode` 里虽然写了处理 `str` 输入的分支，但基类 `BufferedIncrementalDecoder.decode` 会先把 `self.buffer`（初始为 `b''`）与新输入做字节拼接，所以直接给 `decode()` 传 `str` 字符串（哪怕 `final = True`）会在基类里抛 `TypeError: can't concat str to bytes`，增量解码器这里只收 `bytes`；二是含非 ASCII 字节的输入如 `b'\xff'` 即使没带句点也不会被缓冲蒙混过关，因为 `_buffer_decode` 一上来就执行 `str(input, 'ascii')` 转码并立即抛 `UnicodeDecodeError`，而合法的 ASCII 半成品标签 `b'xn--bcher-'` 能顺利通过 ASCII 转码再因无句点而延迟输出。`codecs` 模块级函数的非对称也很坑：编码方向 `codecs.encode('bücher', 'idna')` 传 `str` 正常得到 `b'xn--bcher-kva'`，但把 `'bücher'` 先转成 UTF-8 字节再传 `codecs.encode(..., 'idna')` 会抛 `AttributeError: 'bytes' object has no attribute 'encode'`（因为 `Codec.encode` 内部直接调 `input.encode('ascii')`）；解码方向刚好反过来，`codecs.decode('bcher-kva', 'punycode')` 接受 `str` 正常解出 `'bücher'`（底层 `punycode_decode` 对 `str` 会先 `.encode('ascii')`），而 `codecs.decode('xn--bcher-kva', 'idna')` 传 `str` 会抛 `TypeError: string argument without an encoding`，源于 `Codec.decode` 里的历史遗留写法 `input = bytes(input)`——旁边源码甚至留着 `# XXX obviously wrong, see #3232` 注释。绕开这类分支差异最稳妥的办法就是编码用 `str.encode`、解码用 `bytes.decode`，永远明确交给它们各自匹配的输入类型。

流接口（StreamReader / StreamWriter）是最后一块也是最容易踩出线上事故的地方，`stream_writer_split_writes_corrupts_labels=true` 和 `stream_reader_sized_reads_and_puny_base_errors=true` 两项实测直接推翻了「标准 codec 流接口天然支持任意分块」的假设。看类定义 `class StreamWriter(Codec, codecs.StreamWriter): pass` 与 `class StreamReader(Codec, codecs.StreamReader): pass`：方法解析顺序（MRO）决定了实例的 `.encode` 绑定的是 `idna.Codec.encode`、`.decode` 绑定的是 `Codec.decode`（我们的脚本用 `type(w).encode is idna.Codec.encode` 做了精确断言），它们绕过了增量编码器！于是 `StreamWriter` 每次调用 `w.write(...)` 都把这一小段字符串当成一个独立完整输入做一次 `Codec.encode` 并返回，写出的字节直接顺序追加到流里。实测先 `w.write('bü')` 再 `w.write('cher.de')` 写进 `BytesIO` 的最终字节是 `b'xn--b-ehacher.de'`——前半段独立编码成 `xn--b-eha`，后半段被当成完整域名编码成 `cher.de`，中间没有任何分隔符就粘在了一起，比正确值 `b'xn--bcher-kva.de'` 完全损坏，而仅当单次 `ws.write('bücher.de')` 一次性写完整域名时才得到正确字节。`StreamReader` 的坑出在 `read(size)` 的语义：`codecs.StreamReader.read(n)` 按字节数从底层二进制流切出 `n` 字节再交给 `Codec.decode` 独立解码，完全不知道标签边界在哪。对 `b'xn--bcher-kva.de'` 每次 `sr.read(3)` 得到的是 `['xn-', '-bc', 'her', '-kv', 'a.d', 'e']` 六个字符串——`xn--` 被切散后每一片都不含完整 ACE 前缀，于是各片走 ASCII 快速路径原样返回，拼回去还是原文 `'xn--bcher-kva.de'` 而不是解码后的 `'bücher.de'`！对 `b'bcher-kva'` 的 punycode 流调 `sr_p.read(2)` 更直接：第一片 `b'bc'` 没有分隔符就被当成扩展数字流解码，立刻抛含 `'incomplete punycode string'` 的 `UnicodeDecodeError`。只有不带 size 参数的 `read()` 一次性读完整个流时（如 `sr.read()` 得到 `'bücher.de'`、`sr_p.read()` 得到 `'bücher'`）才安全。结论很清晰：域名不是适合用字节块流式截断处理的载体，需要跨块缓冲时只在 `idna` 增量编码器/解码器层面按标签边界缓冲并拼接返回值；同时别忘了裸 punycode 的 `errors` 细节——`b'b\xffcher-kva'.decode('punycode', errors='ignore')` 会利用 `punycode_decode` 对基本段调用 `str(text[:pos], "ascii", errors)` 的特性把非法 `\xff` 丢掉后解出 `'bücher'`，而 `errors = 'strict'` 时抛出的 `UnicodeDecodeError` 的 `.encoding` 属性是 `'ascii'` 而不是 `'punycode'`，`errors = 'replace'` 遇到 `b'a-b'` 返回 `'a'`、遇到 `b'###'` 返回 `''`（对扩展段格式错误并未插入替换符），传 `'backslashreplace'` 则会被 `Codec.decode` 直接以 `'Unsupported error handling: backslashreplace'` 拒绝。

## 注意事项与适用边界

- Python 标准库 'idna' codec 实现的是 IDNA 2003 Nameprep 规则，`ß` 映射为 `ss`；与现代浏览器 UTS #46 非过渡规则对 `ß` 的处理不同，跨端比对前先确认映射标准。
- `ToASCII` 喂带点域名会静默编错，`ToUnicode` 喂带点输入抛 `UnicodeDecodeError`；完整域名统一用 `.encode("idna")` 与 `.decode("idna")` 处理。
- 标准 'idna' codec 不启用 STD3 ASCII 规则且只校验单标签编码后不超过 63 字节：含空格标签与总长超 253 字节的域名都可能编码通过，业务侧必须自行复核。
- 排障优先读 `type(e).__name__` 与 `str(e)`；不支持的 `errors` 策略抛基类 `UnicodeError`，它没有 `.reason` 属性，直接访问会再抛 `AttributeError`。

