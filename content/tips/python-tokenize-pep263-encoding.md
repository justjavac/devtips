---
title: Python tokenize 源文件编码检测实测：PEP 263 cookie、BOM 冲突 SyntaxError、detect_encoding
  游标副作用与 TokenError 异常层级
slug: python-tokenize-pep263-encoding
summary: 实测 tokenize.open、detect_encoding 编码规则、游标副作用与异常类差异。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-21'
publishedAt: '2026-10-21'
tags:
- python
- tokenize
- 编码检测
- pep-263
- 源码解析
---

读取来历不明的 Python 源文件（带 `# coding: latin-1`、`# -*- coding: gbk -*-` 声明或 UTF-8 BOM）时，标准库 `tokenize.open` 和 `tokenize.detect_encoding` 专门负责按 PEP 263 规则自动选对编码，比直接用默认 UTF-8 `open` 硬读可靠得多。

不过这两个接口各自有一些反直觉的边界：`detect_encoding` 接受的是二进制流的 `.readline` 方法而不是文件名，返回的是 `(编码名, 已读行列表)` 二元组且**会推进底层流的文件指针游标**；它识别出的编码名经过规范化（`latin-1` 变成 `'iso-8859-1'`）；BOM 与编码声明冲突、未知编码名、第 1 行有非 ASCII 字节而声明在第 2 行等情况抛的都是 `SyntaxError` 而非 `LookupError`。另外 `tokenize` 模块自己的 `TokenError` **并不是** `SyntaxError` 的子类。本文在 Python 3.13.10 上用精确构造的字节流文件把这些规则全部测了一遍。

## 操作与核心参数

核心代码演示三种编码形态（latin-1 声明、GBK 第 2 行声明、UTF-8 BOM）经 `detect_encoding` 和 `tokenize.open` 处理后的精确编码名与文本，并展示 BOM 与普通 UTF-8 读取在首字符上的差异：

```python
import io
import tempfile
import tokenize
from pathlib import Path

LF = chr(10).encode('ascii')
BOM = bytes([239, 187, 191])

with tempfile.TemporaryDirectory() as td:
    base = Path(td)

    p1 = base / 'latin.py'
    p1.write_bytes(b'# coding: latin-1' + LF + b's = "caf' + bytes([0xE9]) + b'"' + LF)
    with tokenize.open(str(p1)) as f:
        print('latin file tokenize.open encoding:', f.encoding, 'has cafe char:', chr(0xE9) in f.read())

    p2 = base / 'shebang_gbk.py'
    p2.write_bytes(b'#!/usr/bin/env python' + LF + b'# coding: gbk' + LF + b'x = 1' + LF)
    with open(p2, 'rb') as fb:
        enc2, read_lines2 = tokenize.detect_encoding(fb.readline)
    print('line2 gbk cookie:', enc2, 'lines consumed:', len(read_lines2))

    p3 = base / 'bom.py'
    p3.write_bytes(BOM + b'x = 1' + LF)
    with tokenize.open(str(p3)) as f:
        text_via_tok = f.read()
    with open(p3, encoding='utf-8') as f:
        text_plain = f.read()
    print('BOM stripped by tokenize.open (starts with x):', text_via_tok.startswith('x = 1'))
    print('plain utf-8 keeps FEFF char at index 0:', text_plain[0] == chr(0xFEFF))

    # Unknown codec cookie error class
    bad_stream = io.BytesIO(b'# coding: no_such_codec' + LF)
    try:
        tokenize.detect_encoding(bad_stream.readline)
    except Exception as e:
        print('unknown codec cookie raises:', type(e).__name__, 'is SyntaxError:', isinstance(e, SyntaxError))

    # Show detect_encoding advancing stream cursor
    bio = io.BytesIO(b'# coding: utf-8' + LF + b'x = 1' + LF)
    enc_b, ls_b = tokenize.detect_encoding(bio.readline)
    print('cursor byte offset after detect == consumed line bytes:', bio.tell() == len(ls_b[0]))
```

