---
title: 邮件头编码字处理：decode_header 与 Header
slug: python-email-header-decode-make-rfc2047
summary: 吃透 decode_header 分段类型、make_header 空格规则与 Header 编码细节。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-11'
publishedAt: '2026-08-11'
tags:
- python
- email
- rfc2047
- encoding
- stdlib
---

围绕 Python 标准库 email.header 模块的 decode_header、make_header 与 Header 三个接口，把邮件主题里的 RFC 2047 编码字从解析、拼接到再编码的每一步规则与异常分层讲透。

很多开发者第一次接触 decode_header 都会愣住：明明输入的是一个包含中文编码字的字符串，函数却返回一个由元组组成的列表，而且有的元组首元素是 str、有的却是 bytes，第二个元素一会儿是 None 一会儿是 utf-8。直接拿字符串拼接函数把这些元组拼起来，马上就会在 bytes 与 str 混合处抛出 TypeError。原因并不复杂：decode_header 只负责剥掉 RFC 2047 的传输编码外壳（Base64 或 Q 编码），把载荷还原成原始字节；而把字节按各自 charset 解码成 Unicode 并拼接成完整可读文本，是 make_header 的职责。

除了两类返回值类型差异，实测还有几处极易踩坑的行为。相邻编码字之间的空白分隔在解码拼接时会被合并忽略，这正是长中文主题拆成多个编码字再折行后还能无损还原的基础；但如果普通 ASCII 文本段和编码字段落之间原文没留空格紧贴在一起，make_header 反而会在交界处补出空格。畸形输入的结局也分四层：缺结尾问号的残缺结构被静默当作普通文本返回、结构完整但 Base64 载荷非法在 decode_header 阶段抛 HeaderParseError、未知 charset 名字要到 make_header 阶段才抛 LookupError、字节序列本身不合法则在 make_header 阶段抛 UnicodeDecodeError。

编码方向的反差点同样明显：Header 类并不是 str 的子类，它的 encode 方法返回的是 str 类型的 RFC 2047 传输字符串，和普通 str.encode 返回 bytes 正好相反；编码标记输出小写的 b 或 q，而且 latin-1 重音字符与中文会分别被启发式选成 Q 编码和 Base64 编码。本篇所有结论均在 Windows 的 Python 3.13.10 下实跑验证，含中文的比对都在内存里做相等断言，只输出纯 ASCII 布尔标记。MIME 正文与附件解析属于 email.message 领域，这里不展开，专注把头部编码字这一层吃透。

## 操作与核心参数

下面这段演示代码把四个核心接口放进同一条验证链：先用 base64 模块现场生成编码字避免手抄错串，再分别观察 decode_header 对 ASCII 段与 B/Q 编码段返回的元素类型，并用 unicode_escape 把含中文的拼接结果转成纯 ASCII 可读形式打印出来。

后半段对照演示缺闭合符静默透传、坏 Base64 与未知 charset 的异常类型分层、Header 对小写 b 与 q 编码标记的选择，以及设置 maxlinelen 与 header_name 后长中文主题折行并再次 decode_header 加 make_header 还原的闭环结果。代码自包含且在临时目录写读折行样本，运行后目录自动清理。

```python
import base64, email.header, sys, tempfile
from pathlib import Path
sys.stdout.reconfigure(newline=chr(10))

def b64w(text, charset='utf-8'):
    payload = base64.b64encode(text.encode(charset)).decode('ascii')
    return f'=?{charset}?B?{payload}?='

def ascii_view(s):
    return s.encode('unicode_escape').decode('ascii')

with tempfile.TemporaryDirectory() as td:
    dh_ascii = email.header.decode_header('plain subject')
    dh_b = email.header.decode_header(b64w('你好'))
    dh_q = email.header.decode_header('=?iso-8859-1?Q?caf=E9_au_lait?=')
    assert dh_ascii == [('plain subject', None)] and type(dh_b[0][0]) is bytes
    assert dh_q[0][0] == 'café au lait'.encode('iso-8859-1')
    adj = email.header.make_header(email.header.decode_header(b64w('你') + ' ' + b64w('好')))
    nospace = email.header.make_header(email.header.decode_header('pre:' + b64w('你好') + ':end'))
    assert str(adj) == '你好' and str(nospace) == 'pre: 你好 :end'
    passthrough = email.header.decode_header('=?utf-8?B?5L2g')
    assert passthrough == [('=?utf-8?B?5L2g', None)]
    err_names = []
    try:
        email.header.decode_header('=?utf-8?B?not_base64!!!?=')
    except Exception as e:
        err_names.append(type(e).__name__)
    try:
        email.header.make_header(email.header.decode_header('=?no_such_charset_zz9?B?YWJj?='))
    except Exception as e:
        err_names.append(type(e).__name__)
    assert err_names == ['HeaderParseError', 'LookupError']
    hb = email.header.Header('你好世界', charset='utf-8').encode()
    hq = email.header.Header('café', charset='iso-8859-1').encode()
    assert hb == '=?utf-8?b?5L2g5aW95LiW55WM?=' and hq == '=?iso-8859-1?q?caf=E9?='
    h_long = email.header.Header('这是一个很长的中文主题用来验证折行之后还能完整还原原文内容', charset='utf-8', maxlinelen=36, header_name='Subject: ')
    folded = h_long.encode()
    back = str(email.header.make_header(email.header.decode_header(folded)))
    assert back == str(h_long) and all(len(x) <= 36 for x in folded.split('\n'))
    report = Path(td) / 'folded.txt'
    report.write_text(folded, encoding='ascii')
    assert report.read_text(encoding='ascii') == folded
    print(f'encoded_types={type(dh_ascii[0][0]).__name__},{type(dh_b[0][0]).__name__}')
    print(f'adjacent={ascii_view(str(adj))} nospace={ascii_view(str(nospace))}')
    print(f'errors={",".join(err_names)} malformed_passthrough={len(passthrough)}')
    print(f'hb={hb} hq={hq}')
    print(f'fold_lines={len(folded.splitlines())} roundtrip_ok={back == str(h_long)}')
```

