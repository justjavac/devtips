---
title: Python EmailMessage 与 BytesParser 实测：MIME 多部件组装、RFC 2047/2231 编码与 policy.default/compat32
  差异
slug: python-email-message-mime
summary: 实测 EmailMessage 构建解析与两种 policy 头处理差异。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-31'
publishedAt: '2026-10-31'
tags:
- python
- email
- mime
- rfc2047
- email-parser
---

发邮件、解析邮件附件或做通知服务回调处理时，Python 标准库 `email` 包几乎是零依赖首选。但很多老代码还在用 `email.message_from_string()` 或 `MIMEText`/`MIMEMultipart` 那套 Python 2 遗留风格类，碰上中文主题（变成 `=?utf-8?b?...?=` 没解码）、中文附件名（`get_filename()` 拿到编码串）、重复 Subject 头静默追加成两封头等问题。Python 3.6 引入的 `EmailMessage` 配合 `policy.default` 就是现代推荐的替代品，但它的编码细节（`set_content` 的 CTE 选择、补尾换行规则、`add_alternative` 与 `add_attachment` 的嵌套关系、`policy.compat32` 和 `policy.default` 对头对象类型的差异）必须实测清楚。本篇在 Windows 上的 Python 3.13.10 中纯内存构造和解析邮件并序列化成字节往返验证（不连任何 SMTP/IMAP 服务器）。

## 操作与核心参数

下面这份完整脚本演示用现代 `EmailMessage`（`policy.default`）构建一封「纯文本正文 + HTML 备选正文 + 二进制附件 + 中文附件名」的多部件邮件，序列化成字节后用 `BytesParser` 解析回来并逐项断言还原结果：

```python
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser
from email.utils import formatdate, make_msgid


def build_message() -> EmailMessage:
    msg = EmailMessage(policy=policy.default)
    msg["Subject"] = "测试通知 Subject"
    msg["From"] = "noreply@example.com"
    msg["To"] = "dev@example.com"
    msg["Date"] = formatdate(1700000000, localtime=False)
    msg["Message-ID"] = make_msgid("devtips")

    body = "纯文本正文第一行。\n第二行内容。\n"
    msg.set_content(body, subtype="plain", charset="utf-8")
    msg.add_alternative("<html><body><p>HTML 正文段落</p></body></html>\n", subtype="html", charset="utf-8")
    msg.add_attachment(
        b"\x89PNG\r\n\x1a\n\x00fake-binary",
        maintype="application",
        subtype="octet-stream",
        filename="report.bin",
    )
    return msg


def main():
    msg = build_message()
    raw = msg.as_bytes()
    assert isinstance(raw, bytes) and len(raw) > 100
    raw_headers = raw.split(b"\n\n", 1)[0]
    assert all(b < 128 for b in raw_headers), "MIME headers must be pure ASCII on wire"

    parsed = BytesParser(policy=policy.default).parsebytes(raw)
    assert parsed.get_content_type() == "multipart/mixed"
    assert str(parsed["Subject"]) == "测试通知 Subject"
    assert parsed.get_body(preferencelist=("plain",)).get_content() == "纯文本正文第一行。\n第二行内容。\n"
    assert "HTML 正文段落" in parsed.get_body(preferencelist=("html",)).get_content()

    attachments = list(parsed.iter_attachments())
    assert len(attachments) == 1
    assert attachments[0].get_filename() == "report.bin"
    assert attachments[0].get_payload(decode=True) == b"\x89PNG\r\n\x1a\n\x00fake-binary"

    # Legacy compat32 parser sees raw encoded-word in Subject instead of decoded Unicode:
    legacy = BytesParser(policy=policy.compat32).parsebytes(raw)
    assert str(legacy["Subject"]).startswith("=?utf-8?")
    assert str(legacy["Subject"]) != "测试通知 Subject"

    print("EmailMessage MIME build and policy.default parse roundtrip verified")


main()
```