| 实测行为要点 | 调用形式 | 实测行为要点 |
|---|---|---|
| `tokenize.detect_encoding(readline)` | 传入二进制流的 `.readline` 可调用对象（如 `open(p,'rb').readline` 或 `io.BytesIO(b).readline`） | 返回 `(编码名, 已读行字节列表)` 二元组；**会消耗并推进流游标**；空文件返回 `('utf-8', [])` |
| `tokenize.open(filename)` | 只接受文件路径字符串（path-like），返回文本文件对象 | 传已打开的文件对象抛 `TypeError`；返回对象的 `.encoding` 属性等于检测到的编码；内部自动去掉 BOM 并按通用换行把 `\r\n` 转成 `\n` |
| 编码声明位置（PEP 263） | 只允许第 1 行或第 2 行（如第 1 行是 `#!` shebang 时第 2 行写 cookie） | 第 3 行才写 `# coding: latin-1` 会被忽略并按默认 `'utf-8'` 处理，且 `read_lines` 长度为 2 |
| 编码名规范化 | `detect_encoding` 返回经 `encodings` 查找规范化的名字 | `latin-1` 规范化为 `'iso-8859-1'`；`gbk` 返回 `'gbk'`；显式 `utf-8` 为 `'utf-8'`；含 BOM 时为 `'utf-8-sig'`；无 BOM 但写 `utf-8-sig` 规范化为 `'utf-8'` |
| UTF-8 BOM 规则 | UTF-8 BOM（字节 `EF BB BF`）代表文件带 BOM 的 UTF-8 | BOM 与 `utf-8` cookie 兼容（返回 `utf-8-sig`）；BOM 与 `latin-1` 等非 utf-8 声明冲突抛 `SyntaxError` |
| 未知编码名与首行非 ASCII 字节 | cookie 写了不存在的编码名，或第 1 行出现非 ASCII 字节而 cookie 在第 2 行 | 两者都抛 **`SyntaxError`**（消息分别含 `unknown encoding` 与 `encoding declaration`），**不是** `LookupError` |
| `tokenize.tokenize` vs `tokenize.generate_tokens` | 前者吃**二进制** `readline`，后者吃**字符串** `readline` | 字节版首个 token 是 `ENCODING`（其 `.string` 为编码名）；字符串版不产出 `ENCODING` token，首 token 直接是代码内容 |
| `tokenize.untokenize` | 把 token 序列还原回源码文本 | 传完整 5 元组（`TokenInfo`）精确保留空格排版返回 `str`；只传 `(type, string)` 二元组会插入空格导致排版变化，返回 `str` |

## 实测场景：写一个先探测 PEP 263 编码再安全读取或词法分析多编码 Python 源文件的函数

假设你在做一个代码仓库审计工具，仓库里既有现代 UTF-8 文件，也有老旧的 Latin-1 或 GBK 编码脚本，还有从 Windows 编辑器带 BOM 保存的文件。最稳的做法是直接复用 `tokenize.open`（它内部就是 `detect_encoding` + `seek(0)` + `io.TextIOWrapper` 组合），而不是自己手写编码猜测逻辑——因为手写很容易漏掉「BOM 与声明冲突必须报错」「`latin-1` 规范化名」「游标回退」这些细节。如果你只需要检查文件编码不读取内容，可以直接在 `with open(p, 'rb') as fb:` 里调 `tokenize.detect_encoding(fb.readline)`，而**不要**把 `fb` 直接传给 `tokenize.open`（会抛 `TypeError`）。下面完整脚本 9 项断言用临时目录真实二进制文件覆盖了纯 ASCII/空文件默认值、latin-1 规范化与 UTF-8 读取失败对比、shebang 后第 2 行 GBK、纯 BOM 与 BOM+utf-8 cookie 的 `utf-8-sig` 表现、BOM 与非 UTF-8 cookie 冲突 `SyntaxError`、第 3 行 cookie 忽略、未知编码名和首行非 ASCII 的 `SyntaxError`，以及无 BOM `utf-8-sig` 规范化和文件对象传参 `TypeError`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import io
import tempfile
import tokenize
from pathlib import Path

LF = bytes([10])
BOM = bytes([239, 187, 191])


def exc_class_of_callable(fn):
    try:
        fn()
        return None
    except Exception as e:
        return type(e)