| 本机实测行为与边界 | 作用与默认配置 | 本机实测行为与边界 |
|---|---|---|
| `decode_header(header)` | 按 RFC 2047 规则识别 `=?charset?enc?payload?=` 编码字并剥掉传输编码载荷。 | 返回 list，元素为 `(内容, charset)`：编码段是 bytes 加 charset 字符串，ASCII 段是 str 加 `None`。 |
| `make_header` 参数签名 | 参数依次为 `decoded_seq`、`maxlinelen`、`header_name`、`continuation_ws`。 | 把各段按 charset 解码拼成可读 Unicode；没有 `errors` 关键字参数，该参数在 Header 构造器上。 |
| `make_header` 空白规则 | 拼接解码段时区分相邻编码字之间的分隔空白与普通未编码文本段内部的空格。 | 相邻编码字间空白被忽略；普通 ASCII 段紧贴编码字段落且原文无空格时，交界处自动补空格。 |
| `Header` 的 `charset` | 构造参数 `charset` 默认 `None`，指定非 ASCII 文本编码时使用的字符集。 | 设为 `utf-8` 时非 ASCII 块走小写 `b` Base64；设为 `iso-8859-1` 的短重音文本实测走小写 `q`。 |
| `Header` 的 `errors` | 构造签名最后一项 `errors` 默认值为 `strict`，传给底层字符集解码流程。 | 字节不符合声明的 charset 时默认抛 `UnicodeDecodeError`，属于 ValueError 家族而非 LookupError。 |
| `maxlinelen` 与续行 | `maxlinelen` 控制折行行宽预算，`header_name` 传字段名前缀，`continuation_ws` 默认单空格。 | 长 Base64 不硬砍半截编码字，而是拆成多个相邻编码字；`header_name` 长度会扣减首行可用预算。 |
| `Header.append` 追加 | 向已有 Header 追加一个 `(片段, charset)` 块，内部维护多块列表可混用不同字符集。 | `str()` 原样拼接各片段文本，`encode()` 让 ASCII 片段保持明文、非 ASCII 片段单独形成编码字。 |
| `Header.encode` 输出 | 把内部保存的多个文本与字符集块序列化为符合 RFC 2047 的传输头字符串。 | 返回类型是 `str` 而非 bytes，纯 ASCII 短内容原样输出；普通字符串的 `encode` 返回的是 bytes。 |

## 邮件归档网关的主题解码与回写规范化

设想你在维护一个企业邮件归档网关，每天要从不同来源接收大量邮件主题：有的发件客户端严格输出标准 Base64 编码字，有的老系统用 ISO-8859-1 的 Q 编码，还有外部表单直接拼出没有闭合问号的半截编码字或把编码字和英文前缀紧贴在一起。网关入库时要展示干净的 Unicode 主题供全文检索，转发给内部工单系统时又要重新生成合法的 ASCII 传输头。

解码入库这一步，最稳妥的基线流程是把原始头部字符串交给 decode_header，再立刻交给 make_header，最后用内置 str() 取出可读文本，而不是自己手写循环拼元组。但在严格合规模式下不能只因为 decode_header 没抛异常就认定头部合法：像缺闭合问号的残缺编码字会被它原样塞进普通文本段，检索端会看到一串以 `=?` 开头的乱码。因此归档侧建议加一条业务校验规则——若原始文本含明显的编码字起始标记却没有被识别成编码字段落（对应元组 charset 为 `None` 且文本含起始标记片段），将其标记为「畸形透传」并在审计日志里记录原文哈希，而不是抛错中断整批归档。

回写工单系统时则统一用 Header 或 make_header 生成结果再调它的 encode 方法，不要对返回的 Header 对象误用普通字符串的编码方法去得到 bytes。若工单接口限制单行长度，就设置合理的 `maxlinelen` 并显式传入带尾部空格的 `header_name`，让折行预算把字段名长度一并算进去。对于同一封邮件里相邻出现的不同字符集编码字，测试已经证明它们不会被合并成同一段，回写前也不需要手工把它们预先拼接转码成单一字符集。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import email.header, base64, inspect