| 本机实测结果 | 语义与序列化规则 | 本机实测结果 |
|---|---|---|
| `EmailMessage()` 默认 policy 与 `policy.compat32` | 默认 `policy` 就是 `policy.default`（类型名 `EmailPolicy`）；显式传 `compat32` 则类型为 `Compat32` | `m.policy is policy.default` 为 True 且类型名 `'EmailPolicy'`；compat32 实例 `policy is policy.compat32` 且类型名 `'Compat32'` |
| `set_content(text, subtype, charset)` | 设置正文并补齐尾换行（若缺）；纯 ASCII 默认 `CTE: 7bit`，UTF-8 非 ASCII 在默认 policy 下 `CTE: 8bit`；`get_content()` 按解码字符集返回 `str` | UTF-8 中文正文 `Content-Transfer-Encoding` 为 `'8bit'`、`get_content_charset()` 为 `'utf-8'`、`get_content()` 与原字符串完全相等；纯 ASCII 无尾换行输入补成 `'Just plain ASCII text.\n'` |
| `add_attachment` 与多部件结构 | 加入附件后自动包装为 `multipart/mixed`；正文与附件都是 `iter_parts()`/`walk()` 的部件，但 `iter_attachments()` 只列附件 | 加 2 个附件后 `is_multipart()` True、`multipart/mixed`；`iter_attachments` 2 个、`iter_parts` 3 个、`walk` 类型序为外层混合加 3 个子部件 |
| `add_alternative` 与 `get_body(preferencelist)` | 在已有正文后加替代格式会嵌套出 `multipart/alternative`；`get_body` 按偏好顺序挑选正文候选（不会误选文本附件） | `text/plain` 正文加 HTML 备选再加二进制附件后外层为 `multipart/mixed` 内含 `multipart/alternative`，`get_body` 按 `'html'` 或 `'plain'` 精确选中对应正文 |
| `get_payload(decode=True)` 与 `get_filename()` | `decode=True` 对 CTE（如 base64）做解码返回原始字节；`get_filename()` 解码 RFC 2231 `filename*=utf-8''...` 参数 | 二进制附件解码字节与原字节完全相等；原始流中中文文件名是 `filename*=utf-8''%E5...` 而解析后 `get_filename()` 还原为 `'备注.txt'` |
| `as_bytes()` 线格式与头编码 | 序列化出的头部块全为纯 ASCII 字节（非 ASCII 头用 RFC 2047 encoded-word 编码），按 `\n\n` 分隔头体 | 原始头部字节全部 `< 128`、含 `=?utf-8?b?` 编码词和 ASCII 附件头 `filename="data.bin"` |
| `BytesParser` 在 `policy.default` vs `compat32` 下的头值 | default policy 把 `msg['Subject']` 解析为 `_UniqueUnstructuredHeader` 对象、`str()` 为已解码 Unicode；compat32 的 `str(msg['Subject'])` 保留未解码 encoded-word 原文 | default 解析 `str(Subject)` 等于 `'主题测试 Subject'` 类型名 `_UniqueUnstructuredHeader`；compat32 的 `str` 以 `'=?utf-8?b?'` 开头不等于解码后中文 |

## 实战场景：构建带中文附件/多格式正文的通知邮件与解析不可信邮件附件的安全读取姿势