def main():
    checks = {}

    enc_ascii, ls_ascii = tokenize.detect_encoding(io.BytesIO(b'x = 1' + LF).readline)
    enc_empty, ls_empty = tokenize.detect_encoding(io.BytesIO(b'').readline)
    checks['plain_ascii_and_empty_bytes_detect_utf8_and_return_read_lines_list_bool'] = (
        enc_ascii == 'utf-8' and ls_ascii == [b'x = 1' + LF]
        and enc_empty == 'utf-8' and ls_empty == []
    )

    with tempfile.TemporaryDirectory() as td:
        base = Path(td)
        p_lat = base / 'latin.py'
        line1_lat = b'# coding: latin-1'
        p_lat.write_bytes(line1_lat + LF + b's = "caf' + bytes([0xE9]) + b'"' + LF)
        with open(p_lat, 'rb') as fb:
            enc_lat, ls_lat = tokenize.detect_encoding(fb.readline)
        with tokenize.open(str(p_lat)) as tf:
            txt_lat = tf.read()
            tf_enc_lat = tf.encoding
        e_plain_utf8 = exc_class_of_callable(lambda: open(p_lat, encoding='utf-8').read())
        checks['latin1_cookie_detect_normalizes_iso_8859_1_and_open_reads_cafe_where_utf8_fails_bool'] = (
            enc_lat == 'iso-8859-1' and ls_lat == [line1_lat + LF]
            and ('caf' + chr(0xE9)) in txt_lat and tf_enc_lat == 'iso-8859-1'
            and e_plain_utf8 is UnicodeDecodeError
        )

        p_gbk = base / 'gbk.py'
        p_gbk.write_bytes(b'#!/usr/bin/env python' + LF + b'# -*- coding: gbk -*-' + LF + b'x = 1' + LF)
        with open(p_gbk, 'rb') as fb:
            enc_gbk, ls_gbk = tokenize.detect_encoding(fb.readline)
        with tokenize.open(str(p_gbk)) as tf:
            lines_gbk = tf.read().splitlines()
        checks['gbk_cookie_on_line2_after_shebang_detects_gbk_and_reads_all_three_lines_bool'] = (
            enc_gbk == 'gbk' and len(ls_gbk) == 2 and ls_gbk[0] == b'#!/usr/bin/env python' + LF
            and len(lines_gbk) == 3 and lines_gbk[2] == 'x = 1'
        )

        cn_char = chr(0x4E2D)
        p_bom = base / 'bom_only.py'
        p_bom.write_bytes(BOM + ('x = "' + cn_char + '"' + chr(10)).encode('utf-8'))
        with open(p_bom, 'rb') as fb:
            enc_bom, ls_bom = tokenize.detect_encoding(fb.readline)
        with tokenize.open(str(p_bom)) as tf:
            bom_enc_attr = tf.encoding
            bom_text = tf.read()
        checks['bom_only_detect_utf_8_sig_strips_bom_from_read_lines_and_open_text_bool'] = (
            enc_bom == 'utf-8-sig' and len(ls_bom) == 1 and not ls_bom[0].startswith(BOM)
            and ls_bom[0].startswith(b'x = ') and bom_enc_attr == 'utf-8-sig' and bom_text.startswith('x = ')
        )

        p_bom_utf8 = base / 'bom_utf8_cookie.py'
        p_bom_utf8.write_bytes(BOM + b'# coding: utf-8' + LF + b'x = 1' + LF)
        with open(p_bom_utf8, 'rb') as fb:
            enc_bu, _ = tokenize.detect_encoding(fb.readline)
        with tokenize.open(str(p_bom_utf8)) as tf:
            t_tok = tf.read()
        with open(p_bom_utf8, encoding='utf-8') as pf:
            t_plain = pf.read()
        checks['bom_with_consistent_utf8_cookie_allowed_utf_8_sig_and_plain_utf8_keeps_bom_char_bool'] = (
            enc_bu == 'utf-8-sig' and t_tok.startswith('# coding: utf-8')
            and t_plain.startswith(chr(0xFEFF)) and len(t_plain) == len(t_tok) + 1
        )

        p_conflict = base / 'conflict.py'
        p_conflict.write_bytes(BOM + b'# coding: latin-1' + LF + b'x = 1' + LF)
        with open(p_conflict, 'rb') as fb:
            e_det_conf = exc_class_of_callable(lambda: tokenize.detect_encoding(fb.readline))
        e_open_conf = exc_class_of_callable(lambda: tokenize.open(str(p_conflict)))
        plain_conf_ok = False
        with open(p_conflict, encoding='utf-8') as pf:
            plain_conf_ok = len(pf.read()) > 0
        checks['bom_with_non_utf8_cookie_conflict_raises_syntaxerror_in_detect_and_open_bool'] = (
            e_det_conf is SyntaxError and e_open_conf is SyntaxError and plain_conf_ok
        )

        p_l3 = base / 'line3.py'
        line3_c = b'# coding: latin-1'
        p_l3.write_bytes(b'# line1' + LF + b'# line2' + LF + line3_c + LF + b'x = 1' + LF)
        with open(p_l3, 'rb') as fb:
            enc_l3, ls_l3 = tokenize.detect_encoding(fb.readline)
        with tokenize.open(str(p_l3)) as tf:
            txt_l3 = tf.read()
        checks['cookie_on_third_line_ignored_detect_utf8_and_consumes_only_two_lines_bool'] = (
            enc_l3 == 'utf-8' and len(ls_l3) == 2 and line3_c.decode('ascii') in txt_l3
        )

        unknown_err = None
        try:
            tokenize.detect_encoding(io.BytesIO(b'# coding: no_such_codec_zzz' + LF + b'x=1' + LF).readline)
        except Exception as e:
            unknown_err = e
        non_ascii_l1_err = None
        try:
            tokenize.detect_encoding(io.BytesIO(bytes([0xE9]) + b' = 1' + LF + b'# coding: latin-1' + LF).readline)
        except Exception as e:
            non_ascii_l1_err = e
        checks['unknown_codec_and_non_ascii_line1_before_cookie_raise_syntaxerror_not_lookup_bool'] = (
            type(unknown_err) is SyntaxError and 'unknown encoding' in str(unknown_err)
            and type(non_ascii_l1_err) is SyntaxError and 'encoding declaration' in str(non_ascii_l1_err)
        )

        enc_sig_no_bom, _ = tokenize.detect_encoding(io.BytesIO(b'# coding: utf-8-sig' + LF + b'x = 1' + LF).readline)
        with open(p_bom, 'rb') as fb_obj:
            e_file_obj_to_open = exc_class_of_callable(lambda: tokenize.open(fb_obj))
        checks['utf8_sig_cookie_without_bom_normalizes_utf8_and_open_requires_filename_not_file_obj_bool'] = (
            enc_sig_no_bom == 'utf-8' and e_file_obj_to_open is TypeError
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
plain_ascii_and_empty_bytes_detect_utf8_and_return_read_lines_list_bool=true
latin1_cookie_detect_normalizes_iso_8859_1_and_open_reads_cafe_where_utf8_fails_bool=true
gbk_cookie_on_line2_after_shebang_detects_gbk_and_reads_all_three_lines_bool=true
bom_only_detect_utf_8_sig_strips_bom_from_read_lines_and_open_text_bool=true
bom_with_consistent_utf8_cookie_allowed_utf_8_sig_and_plain_utf8_keeps_bom_char_bool=true
bom_with_non_utf8_cookie_conflict_raises_syntaxerror_in_detect_and_open_bool=true
cookie_on_third_line_ignored_detect_utf8_and_consumes_only_two_lines_bool=true
unknown_codec_and_non_ascii_line1_before_cookie_raise_syntaxerror_not_lookup_bool=true
utf8_sig_cookie_without_bom_normalizes_utf8_and_open_requires_filename_not_file_obj_bool=true
```

![Python tokenize 源文件编码检测实测：PEP 263 cookie、BOM 冲突 SyntaxError、detect_encoding 游标副作用与 TokenError 异常层级 终端实测输出截图](/images/python-tokenize-pep263-encoding-output.png)

前三行覆盖常规声明与默认规则：`plain_ascii_and_empty_bytes_detect_utf8_and_return_read_lines_list_bool`（对应键 `plain_ascii_and_empty_bytes_detect_utf8_and_return_read_lines_list_bool=true`）确认纯 ASCII 文件检测为 `'utf-8'` 且返回的二元组第二项包含被读取的第 1 行原始字节；完全空的文件（0 字节）也返回 `'utf-8'` 但行列表为空列表 `[]`。`latin1_cookie_detect_normalizes_iso_8859_1_and_open_reads_cafe_where_utf8_fails_bool`（对应键 `latin1_cookie_detect_normalizes_iso_8859_1_and_open_reads_cafe_where_utf8_fails_bool=true`）展示了 latin-1 案例的三个细节：声明写的是 `latin-1` 但检测出的规范编码名是 `'iso-8859-1'`（`tokenize.open` 返回对象的 `.encoding` 也是 `'iso-8859-1'`）；`tokenize.open` 正确把字节 `0xE9` 解码成字符 `é` 拼出 `café`；而同文件直接用普通 `open(..., encoding='utf-8')` 读会抛 `UnicodeDecodeError`。`gbk_cookie_on_line2_after_shebang_detects_gbk_and_reads_all_three_lines_bool=true` 验证第 1 行 `#!` shebang、第 2 行 `# -*- coding: gbk -*-` 的合法 PEP 263 布局：检测编码精确为 `'gbk'`，`detect_encoding` 已读行列表长度为 `2`（两行都消耗了），`tokenize.open` 则能读出全部 3 行内容。

第 4~6 行讲透 BOM 与编码冲突规则：`bom_only_detect_utf_8_sig_strips_bom_from_read_lines_and_open_text_bool=true` 确认带 BOM 文件检测编码为 `'utf-8-sig'`，`read_lines[0]` 里**已经被剥掉 BOM 字节**（以 `b'x = '` 开头而不是以 BOM 开头），`tokenize.open` 读出文本也不含 BOM 字符。`bom_with_consistent_utf8_cookie_allowed_utf_8_sig_and_plain_utf8_keeps_bom_char_bool=true` 指出：当 BOM 和第 1 行 `# coding: utf-8` 同时存在且声明兼容时合法通过，结果编码仍为 `'utf-8-sig'`，`tokenize.open` 文本直接以 `'# coding: utf-8'` 开头；而普通 `open(..., encoding='utf-8')` 会把 BOM 当成普通字符 U+FEFF 留在文本第 0 个位置（导致两边字符串长度相差 1！）。`bom_with_non_utf8_cookie_conflict_raises_syntaxerror_in_detect_and_open_bool`（对应键 `bom_with_non_utf8_cookie_conflict_raises_syntaxerror_in_detect_and_open_bool=true`）显示 BOM 配 `# coding: latin-1` 属于自相矛盾声明，`detect_encoding` 和 `tokenize.open` **都抛 `SyntaxError`**，但普通 `open(encoding='utf-8')` 根本不看 cookie 照样能读字节。

最后三行是容易踩的报错类型和参数类型：`cookie_on_third_line_ignored_detect_utf8_and_consumes_only_two_lines_bool`（对应键 `cookie_on_third_line_ignored_detect_utf8_and_consumes_only_two_lines_bool=true`）验证 PEP 263 只看前两行的铁律——把 `# coding: latin-1` 放到第 3 行时检测结果是 `'utf-8'` 且 `read_lines` 长度只有 `2`，但 `tokenize.open` 读全文时第 3 行注释文字仍在文本里。`unknown_codec_and_non_ascii_line1_before_cookie_raise_syntaxerror_not_lookup_bool=true` 验证两类报错都是 **`SyntaxError`**：未知编码名报 `unknown encoding`（注意不是 `LookupError`！`codecs.lookup` 抛 `LookupError` 但 `detect_encoding` 内部转成 `SyntaxError`）；第 1 行就有非 ASCII 字节 `0xE9` 而编码声明写在第 2 行报 `invalid or missing encoding declaration`（含子串 `encoding declaration`）。最后 `utf8_sig_cookie_without_bom_normalizes_utf8_and_open_requires_filename_not_file_obj_bool=true` 确认没有 BOM 只有 `# coding: utf-8-sig` 声明时检测结果为 `'utf-8'`，且给 `tokenize.open` 传一个打开的二进制文件对象会抛 `TypeError`（它要的是文件名路径字符串）。

## 常见报错与排查对照

处理多编码 Python 源码文件时常见的六个坑及对应处理方法如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 读取带 BOM 的文件后第一列/第一个键或语法解析失败，开头莫名其妙多出一个不可见字符 | 用 `open(..., encoding='utf-8')` 读带 BOM 文件会把 BOM 保留为文本首字符 U+FEFF | 读源码用 `tokenize.open` 或明确指定 `encoding='utf-8-sig'` 自动剥掉 BOM；注意编码冲突仍需符合 PEP 263 |
| 为了省事给 `tokenize.open` 传已经 `open(path, 'rb')` 打开的文件对象直接抛 `TypeError` | `tokenize.open` 签名要求 filename 路径字符串，内部自己打开并重置二进制缓冲 | 直接传路径字符串 `tokenize.open(str(p))`；自己打开二进制流时配合 `detect_encoding(fb.readline)` 使用 |
| 调了 `detect_encoding(fb.readline)` 之后继续用同一个 `fb` 读全文或 `tokenize.tokenize(fb.readline)`，发现丢了前两行 | `detect_encoding` 为了检测编码已经通过 `readline` 消费了 1~2 行并推进了流游标 | 后续词法分析前调用 `fb.seek(0)` 回到文件头；若需拼接已读行则使用返回值中的 `lines` 列表 |
| 捕获编码错误只写 `except LookupError` 或 `except UnicodeDecodeError`，遇到 BOM 冲突或未知 cookie 直接崩溃 | `tokenize.detect_encoding` 和 `tokenize.open` 对未知编码名、BOM 冲突、第 1 行非 ASCII 无合法 cookie 统一抛 `SyntaxError` | 捕获 `SyntaxError`（源码语法层面的编码声明错误）；另外注意 BOM 冲突普通 `open` 根本不会发现 |
| 用 `except SyntaxError` 想统一捕获 `tokenize.generate_tokens` 分词阶段所有错误，结果未闭合字符串漏接 | 未闭合字符串抛 `tokenize.TokenError`（直接继承自 `Exception`），它不是 `SyntaxError` 子类 | 同时捕获 `(SyntaxError, tokenize.TokenError)`（其中缩进错误 `IndentationError` 本身属于 `SyntaxError` 子类） |
| 用 `tokenize.generate_tokens` 的列号去切原始字节定位中文 token 后面的内容，位置偏了好几个字节 | 文本流 `generate_tokens` 的列偏移按 Unicode 码点数计算，而 UTF-8 文件中一个汉字占 3 个字节 | 先在内存解码成 `str` 后按字符列号切片字符串，或严格按字节切分就使用字节流 `tokenize.tokenize` 的偏移语义 |

## 进阶验证：字节流与字符串流分词器差异、TokenInfo 行列与原文行属性、untokenize 排版保持与异常继承

进阶脚本不只测编码检测，还把 `tokenize` 分词器本体在编码处理上的行为测透：二进制流 `tokenize.tokenize` 为什么首 token 是 `ENCODING` 而字符串流 `generate_tokens` 没有？`TokenInfo` 五元组的 `.start`/`.end`/`.line` 精确值是什么？`untokenize` 传 5 元组与二元组的输出差异在哪？`detect_encoding` 后流指针停在哪个字节偏移？CRLF 在 `tokenize.open` 下如何转换？以及 `IndentationError` 与 `tokenize.TokenError` 各自和 `SyntaxError` 的继承关系。

```python
import io
import tempfile
import tokenize
from pathlib import Path

LF = chr(10)
CR = chr(13)


def exc_class_of(fn):
    try:
        fn()
        return None
    except Exception as e:
        return type(e)


def main():
    checks = {}

    latin_bytes = b'# coding: latin-1' + LF.encode('ascii') + b's = "caf' + bytes([0xE9]) + b'"' + LF.encode('ascii') + b'y = 2' + LF.encode('ascii')
    toks_bytes = list(tokenize.tokenize(io.BytesIO(latin_bytes).readline))
    t_first = toks_bytes[0]
    t_last = toks_bytes[len(toks_bytes) - 1]
    checks['bytes_stream_tokenize_emits_encoding_token_first_and_endmarker_last_bool'] = (
        t_first.type == tokenize.ENCODING and t_first.string == 'iso-8859-1'
        and tokenize.tok_name[t_first.type] == 'ENCODING'
        and t_last.type == tokenize.ENDMARKER
    )

    src_str = 'x = 1' + LF + 'y = "' + chr(0x4E2D) + '"' + LF
    toks_str = list(tokenize.generate_tokens(io.StringIO(src_str).readline))
    has_enc = any(t.type == tokenize.ENCODING for t in toks_str)
    t0 = toks_str[0]
    t1 = toks_str[1]
    checks['str_stream_generate_tokens_omits_encoding_token_and_yields_exact_spans_bool'] = (
        not has_enc and tokenize.tok_name[2] == 'NUMBER'
        and t0.string == 'x' and t0.type == tokenize.NAME and t0.start == (1, 0) and t0.end == (1, 1)
        and t1.string == '=' and t1.start == (1, 2) and t1.end == (1, 3)
    )

    expected_y_line = 'y = "' + chr(0x4E2D) + '"' + LF
    checks['tokeninfo_namedtuple_line_attribute_holds_full_matching_source_line_bool'] = (
        any(t.string == 'y' and t.line == expected_y_line for t in toks_str)
    )

    unt_full = tokenize.untokenize(toks_str)
    unt_pairs = tokenize.untokenize([(t.type, t.string) for t in toks_str])
    checks['untokenize_full_tokeninfo_preserves_exact_spacing_while_type_str_pairs_insert_spaces_bool'] = (
        type(unt_full) is str and unt_full == src_str
        and type(unt_pairs) is str and unt_pairs != src_str
    )

    with tempfile.TemporaryDirectory() as td:
        base = Path(td)
        bio = io.BytesIO(latin_bytes)
        enc_b, ls_b = tokenize.detect_encoding(bio.readline)
        pos_after_detect = bio.tell()
        rest_bytes = bio.read()
        bio.seek(0)
        checks['detect_encoding_advances_binary_stream_cursor_by_consumed_lines_and_seek_zero_restores_bool'] = (
            enc_b == 'iso-8859-1' and len(ls_b) == 1 and pos_after_detect == len(ls_b[0])
            and rest_bytes == latin_bytes[len(ls_b[0]):] and bio.tell() == 0
        )

        p_crlf = base / 'crlf.py'
        p_crlf.write_bytes(b'# coding: utf-8' + (CR + LF).encode('ascii') + b'a = 1' + (CR + LF).encode('ascii'))
        with tokenize.open(str(p_crlf)) as f:
            txt_crlf = f.read()
        checks['tokenize_open_translates_crlf_to_lf_via_universal_newlines_bool'] = (
            CR not in txt_crlf and txt_crlf == '# coding: utf-8' + LF + 'a = 1' + LF
        )

    # Compute Chinese string token column cleanly
    src_cn = 's = "' + chr(0x4E2D) + '"' + LF
    toks_cn = list(tokenize.generate_tokens(io.StringIO(src_cn).readline))
    str_toks = [t for t in toks_cn if t.type == tokenize.STRING]
    st0 = str_toks[0]
    checks['str_token_columns_count_unicode_codepoints_start_col_4_end_col_7_bool'] = (
        len(str_toks) == 1 and st0.start == (1, 4) and st0.end == (1, 7)
    )

    indent_err = None
    try:
        list(tokenize.generate_tokens(io.StringIO('def f():' + LF + '    x = 1' + LF + '  y = 2' + LF).readline))
    except Exception as e:
        indent_err = e

    str_err = None
    try:
        list(tokenize.generate_tokens(io.StringIO('s = "unclosed' + LF).readline))
    except Exception as e:
        str_err = e

    checks['bad_unindent_raises_indentationerror_which_is_subclass_of_syntaxerror_bool'] = (
        indent_err is not None and type(indent_err) is IndentationError
        and isinstance(indent_err, SyntaxError)
    )
    checks['unterminated_string_raises_tokenize_tokenerror_not_syntaxerror_with_pos_tuple_bool'] = (
        str_err is not None and type(str_err) is tokenize.TokenError
        and not isinstance(str_err, SyntaxError)
        and len(str_err.args) == 2 and isinstance(str_err.args[1], tuple)
    )

    # Chained tokenizer consumption: after detect_encoding on BytesIO, prepend consumed lines to remaining via seek(0)
    bio2 = io.BytesIO(latin_bytes)
    enc2, lines2 = tokenize.detect_encoding(bio2.readline)
    bio2.seek(0)
    all_toks = list(tokenize.tokenize(bio2.readline))
    name_tokens = [t.string for t in all_toks if t.type == tokenize.NAME]
    checks['seeking_back_to_zero_before_tokenize_preserves_comment_cookie_and_name_tokens_bool'] = (
        enc2 == 'iso-8859-1' and 's' in name_tokens and 'y' in name_tokens and 'coding' in [t.string for t in all_toks if t.type == tokenize.COMMENT][0]
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
bytes_stream_tokenize_emits_encoding_token_first_and_endmarker_last_bool=true
str_stream_generate_tokens_omits_encoding_token_and_yields_exact_spans_bool=true
tokeninfo_namedtuple_line_attribute_holds_full_matching_source_line_bool=true
untokenize_full_tokeninfo_preserves_exact_spacing_while_type_str_pairs_insert_spaces_bool=true
detect_encoding_advances_binary_stream_cursor_by_consumed_lines_and_seek_zero_restores_bool=true
tokenize_open_translates_crlf_to_lf_via_universal_newlines_bool=true
str_token_columns_count_unicode_codepoints_start_col_4_end_col_7_bool=true
bad_unindent_raises_indentationerror_which_is_subclass_of_syntaxerror_bool=true
unterminated_string_raises_tokenize_tokenerror_not_syntaxerror_with_pos_tuple_bool=true
seeking_back_to_zero_before_tokenize_preserves_comment_cookie_and_name_tokens_bool=true
```

前三条把两种分词入口的差异钉死：`bytes_stream_tokenize_emits_encoding_token_first_and_endmarker_last_bool=true` 说明对字节流调 `tokenize.tokenize(fb.readline)` 时，分词器为了把字节解码成字符串内部先做了编码检测，因此**第一个产出的 token 是 `ENCODING` token**（`.type` 等于常量 `tokenize.ENCODING`，数值 65，`tokenize.tok_name` 映射名为 `'ENCODING'`），且其 `.string` 就是规范化编码名 `'iso-8859-1'`，序列最后一个 token 是 `ENDMARKER`。相反 `str_stream_generate_tokens_omits_encoding_token_and_yields_exact_spans_bool`（对应键 `str_stream_generate_tokens_omits_encoding_token_and_yields_exact_spans_bool=true`）确认对字符串流调 `tokenize.generate_tokens` 时输入已经是 `str` 无需再检测编码，所以**没有任何 `ENCODING` token**，第一个 token 直接是代码里的 `NAME 'x'`（`.start` 为 `(1, 0)`、`.end` 为 `(1, 1)`，行号从 1 起、列从 0 起），第二个 token 是 `OP '='`（`.start` `(1, 2)`、`.end` `(1, 3)`）。`tokeninfo_namedtuple_line_attribute_holds_full_matching_source_line_bool=true` 验证 `TokenInfo` 第 5 个字段 `.line` 保存的是该 token 所在的**完整原始源代码行字符串**（包含行尾换行符），方便报错时打印上下文整行。

第 4~7 条揭示文本还原、流游标与换行细节：`untokenize_full_tokeninfo_preserves_exact_spacing_while_type_str_pairs_insert_spaces_bool`（对应键 `untokenize_full_tokeninfo_preserves_exact_spacing_while_type_str_pairs_insert_spaces_bool=true`）把同一个 token 列表分别完整传给 `untokenize` 和只提取 `(type, string)` 二元组传入：前者输出字符串与原始源码 `src_str` **逐字符完全相等**（因为 5 元组带精确起止行列能还原空格间距），后者输出也是 `str` 但与原文不等（缺少列位置信息时 `untokenize` 会在相邻 token 间自行插入空格补分隔，例如把等号附近空格改乱）。`detect_encoding_advances_binary_stream_cursor_by_consumed_lines_and_seek_zero_restores_bool`（对应键 `detect_encoding_advances_binary_stream_cursor_by_consumed_lines_and_seek_zero_restores_bool=true`）通过 `BytesIO.tell()` 证明：`detect_encoding` 返回后流字节位置精确等于已消费第 1 行的字节长度（`pos_after_detect == len(ls_b[0])`），紧接着 `bio.read()` 读出的恰好是去掉该行后的全部剩余字节；执行 `bio.seek(0)` 后位置归 0 可完整重读。`tokenize_open_translates_crlf_to_lf_via_universal_newlines_bool`（对应键 `tokenize_open_translates_crlf_to_lf_via_universal_newlines_bool=true`）验证磁盘写入 CRLF 行尾的文件经 `tokenize.open` 读取后，文本里已不含任何 `chr(13)` 回车字符，统一变成 `\n` 换行（与 Python 文本模式默认通用换行行为一致）。

第 8~9 条是异常继承关系的重要纠偏，必须记住：`str_token_columns_count_unicode_codepoints_start_col_4_end_col_7_bool=true` 先补充验证了字符串流中文列号规则——源码 `'s = "中"'` 中字符串 token `"中"` 共 3 个字符，起始 `(1, 4)`、结束 `(1, 7)`（列偏移按 Unicode 字符数递增，不按 UTF-8 字节数 5 递增）。`bad_unindent_raises_indentationerror_which_is_subclass_of_syntaxerror_bool=true` 确认缩进不匹配（函数内 4 空格下一行突然缩成 2 空格）抛 `IndentationError`，且 `isinstance(e, SyntaxError)` 为 **True**（能被 `except SyntaxError` 捕获）；而紧邻的 `unterminated_string_raises_tokenize_tokenerror_not_syntaxerror_with_pos_tuple_bool`（对应键 `unterminated_string_raises_tokenize_tokenerror_not_syntaxerror_with_pos_tuple_bool=true`）验证字符串没写完换行结束输入时抛的是 `tokenize.TokenError` 实例，`isinstance(e, SyntaxError)` 为 **False**（不在 `SyntaxError` 继承链上），且其 `.args` 长度为 `2`、第二项 `(行号, 列号)` 是元组。所以在分词器外围写兜底务必写 `except (SyntaxError, tokenize.TokenError)`，少写一个 `TokenError` 遇到坏字符串文件就会崩。

最后一条 `seeking_back_to_zero_before_tokenize_preserves_comment_cookie_and_name_tokens_bool`（对应键 `seeking_back_to_zero_before_tokenize_preserves_comment_cookie_and_name_tokens_bool=true`）演示了正确配合 `detect_encoding` 与 `tokenize.tokenize` 的顺序：检测完编码并拿到规范编码名 `'iso-8859-1'` 后，先 `bio.seek(0)` 把游标退回文件开头，再调用 `tokenize.tokenize(bio.readline)` 完整分词，结果里既保留了完整的 `COMMENT` token（首条注释字符串里包含 `'coding'`），也完整包含代码标识符 `'s'` 和 `'y'`——既拿到了独立编码检测结果，又没有丢任何源码 token。

## 注意事项与适用边界

- PEP 263 编码声明只在文件的物理第 1 行或第 2 行有效；把声明写在模块 docstring 之后或第 3 行不会被 Python 解释器或 `tokenize` 当作编码声明。
- 自己用 `detect_encoding` 检测后若要手动打开文件按对应编码读取，推荐 `open(p, encoding=enc)` 处理纯文本；但若 `enc` 是 `'utf-8-sig'`，用它打开可同时去掉 BOM 又不会误伤无 BOM 文件。
- 读取源码文件时编码层错误统一表现为 `SyntaxError`（含 `IndentationError` 子类），而分词过程还可能额外抛非 `SyntaxError` 子类的 `tokenize.TokenError`，写防御性 `try` 时两类都要考虑。
- `tokenize.untokenize` 只保证恢复等价 token 序列；只给 `(type, string)` 二元组时它不会猜原始空格位置，需要保留原格式排版时必须传完整 `TokenInfo` 五元组。