results = []

def run_check(key, fn):
    try:
        fn()
        results.append((key, True, ''))
    except Exception as e:
        results.append((key, False, type(e).__name__ + ': ' + str(e)))

def b64w(text, charset='utf-8', b_upper=True):
    b = base64.b64encode(text.encode(charset)).decode('ascii')
    label = 'B' if b_upper else 'b'
    return f'=?{charset}?{label}?{b}?='

def grab_err(fn, exc_type=Exception):
    try:
        fn()
    except exc_type as e:
        return e
    raise AssertionError('expected exception not raised')

def t_types_constants():
    H = email.header.Header
    assert issubclass(H, str) is False
    assert email.header.HeaderParseError.__mro__[1].__name__ == 'MessageParseError'
    assert email.header.HeaderParseError.__module__ == 'email.errors'
    assert email.header.MAXLINELEN == 78
    assert email.header.FWS == chr(32) + chr(9) and email.header.SPACE == ' '
    assert hasattr(email.header, 'CRLF') is False
    mk_params = list(inspect.signature(email.header.make_header).parameters.keys())
    assert mk_params == ['decoded_seq', 'maxlinelen', 'header_name', 'continuation_ws']
    h_params = inspect.signature(H).parameters
    assert 'errors' in h_params and h_params['errors'].default == 'strict'

def t_ascii_vs_b64():
    dh0 = email.header.decode_header('hello world')
    assert type(dh0) is list and dh0 == [('hello world', None)]
    assert type(dh0[0][0]) is str and type(dh0[0][1]) is type(None)
    dh1 = email.header.decode_header(b64w('你好'))
    assert len(dh1) == 1 and type(dh1[0][0]) is bytes and dh1[0][1] == 'utf-8'
    assert type(dh1[0][1]) is str and dh1[0][0] == b'\xe4\xbd\xa0\xe5\xa5\xbd'
    assert dh1[0][0].decode('utf-8') == '你好'

def t_charset_normalized():
    w = b64w('Hello世界', 'UTF-8', b_upper=False)
    dh = email.header.decode_header(w)
    assert len(dh) == 1 and dh[0][1] == 'utf-8'
    assert dh[0][0].decode('utf-8') == 'Hello世界'

def t_q_encoding():
    dh = email.header.decode_header('=?iso-8859-1?Q?caf=E9_au_lait?=')
    assert dh == [(b'caf\xe9 au lait', 'iso-8859-1')]
    assert dh[0][0].hex() == '636166e9206175206c616974'
    assert dh[0][0] == 'café au lait'.encode('iso-8859-1')

def t_adjacent_merge():
    w = b64w('你') + ' ' + b64w('好')
    dh = email.header.decode_header(w)
    assert len(dh) == 1 and type(dh[0][0]) is bytes and dh[0][1] == 'utf-8'
    mh = email.header.make_header(dh)
    assert str(mh) == '你好' and type(mh).__name__ == 'Header' and not isinstance(mh, str)

def t_ascii_between():
    s = b64w('你') + ' middle text ' + b64w('界')
    dh = email.header.decode_header(s)
    assert len(dh) == 3
    assert str(email.header.make_header(dh)) == '你 middle text 界'

def t_no_space_boundary():
    s = 'prefix:' + b64w('你好') + ':suffix'
    dh = email.header.decode_header(s)
    assert len(dh) == 3 and [b for _, b in dh] == [None, 'utf-8', None]
    assert str(email.header.make_header(dh)) == 'prefix: 你好 :suffix'

def t_malformed_vs_badb64():
    assert email.header.decode_header('=?utf-8?B?5L2g') == [('=?utf-8?B?5L2g', None)]
    e = grab_err(lambda: email.header.decode_header('=?utf-8?B?not_base64!!!?='))
    assert type(e).__name__ == 'HeaderParseError' and type(e).__module__ == 'email.errors'
    assert str(e) == 'Base64 decoding error'

def t_unknown_charset_stages():
    seq = email.header.decode_header('=?no_such_charset_zz9?B?YWJj?=')
    assert seq == [(b'abc', 'no_such_charset_zz9')]
    e1 = grab_err(lambda: email.header.make_header(seq), LookupError)
    assert type(e1).__name__ == 'LookupError' and str(e1) == 'unknown encoding: no_such_charset_zz9'
    e2 = grab_err(lambda: email.header.make_header([(b'\xff\xfe', 'ascii')]), UnicodeDecodeError)
    assert type(e2).__name__ == 'UnicodeDecodeError' and type(e2).__module__ == 'builtins'
    assert issubclass(UnicodeDecodeError, LookupError) is False
    assert issubclass(UnicodeDecodeError, ValueError) is True