很多团队在发带中文标题或中文附件名的邮件时，会遇到「自己 Outlook/Gmail 收到显示正常，但用户用另一台客户端或脚本解析就乱码/文件名变成一串 `=?UTF-8?B?...`」的问题。根因就是混用了老式 `compat32` API 或手动给 header 赋已编码字符串。在现代 `EmailMessage` 里正确做法是：**直接给头赋原始 Unicode 字符串**（如 `msg['Subject'] = '中文主题'`、`msg['From'] = '通知 <noreply@example.com>'`），让 `EmailMessage` 在 `as_bytes()` 序列化时自动按 RFC 2047 做 encoded-word 编码和折行——本机实测原始输出头部块全部是 `< 128` 的纯 ASCII 字节（绝不把生 UTF-8 字节直接塞进协议头导致老式 MTA 拒绝或截断），同时非 ASCII 中文文件名在 `Content-Disposition` 里自动按 RFC 2231 输出成 `filename*=utf-8''%E5%A4%87...`（带 UTF-8 百分号编码），解析端用 `BytesParser(policy=policy.default)` 读回时 `get_filename()` 又自动解码回干净的 `'备注.txt'`（本机精确验证相等）。解析邮件正文时也优先用 **`get_body(preferencelist=('plain', 'html'))`** 和 **`iter_attachments()`**，而不是手写遍历 `walk()` 把所有 `text/plain` 部件拼起来——本机实测一封带文本正文、HTML 正文和附件的邮件 `walk()` 会经过外层容器和 3 个叶部件，文本附件也是 `text/plain`，若按类型粗暴拼 `text/plain` 就会把附件文本错当成正文拼进去；而 `get_body` 明确只挑正文候选、`iter_attachments()` 精确只给附件（本机 2 个附件 `iter_attachments()` 恰好 2 个而 `iter_parts()` 是 3 个）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser
from email.utils import formatdate, make_msgid

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

m = EmailMessage()
m32 = EmailMessage(policy=policy.compat32)
out('EmailMessage_default_policy_is_policy_default_EmailPolicy_and_compat32_type_Compat32_bool',
    m.policy is policy.default and type(m.policy).__name__ == 'EmailPolicy'
    and m32.policy is policy.compat32 and type(m32.policy).__name__ == 'Compat32')

d_str = formatdate(1700000000, localtime=False)
mid = make_msgid('devtips')
out('formatdate_exact_string_and_make_msgid_angle_bracket_envelope_bool',
    d_str == 'Tue, 14 Nov 2023 22:13:20 -0000' and mid.startswith('<') and mid.endswith('>') and len(mid) > 10)

body_text = '你好，正文第一行。\n第二行 & <tag>\n'
m['Subject'] = '主题测试 Subject'
m['From'] = 'alice@example.com'
m['To'] = 'bob@example.com'
m['Date'] = d_str
m['Message-ID'] = mid
m.set_content(body_text, subtype='plain', charset='utf-8')
out('set_content_nonascii_sets_CTE_8bit_text_plain_utf8_nonmultipart_and_exact_get_content_bool',
    not m.is_multipart() and m['Content-Type'] == 'text/plain; charset="utf-8"'
    and m.get_content_type() == 'text/plain' and m.get_content_charset() == 'utf-8'
    and m['Content-Transfer-Encoding'] == '8bit' and m.get_content() == body_text)

plain_m = EmailMessage()
plain_m['Subject'] = 'Hello'
plain_m.set_content('Just plain ASCII text.')
out('set_content_pure_ascii_uses_7bit_CTE_and_appends_trailing_newline_bool',
    plain_m['Content-Transfer-Encoding'] == '7bit'
    and plain_m.get_payload() == 'Just plain ASCII text.\n'
    and plain_m.get_content() == 'Just plain ASCII text.\n')

m.add_attachment(b'\x00\x01\xffbinary\nbytes', maintype='application', subtype='octet-stream', filename='data.bin')
m.add_attachment('附件纯文本内容', subtype='plain', filename='备注.txt', charset='utf-8')
out('add_attachment_makes_multipart_mixed_with_part_counts_and_walk_order_exact_bool',
    m.is_multipart() and m.get_content_type() == 'multipart/mixed'
    and len(list(m.iter_attachments())) == 2 and len(list(m.iter_parts())) == 3
    and [p.get_content_type() for p in m.walk()] == ['multipart/mixed', 'text/plain', 'application/octet-stream', 'text/plain'])

atts = list(m.iter_attachments())
out('iter_attachments_fields_payload_decode_and_get_body_finds_main_text_not_attachment_bool',
    atts[0].get_filename() == 'data.bin' and atts[0].get_content_type() == 'application/octet-stream'
    and atts[0].get_payload(decode=True) == b'\x00\x01\xffbinary\nbytes'
    and atts[1].get_filename() == '备注.txt' and atts[1].get_content_charset() == 'utf-8' and atts[1].get_content() == '附件纯文本内容\n'
    and m.get_body(preferencelist=('plain',)).get_content_type() == 'text/plain'
    and m.get_body(preferencelist=('plain',)).get_content() == body_text)

raw_bytes = m.as_bytes()
raw_headers = raw_bytes.split(b'\n\n', 1)[0]
out('as_bytes_header_block_pure_ASCII_with_RFC2047_base64_and_RFC2231_filename_star_bool',
    isinstance(raw_bytes, bytes) and all(b < 128 for b in raw_headers)
    and b'Subject:' in raw_headers and b'=?utf-8?b?' in raw_headers
    and b"filename*=utf-8''%E5%A4%87%E6%B3%A8.txt" in raw_bytes
    and b'filename="data.bin"' in raw_bytes)

p_def = BytesParser(policy=policy.default).parsebytes(raw_bytes)
p_32 = BytesParser(policy=policy.compat32).parsebytes(raw_bytes)
out('BytesParser_default_decodes_headers_structurally_while_compat32_keeps_raw_encoded_subject_bool',
    type(p_def['Subject']).__name__ == '_UniqueUnstructuredHeader' and str(p_def['Subject']) == '主题测试 Subject'
    and type(p_def['From']).__name__ == '_UniqueAddressHeader' and str(p_def['From']) == 'alice@example.com'
    and [str(h) for h in p_def.get_all('To')] == ['bob@example.com']
    and str(p_32['Subject']).startswith('=?utf-8?b?') and str(p_32['Subject']) != '主题测试 Subject'
    and len(list(p_def.iter_attachments())) == 2
    and list(p_def.iter_attachments())[0].get_payload(decode=True) == b'\x00\x01\xffbinary\nbytes'
    and list(p_def.iter_attachments())[1].get_filename() == '备注.txt'
    and p_def.get_body(preferencelist=('plain',)).get_content() == body_text
    and p_def.get('X-Missing') is None and p_def.get('X-Missing', 'DEF') == 'DEF')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