def t_header_encode_bq():
    he = email.header.Header()
    assert str(he) == '' and he.encode() == ''
    ha = email.header.Header('plain subject', maxlinelen=30, header_name='Subject')
    assert str(ha) == 'plain subject' and ha.encode() == 'plain subject'
    hu = email.header.Header('你好世界', charset='utf-8')
    eu = hu.encode()
    assert str(hu) == '你好世界' and eu == '=?utf-8?b?5L2g5aW95LiW55WM?=' and type(eu) is str and eu.isascii()
    hl = email.header.Header('café', charset='iso-8859-1')
    assert str(hl) == 'café' and hl.encode() == '=?iso-8859-1?q?caf=E9?='
    assert not hasattr(hu, 'charset') and hasattr(hu, 'encode')
    assert type('你好'.encode('utf-8')) is bytes

for k, fn in [
    ('header_types_constants_sig_ok', t_types_constants),
    ('decode_ascii_vs_b64_types_ok', t_ascii_vs_b64),
    ('charset_label_lower_b_ok', t_charset_normalized),
    ('q_encoding_underscore_hex_ok', t_q_encoding),
    ('adjacent_words_merge_no_space_ok', t_adjacent_merge),
    ('ascii_between_words_spaces_ok', t_ascii_between),
    ('nospace_boundary_space_added_ok', t_no_space_boundary),
    ('malformed_vs_bad_base64_ok', t_malformed_vs_badb64),
    ('unknown_charset_two_stage_ok', t_unknown_charset_stages),
    ('header_encode_b_q_choice_ok', t_header_encode_bq),
]:
    run_check(k, fn)

bad = [(k, m) for k, ok, m in results if not ok]
if bad or len(results) != 10:
    import sys
    for k, m in bad:
        print(k + ' FAILED: ' + m, file=sys.stderr)
    raise SystemExit(1)