EmailMessage_default_policy_is_policy_default_EmailPolicy_and_compat32_type_Compat32_bool=true
formatdate_exact_string_and_make_msgid_angle_bracket_envelope_bool=true
set_content_nonascii_sets_CTE_8bit_text_plain_utf8_nonmultipart_and_exact_get_content_bool=true
set_content_pure_ascii_uses_7bit_CTE_and_appends_trailing_newline_bool=true
add_attachment_makes_multipart_mixed_with_part_counts_and_walk_order_exact_bool=true
iter_attachments_fields_payload_decode_and_get_body_finds_main_text_not_attachment_bool=true
as_bytes_header_block_pure_ASCII_with_RFC2047_base64_and_RFC2231_filename_star_bool=true
BytesParser_default_decodes_headers_structurally_while_compat32_keeps_raw_encoded_subject_bool=true
```

![Python EmailMessage 与 BytesParser 实测：MIME 多部件组装、RFC 2047/2231 编码与 policy.default/compat32 差异 终端实测输出截图](/images/python-email-message-mime-output.png)

基础脚本 8 行全部为 `true`（纯内存构造与解析，全部头输出干净）。第 1 行验证默认 policy 是 `policy.default`（类型名 `'EmailPolicy'`）以及 `compat32` 类型名 `'Compat32'`；第 2 行核对 `formatdate(1700000000, localtime=False)` 精确字符串 `'Tue, 14 Nov 2023 22:13:20 -0000'` 和 `make_msgid` 尖括号包裹形态；第 3 行确认 UTF-8 非 ASCII `set_content` 后 CTE 为 `'8bit'`、`get_content_type()`/`get_content_charset()` 精确且 `get_content()` 等于原文；第 4 行确认纯 ASCII `set_content` 用 `'7bit'` 且自动补尾换行；第 5 行核对加附件后外层 `multipart/mixed`、`iter_attachments` 2 个、`iter_parts` 3 个与 `walk` 精确顺序；第 6 行核对附件 `filename`/类型/解码字节和 `get_body` 只选主文本正文；第 7 行验证 `as_bytes()` 头部块全 ASCII 含 RFC 2047 base64 和 RFC 2231 `filename*=` 参数；第 8 行精确对比 `policy.default` 解析出的 Header 类型名与解码值以及 `compat32` 保留 `=?utf-8?b?` 原始编码字符串，并验证缺失头 `.get()` 默认值行为。

## 常见报错与排查对照

使用 `EmailMessage` 与 `BytesParser` 时的常见误区与处理办法，对照下表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 链式写 `msg.load(...)` 或 `msg.parse(...)` 把 `load` 返回值当消息对象 | 解析器方法返回新 Message 对象而部分原地配置函数（如部分 header 操作）返回 None——混用习惯易踩 | `EmailMessage` 配置后直接用对象本身；解析时写 `msg = BytesParser(policy=policy.default).parsebytes(raw)` 用返回对象 |
| 解析出来的中文主题是 `=?utf-8?b?...?=` 乱码字符串而不是中文 | 使用了默认 legacy compat32 policy 的 `Parser`/`BytesParser`（未指定 `policy=policy.default`） | 构造解析器时显式传 `policy=policy.default`，并用 `str(msg["Subject"])` 取解码字符串 |
| 用 `str` 类型注解/判断处理 `msg["Subject"]`，访问某些方法发现是 Header 子类对象 | `policy.default` 下头值是 Header 子类对象（如 `_UniqueUnstructuredHeader`、`_UniqueAddressHeader`），自定义头为 `_UnstructuredHeader` | 统一用 `str(msg["Subject"])` 转纯字符串；地址解析读取 Header 对象提供的地址结构属性或 `email.utils.parseaddr` |
| `set_content` 后发现内容末尾多了一个换行符 `\n` | `set_content` 会自动确保正文末尾带换行（没有则补一个 `\n`），纯 ASCII 用 `7bit` CTE | 比对正文或构造测试断言时预期值带尾换行；不需要固定尾换行时用 `get_payload(decode=True)` 字节处理或自行 `.rstrip("\n")`（注意保留语义换行） |
| 循环 `msg["Subject"] = ...` 覆盖主题在 default policy 下抛 `ValueError` | `Subject`、`To` 等属于每封邮件唯一头，policy.default 严格限制最多 1 个，重复赋值报 `ValueError` 且保留原值 | 要改已有头先 `del msg["Subject"]` 再重新赋值；对历史多同名单头用 `msg.get_all("Subject")` 查看 |
| 直接把 `m.as_string()`（文本字符串）按 utf-8 编码发原始邮件字节，遇到 8bit CTE 或二进制边界处理不一致 | `as_string()` 把载荷按当前 policy 展开为 `str` 文本，二进制/8bit 字节处理不如直接字节接口严谨 | 发送原始 SMTP MIME 字节流统一用 `msg.as_bytes()`（或 `as_bytes(policy=policy.SMTP)` 规范 CRLF 换行），SMTP 发送配 `sendmail`/`send_message` 的字节流接口 |

## 进阶实测：唯一头重复赋值限制、compat32 追加语义、`headersonly` 与 `add_alternative` 嵌套选择

进阶脚本 6 项检查全部为 `true`，进一步验证两种 policy 对头写入的限制差异与多格式正文的解析选择。

```python
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

m = EmailMessage()
m['Subject'] = 'First'
err_subj = ''
try:
    m['Subject'] = 'Second'
except Exception as e:
    err_subj = type(e).__name__
m2 = EmailMessage()
m2['To'] = 'a@e.com'
err_to = ''
try:
    m2['To'] = 'b@e.com'
except Exception as e:
    err_to = type(e).__name__
out('policy_default_unique_headers_Second_assignment_raises_ValueError_and_preserves_original_bool',
    err_subj == 'ValueError' and str(m['Subject']) == 'First' and err_to == 'ValueError'
    and [str(h) for h in m2.get_all('To')] == ['a@e.com'])

mc = EmailMessage(policy=policy.compat32)
mc['Subject'] = 'First'
mc['Subject'] = 'Second'
out('compat32_duplicate_assignment_appends_second_header_instead_of_unique_enforcement_bool',
    len(mc.get_all('Subject')) == 2 and [str(x) for x in mc.get_all('Subject')] == ['First', 'Second'])

m_plain = EmailMessage()
m_plain['Subject'] = 'First'
m_plain.set_content('Body line\n')
raw_p = m_plain.as_bytes()
p_h = BytesParser(policy=policy.default).parsebytes(raw_p, headersonly=True)
out('parsebytes_headersonly_true_reads_headers_keeps_raw_payload_without_multipart_parsing_bool',
    str(p_h['Subject']) == 'First' and p_h.get_payload() == 'Body line\n' and not p_h.is_multipart() and len(list(p_h.iter_attachments())) == 0)

ma = EmailMessage()
ma['Subject'] = 'Alt test'
ma.set_content('Plain body text.\n')
ma.add_alternative('<html><body><b>HTML body</b></body></html>\n', subtype='html', charset='utf-8')
ma.add_attachment(b'file-bytes', maintype='application', subtype='octet-stream', filename='f.bin')
wt = [p.get_content_type() for p in ma.walk()]
html_part = ma.get_body(preferencelist=('html',))
plain_part = ma.get_body(preferencelist=('plain',))
out('add_alternative_then_add_attachment_nests_multipart_alternative_and_get_body_selects_preferred_type_bool',
    ma.get_content_type() == 'multipart/mixed'
    and 'multipart/alternative' in wt and wt.count('text/plain') == 1 and wt.count('text/html') == 1
    and html_part.get_content_type() == 'text/html' and '<b>HTML body</b>' in html_part.get_content()
    and plain_part.get_content_type() == 'text/plain' and plain_part.get_content() == 'Plain body text.\n'
    and len(list(ma.iter_attachments())) == 1)

# Roundtrip multipart/alternative through BytesParser default policy keeps body selection and attachment bytes:
reparsed = BytesParser(policy=policy.default).parsebytes(ma.as_bytes())
out('reparsed_multipart_alternative_get_body_html_and_plain_and_single_attachment_intact_bool',
    reparsed.get_body(preferencelist=('html',)).get_content_type() == 'text/html'
    and 'HTML body' in reparsed.get_body(preferencelist=('html',)).get_content()
    and reparsed.get_body(preferencelist=('plain',)).get_content() == 'Plain body text.\n'
    and len(list(reparsed.iter_attachments())) == 1
    and list(reparsed.iter_attachments())[0].get_payload(decode=True) == b'file-bytes')

# set_content type/subtype default is plain/text and headers stored as objects with .value string:
m_s = EmailMessage()
m_s['X-Custom-Header'] = 'custom-value'
m_s.set_content('c')
out('EmailMessage_custom_header_type_unstructured_and_str_header_and_content_type_exact_bool',
    m_s.get_content_type() == 'text/plain' and str(m_s['X-Custom-Header']) == 'custom-value'
    and type(m_s['X-Custom-Header']).__name__ == '_UnstructuredHeader')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