for k, _, _ in results:
    print(k + '=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
header_types_constants_sig_ok=true
decode_ascii_vs_b64_types_ok=true
charset_label_lower_b_ok=true
q_encoding_underscore_hex_ok=true
adjacent_words_merge_no_space_ok=true
ascii_between_words_spaces_ok=true
nospace_boundary_space_added_ok=true
malformed_vs_bad_base64_ok=true
unknown_charset_two_stage_ok=true
header_encode_b_q_choice_ok=true
```

![邮件头编码字处理：decode_header 与 Header 终端实测输出截图](/images/python-email-header-decode-make-rfc2047-output.png)

基础脚本十项断言覆盖了从类型系统到编码择优的完整主链路。`header_types_constants_sig_ok=true` 先把最容易混淆的三个基础事实固定下来：`email.header.Header` 不是内置 `str` 的子类（`issubclass` 结果为 False），所以不能对 `Header` 实例直接调用普通字符串的 `.split` 或 `.strip`；`HeaderParseError` 的直接基类名是 `MessageParseError`，定义在 `email.errors` 模块中，属于邮件消息解析异常族而不是裸的内置 ValueError 直接子类；模块常量 `MAXLINELEN` 为整数 78，`FWS` 是空格加制表符两个字符，`SPACE` 是单空格，模块上不存在名为 `CRLF` 的属性（换行折行实测由 `encode` 内部产生换行符加续行空白）。签名检查还证实 `make_header` 只接收四个参数、不含 `errors`，而 `Header` 构造器有默认值为 `strict` 的 `errors` 参数。

`decode_ascii_vs_b64_types_ok=true` 与 `charset_label_lower_b_ok=true` 一起说明了 decode_header 返回结构的两个核心维度。纯 ASCII 输入 `hello world` 返回单元素列表，元组首元素是 `str`、第二元素类型为 `NoneType`；而把中文「你好」用 UTF-8 编码再 Base64 包成大写 `B` 编码字后，返回的元组首元素变成 `bytes`，第二元素是 `str` 类型的 `utf-8` 标签，对这个 bytes 调 `.decode('utf-8')` 才得到原来的中文。第三项检查把输入 charset 标签写成大写 `UTF-8`、编码标记写成小写 `b` 组成混合大小写编码字，实测依然正常识别，且返回的 charset 标签被统一规范化成小写 `utf-8`，解码出的文本与预期逐字符相等。也就是说编码标记 `B`/`b` 与 charset 名字大小写都不敏感，返回标签一律小写。

`q_encoding_underscore_hex_ok=true` 验证了 Q 编码的两条基本规则。测试输入是 ISO-8859-1 字符集下的 Q 编码字（载荷片段为 caf=E9_au_lait 文本），解码后元组首元素是 bytes，十六进制摘要精确为 `636166e9206175206c616974`，与拉丁字符串 `café au lait` 按 `iso-8859-1` 编码得到的字节完全一致。可以清楚看到 `=E9` 转成了单字节 `0xe9`，而下划线 `_` 被解码为 `0x20` 空格字节，`caf` 与 `au` 等普通安全 ASCII 字母原样保留。这一点与 URL 百分号编码里下划线按字面保留的习惯不同，写自定义编码字清洗规则时千万不要直接拿 URL 解码器替代 Q 解码。

紧接着三项把拼接时的空格规则拆成三种场景对照，结果差异极具代表性。`adjacent_words_merge_no_space_ok=true` 中，分别编码「你」和「好」的两个编码字中间只隔一个空格，`decode_header` 直接把它们合并成**长度为 1** 的列表（单个 bytes 元素加 `utf-8`），经 `make_header` 后 `str()` 得到没有空格的完整双字中文词，返回对象类型名是 `Header` 且不是 `str` 实例。`ascii_between_words_spaces_ok=true` 则在两个编码字之间放入普通英文段（两侧各带空格），这次列表长度变成 3，`make_header` 的结果完整保留了英文段两侧空格，得到「你 middle text 界」。而到了 `nospace_boundary_space_added_ok=true`，输入是英文前缀紧贴编码字再紧贴英文后缀、原文完全没有空格，虽然 `decode_header` 也返回 3 段（charset 依次为 `None`、`utf-8`、`None`），但 `make_header` 拼接结果却是前后各多出一个空格的「prefix: 你好 :suffix」。这是 `make_header` 在普通未编码文本段与编码字解码段交界处的自动分隔行为，手工拼接不规范头部时务必留意。

异常分层两项 `malformed_vs_bad_base64_ok=true` 与 `unknown_charset_two_stage_ok=true` 值得背下来当作排错框架。第一项显示：缺少结尾闭合问号的残缺前缀串不匹配完整编码字正则，decode_header 不抛任何异常，直接返回包含原字符串和 `None` 的单元素列表；但结构完整（起始标记与闭合标记俱全、编码字母是 `B`）而载荷为非法 Base64 字符时，decode_header 立刻抛 `HeaderParseError`（模块 `email.errors`），异常消息文本精确为 Base64 decoding error 这句固定英文。第二项显示未知字符集的两阶段分离：载荷对应的 Base64 文本 `YWJj` 本身是合法的 Base64，所以输入未知 charset 名的编码字时，decode_header 顺利返回首元素为字节 `abc`、第二元素为 `no_such_charset_zz9` 的单元素列表而不检查 codecs 注册表；直到把这个列表传给 `make_header` 去按字符集解码 Unicode 时，才抛出内置 `LookupError`，消息文本为 unknown encoding 加冒号和该字符集名。把字节内容故意写成非法 ASCII 字节序列配 `ascii` 传给 make_header，则抛出内置 `UnicodeDecodeError`（模块 `builtins`），它与 `LookupError` 没有子类继承关系（`issubclass(UnicodeDecodeError, LookupError)` 为 False，`ValueError` 子类为 True），因此做容错捕获时要写成同时罩住 `LookupError` 与 `UnicodeError` 的多异常元组。

收尾的 `header_encode_b_q_choice_ok=true` 把编码方向规则一次说清。空默认 `Header()` 的 `str()` 与 `.encode()` 都返回空字符串；纯 ASCII 短主题即便设置了 `maxlinelen` 和 `header_name`，`str()` 与 `.encode()` 也原样输出 `plain subject` 不加编码字包装。中文四字词配 `utf-8` 时 `str(h)` 还原原文，而 `.encode()` 精确返回 `=?utf-8?b?5L2g5aW95LiW55WM?=`（注意是小写字母 `b` 和全小写 charset 标签）且字符串 `isascii()` 为 True；拉丁字符串 `café` 配 `iso-8859-1` 时 `.encode()` 输出 `=?iso-8859-1?q?caf=E9?=`（小写 `q`，`é` 编成 `=E9`）。这组对照说明 `Header.encode` 会按编码效率在 B 和 Q 之间启发式选择：多字节 UTF-8 用 Base64 更紧凑，单字节拉丁重音用 Q 更省，业务代码绝不要硬编码断言输出一定是 Base64 或大写标记。脚本最后还确认实例上没有公开的 `.charset` 属性（`hasattr` 为 False），而普通 str 的编码方法返回的是 bytes，两者不能混为一谈。

## 常见报错与排查对照

邮件头编码字的报错横跨结构正则、Base64 传输层、字符集注册表与字节解码四个层次。下表把实战中最高频的八类异常现象按抛出阶段和触发原因拆开，并给出对应的稳妥处理代码思路。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `TypeError` 拼接类型混用 | 直接对 `decode_header` 返回的元组首元素做字符串拼接，混有 str 与 bytes。 | 改用 `make_header` 拼接后取 `str()`，或自行按 charset 把 bytes 段 decode 成文本。 |
| `Header` 无字符串方法 | 把 `make_header` 返回值当普通 `str` 调用 `.split()` 等字符串方法。 | 先用内置 `str()` 转成 Unicode 字符串，或调它的 `.encode()` 得到传输头字符串。 |
| 残缺畸形编码字被当作普通文本原样保留 | 输入缺闭合问号或问号位置不对，不匹配编码字正则而落入普通文本段。 | 严格场景额外检查 `charset` 为 `None` 但含起始标记片段的段，标记为畸形透传。 |
| `HeaderParseError` 载荷坏 | 编码字结构闭合完整，但 `B` 编码载荷含非法 Base64 字符，消息为 Base64 decoding error。 | 捕获 `HeaderParseError`（属 `email.errors`），按业务选择降级为纯文本或拒收。 |
| `LookupError` 字符集未知 | 编码字 charset 标签在 codecs 注册表中不存在；decode_header 阶段不会报错。 | 在 `make_header` 外层捕获 `LookupError` 与 `UnicodeError` 两类异常做兜底。 |
| `UnicodeDecodeError` | 编码字字节内容与声明的 charset 不符，例如 ascii 字符集混入超出 127 的字节。 | 捕获 `UnicodeError`（它是 ValueError 子类而非 LookupError 子类），不要只捕 LookupError。 |
| 误断言大写 `B`/`Q` 标记 | 自己构造输入用大写 `B` 解码正常，就以为 `Header.encode` 也输出大写 B 或 Q。 | 断言输出时用实测的小写 `b`/`q` 标签，且记住 `Header.encode` 返回 `str` 类型。 |
| `.charset` 属性不存在 | `Header` 实例没有公开的 `charset` 属性，字符集对象存在私有字段 `_charset` 里。 | 业务代码不要依赖私有下划线字段；记录构造时传入的 charset 或检查传输字符串。 |

## 进阶往返验证：多片段追加、混合字符集与折行

进阶脚本聚焦编码与解码组合起来之后的深层行为：把 `make_header` 返回的 Header 实例再 encode 回传输字符串、验证 `Header.append` 混排不同字符集时的双空格与分段编码、检查长主题折行的精确行数与往返无损性，以及不同 charset 相邻编码字不被合并的现象。

同时用私有字段只读内省核对内部数据结构，并验证 Q 编码下空格变下划线、字面下划线变 `=5F` 的对称规则。所有中文字符串比较均在内存完成，脚本 stdout 仅保留十行 ASCII 通过标记。

```python
import email.header, base64

results = []

def run_check(key, fn):
    try:
        fn()
        results.append((key, True, ''))
    except Exception as e:
        results.append((key, False, type(e).__name__ + ': ' + str(e)))

def b64w(text, charset='utf-8'):
    return f"=?{charset}?B?{base64.b64encode(text.encode(charset)).decode('ascii')}?="

def long_text():
    return '这是一个非常长的中文邮件主题用于测试编码字折行行为是否按最大行宽正确拆分'

def t_raw_nonascii_passthrough():
    s = '主题直接写'
    dh = email.header.decode_header(s)
    assert len(dh) == 1 and type(dh[0][0]) is str and dh[0][1] is None and dh[0][0] == s
    assert str(email.header.make_header(dh)) == s

def t_multicharset_concat():
    seq = [
        ('caf'.encode('latin-1'), 'latin-1'),
        ('é '.encode('iso-8859-1'), 'iso-8859-1'),
        ('你'.encode('utf-8'), 'utf-8'),
    ]
    mh = email.header.make_header(seq)
    assert str(mh) == 'caf é 你' and type(mh).__name__ == 'Header'

def t_mh_result_encode():
    rt = email.header.make_header(email.header.decode_header(b64w('你好')))
    assert type(rt).__name__ == 'Header' and not isinstance(rt, str)
    enc = rt.encode()
    assert type(enc) is str and enc == '=?utf-8?b?5L2g5aW9?='

def t_header_append():
    h = email.header.Header('Hello', charset='us-ascii')
    h.append(' 世界', charset='utf-8')
    assert str(h) == 'Hello  世界'
    assert h.encode() == 'Hello =?utf-8?b?IOS4lueVjA==?='

def t_long_fold_structure():
    h = email.header.Header(long_text(), charset='utf-8', maxlinelen=40, header_name='Subject: ')
    enc = h.encode()
    lines = enc.split('\n')
    assert len(lines) == 7 and max(len(x) for x in lines) <= 40 and enc.startswith('=?utf-8?')
    assert lines[0] == '=?utf-8?b?6L+Z5piv5LiA5Liq?='
    assert lines[6] == ' =?utf-8?b?5ouG5YiG?='
    assert all(x.startswith(' =?utf-8?b?') and x.endswith('?=') for x in lines[1:])

def t_long_fold_roundtrip():
    h = email.header.Header(long_text(), charset='utf-8', maxlinelen=40, header_name='Subject: ')
    enc = h.encode()
    dh = email.header.decode_header(enc)
    assert all(isinstance(a, bytes) and b == 'utf-8' for a, b in dh)
    assert str(email.header.make_header(dh)) == str(h) == long_text()

def t_header_name_and_cont_ws():
    base = long_text()
    with_name = email.header.Header(base, charset='utf-8', maxlinelen=40, header_name='Subject: ').encode()
    no_name = email.header.Header(base, charset='utf-8', maxlinelen=40).encode()
    assert len(with_name.split('\n')) == 7 and len(no_name.split('\n')) == 6
    ws2 = email.header.Header(base, charset='utf-8', maxlinelen=40, continuation_ws='  ').encode()
    l2 = ws2.split('\n')
    assert len(l2) == 6 and all(x.startswith('  =?utf-8?') for x in l2[1:])
    assert max(len(x) for x in l2) <= 40

def t_private_vars_layout():
    h = email.header.Header('你好世界', charset='utf-8')
    assert sorted(vars(h).keys()) == ['_charset', '_chunks', '_continuation_ws', '_headerlen', '_maxlinelen']
    assert type(h._charset).__name__ == 'Charset'

def t_diff_charset_adjacent_words():
    s = b64w('café', 'iso-8859-1') + ' ' + b64w('世界', 'utf-8')
    dh = email.header.decode_header(s)
    assert len(dh) == 2 and [b for _, b in dh] == ['iso-8859-1', 'utf-8']
    assert str(email.header.make_header(dh)) == 'café世界'

def t_q_special_chars_roundtrip():
    h = email.header.Header('a b_café', charset='iso-8859-1')
    enc = h.encode()
    assert enc == '=?iso-8859-1?q?a_b=5Fcaf=E9?='
    assert str(email.header.make_header(email.header.decode_header(enc))) == 'a b_café'

for k, fn in [
    ('raw_nonascii_str_passthrough_ok', t_raw_nonascii_passthrough),
    ('multi_charset_concat_str_ok', t_multicharset_concat),
    ('mh_result_header_encode_str_ok', t_mh_result_encode),
    ('header_append_two_spaces_ok', t_header_append),
    ('long_fold_seven_lines_shape_ok', t_long_fold_structure),
    ('long_fold_roundtrip_lossless_ok', t_long_fold_roundtrip),
    ('header_name_budget_cws_ok', t_header_name_and_cont_ws),
    ('header_private_vars_shape_ok', t_private_vars_layout),
    ('diff_charset_words_two_seg_ok', t_diff_charset_adjacent_words),
    ('q_underscore_space_escape_rt_ok', t_q_special_chars_roundtrip),
]:
    run_check(k, fn)

bad = [(k, m) for k, ok, m in results if not ok]
if bad or len(results) != 10:
    import sys
    for k, m in bad:
        print(k + ' FAILED: ' + m, file=sys.stderr)
    raise SystemExit(1)
for k, _, _ in results:
    print(k + '=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
raw_nonascii_str_passthrough_ok=true
multi_charset_concat_str_ok=true
mh_result_header_encode_str_ok=true
header_append_two_spaces_ok=true
long_fold_seven_lines_shape_ok=true
long_fold_roundtrip_lossless_ok=true
header_name_budget_cws_ok=true
header_private_vars_shape_ok=true
diff_charset_words_two_seg_ok=true
q_underscore_space_escape_rt_ok=true
```

先看非编码原始输入与多 charset 直接拼接两组基础对照。`raw_nonascii_str_passthrough_ok=true` 验证把未经过任何 RFC 2047 编码的原始中文标题字符串交给 `decode_header`，返回长度为 1 的列表，元组首元素是 `str`、第二元素是 `None`，内容原封不动保留在 str 段里，经过 `make_header` 再取 `str()` 后与原文完全相等。也就是说遇到没有编码字的老旧内部系统直发中文头时，解码链路不会抛错也不会破坏原文。`multi_charset_concat_str_ok=true` 则手工构造三个不同 charset 标签的字节段（`latin-1`、`iso-8859-1`、`utf-8`）传给 `make_header`，前两个标签写法不同但指向同一拉丁编码族、第三个是中文 UTF-8 字节，拼接器按各段标签分别解码后得到精确文本「caf é 你」（`caf` 与 `é` 之间出现一个分隔空格，`é` 自带尾部空格紧接 `你`），返回类型依然是 `Header`。

`mh_result_header_encode_str_ok=true` 完成了一个重要的往返闭环。把中文「你好」的编码字先 `decode_header` 再 `make_header`，得到对象的类型名确认是 `Header` 而非 `str`；接着调用它上面的 `.encode()` 方法（不是字符串基类方法），返回值的类型精确为 `str`，内容精确为 `=?utf-8?b?5L2g5aW9?=`（小写 `b` 标签）。这从实测上排除了「返回对象继承了 str 因而 encode 走 bytes 分支」的隐患，也提醒开发者区分两种同名方法：对普通 Python 字符串调 `.encode` 是把 Unicode 编成字节，对 `email.header.Header` 实例调 `.encode` 是生成 RFC 2047 传输头字符串。

`header_append_two_spaces_ok=true` 展示了 `Header` 多片段内部结构的直接后果。先用 `us-ascii` 构造英文片段，再 `append` 一个自带前导空格的 UTF-8 中文片段：因为原文两段各自带了一个相邻空格，拼接后的 `str(h)` 中 `Hello` 和中文之间是**两个连续空格**（断言时必须写双空格才不会误判），而 `h.encode()` 输出精确为 `Hello =?utf-8?b?IOS4lueVjA==?=`。可以看到 ASCII 片段连同片段间普通空格保持未编码明文，追加的 UTF-8 中文片段单独包成一个小写 `b` 编码字。这种「明文段与编码字段落混排」正是内部块列表逐个独立序列化的结果，在邮件头里完全合法。

长主题折行的两组检查把格式细节和语义可逆性都验证了。`long_fold_seven_lines_shape_ok=true` 使用 `maxlinelen` 设为 40、header_name 设为带尾随空格的 `Subject: ` 编码固定的长中文主题，得到的传输字符串按换行切开后精确是 **7 行**，每一行字符长度都不超过 40，整体以 `=?utf-8?` 开头；第 1 行精确是 `=?utf-8?b?6L+Z5piv5LiA5Liq?=`，最后一行（下标 6）精确是带前导空格续行形式的 ` =?utf-8?b?5ouG5YiG?=`，且从第 2 行开始的每一个续行都以「空格加编码字起始标签」开头、以闭合标记 `?=` 结尾。注意折行不是在 Base64 字符串中间硬砍，而是拆成 7 个完整独立的 RFC 2047 编码字，编码字之间用「换行符加一个空格」形式的折叠空白分隔。`long_fold_roundtrip_lossless_ok=true` 接着把这个 7 行字符串重新交给 `decode_header` 和 `make_header`，确认解析出的每一段都是 bytes 配 `utf-8`，且最终 `str()` 既等于原 Header 的 `str()`，也逐字符等于最初的中文长主题。相邻编码字之间的折叠空白在解析时被忽略，正是这条无损链路的理论依据。

`header_name_budget_cws_ok=true` 进一步量化行宽预算和续行参数的影响。同样内容、同样 `maxlinelen` 设为 40 的前提下，传了 `Subject: ` 字段名前缀的版本折成 **7 行**，不传 `header_name` 的版本只折成 **6 行**——说明 `header_name` 的长度确实被扣进了首行可用预算，字段名越长留给第一个编码字的宽度越少。而把构造参数 `continuation_ws` 从默认单空格改成两个空格后，总行数仍为 6 行，但除首行外每一行都以两个空格紧接编码字起始标签开头，且所有行长度最大值依然不超过 40（实测恰好为 40）。在对接严格限制头行宽的老旧邮件传输代理时，这两个参数应当一起计算，不能只看编码字本身宽度。

`header_private_vars_shape_ok=true` 用只读内省确认了 `Header` 实例内部结构：`vars(h)` 的键排序后精确对应 `_charset`、`_chunks`、`_continuation_ws`、`_headerlen`、`_maxlinelen` 五个私有字段，其中 `_charset` 的类型名是 `Charset`（即 `email.charset.Charset` 对象），这也解释了公开接口为何没有 `.charset` 属性。业务代码不应依赖私有下划线字段，但理解 `_headerlen` 记录当前行宽占用有助于排查折行预算问题。

最后两项揭示了两个极具代表性的对称细节。`diff_charset_words_two_seg_ok=true` 把 charset 不同的两个相邻编码字（iso-8859-1 的 `café` 与 utf-8 的「世界」）用一个空格隔开：这次 `decode_header` 返回的是 **2 段**（不像相同 charset 那样合并成 1 段），charset 列表精确为 `iso-8859-1` 和 `utf-8` 两项，而 `make_header` 拼接结果 `str()` 精确为「café世界」——两个编码字段落之间原文的分隔空格同样被忽略，没有因为 charset 不同而多出空格。`q_underscore_space_escape_rt_ok=true` 则验证包含空格、字面下划线与重音字符的拉丁字符串在 `iso-8859-1` 下的编码输出精确为 `=?iso-8859-1?q?a_b=5Fcaf=E9?=`：字符串里的普通空格被编码成下划线 `_`，而原本就存在的字面下划线被转义成 `=5F`（0x5F 即下划线字节），`é` 编成 `=E9`；把这个输出再解码拼接后精确还原为原始字符串。这条规则正好和前面 Q 解码把下划线读回空格形成严格互逆闭环。

## 注意事项与适用边界

- `decode_header` 不查 charset 是否存在，未知字符集名到 `make_header` 才抛 `LookupError`；建议同时捕获 `LookupError` 与 `UnicodeError` 两族。
- 普通未编码 ASCII 段与编码字段落之间若原文完全无空格，`make_header` 会在交界处补空格；而相邻编码字段落之间的空白（含折行续行空白）会被忽略。
- `Header` 不是 `str` 子类且没有公开 `.charset` 属性；它的 `.encode()` 返回 `str` 传输头并输出小写 `b`/`q` 标记，与普通字符串 `encode()` 返回 `bytes` 不同。
- 本文实测基于 `email.header` 手工处理编码字接口；若用 `email.message` 配合默认结构化策略读写头部，解码由头部注册表托管，不要重复手工编码。