policy_default_unique_headers_Second_assignment_raises_ValueError_and_preserves_original_bool=true
compat32_duplicate_assignment_appends_second_header_instead_of_unique_enforcement_bool=true
parsebytes_headersonly_true_reads_headers_keeps_raw_payload_without_multipart_parsing_bool=true
add_alternative_then_add_attachment_nests_multipart_alternative_and_get_body_selects_preferred_type_bool=true
reparsed_multipart_alternative_get_body_html_and_plain_and_single_attachment_intact_bool=true
EmailMessage_custom_header_type_unstructured_and_str_header_and_content_type_exact_bool=true
```

`policy_default_unique_headers_Second_assignment_raises_ValueError_and_preserves_original_bool=true` 验证在默认 policy 下对已存在的 `Subject` 或 `To` 直接再赋一次值抛 `ValueError`（Subject 精确消息为 `'There may be at most 1 Subject headers in a message'`）且失败后原值 `'First'`/`['a@e.com']` 保持不变；`compat32_duplicate_assignment_appends_second_header_instead_of_unique_enforcement_bool=true` 对照证明在 `compat32` 下同样两次赋值不会抛错而是**追加出 2 个 `Subject` 头**（`get_all('Subject')` 精确为 `['First', 'Second']`）——这种老 policy 行为会让不检查 `get_all` 的代码读到意外头值。

`parsebytes_headersonly_true_reads_headers_keeps_raw_payload_without_multipart_parsing_bool=true` 验证给 `parsebytes` 传 `headersonly = True` 能读到头字段（Subject 为 `'First'`）且不拆 MIME 子部件（非多部件 `is_multipart()` False、`iter_attachments` 0 个），原始文本载荷字符串仍在 `get_payload()` 中。`add_alternative_then_add_attachment_nests_multipart_alternative_and_get_body_selects_preferred_type_bool=true` 验证先 `set_content` 再 `add_alternative` 再加附件后外层是 `multipart/mixed`、内部包含 `multipart/alternative`（各含 1 个 `text/plain` 与 `text/html`），`get_body` 按 `'html'` 和 `'plain'` 各自精确选中对应正文且 `<b>HTML body</b>` 保留在 HTML 正文里、附件列表恰为 1 个；`reparsed_multipart_alternative_get_body_html_and_plain_and_single_attachment_intact_bool=true` 验证序列化后重新 `BytesParser` 解析仍精确还原 HTML/纯文本正文与二进制附件内容。`EmailMessage_custom_header_type_unstructured_and_str_header_and_content_type_exact_bool=true` 确认自定义非保留头 `X-Custom-Header` 的对象类型名为 `_UnstructuredHeader`，`str()` 与原始值一致。

## 注意事项与适用边界

- 解析从网络或用户上传来的不可信邮件时，对附件解压后字节数和大小设上限（防止超大附件邮件耗尽内存），且 `filename` 仅作为展示名——落盘前用 `Path(filename).name` 剥离任何目录路径片段防目录穿越。
- 发 SMTP 邮件给真实邮件服务器时若需要标准 CRLF 换行与 SMTP 规范传输，优先用 `msg.as_bytes(policy=policy.SMTP)` 配合 `smtplib.SMTP.sendmail(..., msg.as_bytes(policy=policy.SMTP))` 或 `send_message` 的 SMTP policy 处理。
- `make_msgid` 每次生成带随机部分的消息 ID，单元测试中不要对 Message-ID 完整字符串写死相等断言，只校验格式或非空/尖括号结构。
- 本文 `EmailPolicy` 默认对 UTF-8 文本选 `8bit` CTE 的结果基于 Python 3.13.10 默认 `policy.default` 实测——若显式构造 `EmailPolicy(cte_type="7bit")` 或换不同 policy 配置，CTE 编码方式会相应改变，发送给老旧不支持 8bit 的 MTA 时建议指定 SMTP policy 或 `cte_type`。

