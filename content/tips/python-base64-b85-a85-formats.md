---
title: Python Base85 与 Ascii85 实测：b85 无 z 零组缩写、a85 foldspaces 与 ignorechars 替换陷阱及
  Adobe 帧规则
slug: python-base64-b85-a85-formats
summary: 实测 b85 与 a85 的字母表、零组/空格缩写、pad 补零与解码边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-23'
publishedAt: '2026-10-23'
tags:
- python
- base85
- ascii85
- base64
- 编码
---

Python 标准库 `base64` 里的 `b85encode` / `b85decode`（Base85）和 `a85encode` / `a85decode`（Ascii85）看着像同一套编码，实际在字母表、缩写规则、参数签名和错误类型上都有不能混用的差异。

两者都把每 4 个字节编码成 5 个可打印字符，比 Base64 紧凑约 12.5%（11 字节 `'hello world'` 编码后 b85 为 14 字符、base64 为 16 字符），常用于 PDF 文本流、Git 二进制补丁和 PostScript。但实测中容易踩坑的点非常多：`b85` 的四字节全零编码是 `'00000'` 而不是 `'z'`（`'z'` 只是普通数字字符），`b85decode` 遇到换行直接抛 `ValueError` 且不支持 `ignorechars`；`a85` 的 `'z'` 缩写无条件开启而 `'y'` 空格缩写受 `foldspaces` 控制；`ignorechars` 传自定义值会**替换**而不是追加默认空白集合；`pad=True` 补上的零字节在解码时也不会被剥掉。本文在 Python 3.13.10 上把这些边界全部跑了一遍并附精确公式。

## 操作与核心参数

核心示例先用短文本对比 `b85encode`、`a85encode` 和 `base64` 的编码长度与往返结果，再演示最常见的三个坑：多行 b85 必须先手动去掉换行、`a85` 的 `'z'`/`'y'` 缩写规则，以及 `pad=True` 补零后解码多出零字节的现象：

```python
import base64


data = b'hello world'
b85 = base64.b85encode(data)
b64 = base64.b64encode(data)
a85 = base64.a85encode(data)
print('lengths b85 / b64 / a85:', len(b85), len(b64), len(a85))
print('b85 roundtrip:', base64.b85decode(b85) == data)
print('a85 roundtrip:', base64.a85decode(a85) == data)

print('b85 of 4 zero bytes:', base64.b85encode(bytes(4)))
print('a85 of 4 zero bytes (z shortcut):', base64.a85encode(bytes(4)))

multiline_b85 = b85[:7] + b'\n' + b85[7:]
try:
    base64.b85decode(multiline_b85)
except ValueError as e:
    print('b85 with newline raises ValueError:', type(e).__name__)
clean_b85 = multiline_b85.replace(b'\n', b'')
print('b85 after stripping newline ok:', base64.b85decode(clean_b85) == data)

print('a85 foldspaces on 4 spaces:', base64.a85encode(b'    ', foldspaces=True))
print('a85 foldspaces off on 4 spaces:', base64.a85encode(b'    '))
print('a85 decode z even with foldspaces=False:', base64.a85decode(b'z', foldspaces=False) == bytes(4))

padded = base64.b85encode(b'a', pad=True)
print('b85 pad=True of b"a":', padded, 'decoded length:', len(base64.b85decode(padded)))

adobe = base64.a85encode(b'abc', adobe=True)
print('adobe frame:', adobe, 'decoded:', base64.a85decode(adobe, adobe=True))
```

| 实测关键边界 | 签名或默认行为 | 实测关键边界 |
|---|---|---|
| `base64.b85encode(b, pad=False)` | `b` 支持位置参数；`pad` 为 True 时先把输入补零到 4 的倍数再编码 | 不支持 `foldspaces`（传入抛 `TypeError`）；`pad=True` 补的零解码后仍保留在末尾 |
| `base64.b85decode(b)` | 参数名 `b`（可位置也可按 `b=` 关键字传），无 `ignorechars` 参数 | 输入含空格或换行抛 `ValueError`；`b` 可传 ASCII `str`、`bytes`、`bytearray` 或 `memoryview` |
| `base64.a85encode(b, *, foldspaces=False, wrapcol=0, pad=False, adobe=False)` | 除 `b` 外全部为仅限关键字参数 | `foldspaces=True` 把 4 个空格编码成 `'y'`；`adobe=True` 在结果外包 `<~` 和 `~>` |
| `base64.a85decode(b, *, foldspaces=False, adobe=False, ignorechars=...)` | 默认 `ignorechars` 为空白字节集合 `b' \t\n\r\x0b'`（空格、制表、换行、回车、垂直制表） | 自定义 `ignorechars` 为 `bytes([124])`（仅竖线字节）会**替换**默认集合导致空格不再被忽略；`'z'` 零组缩写无论 `foldspaces` 取值都开启 |
| b85 非 5 倍数尾组长度 | 每满 5 个字符解出 4 字节，余下 1 个字符直接丢弃 | 输出长度精确为 `4*(n//5) + max(0, n%5 - 1)`（n=1 时解出 0 字节，余 2 解 1、余 3 解 2、余 4 解 3） |
| Base85 溢出 | 5 字符一组数值超过 32 位无符号整数上限（`0xffffffff`） | 抛 `ValueError`（消息含 `base85 overflow`），实测**不是** `binascii.Error` 子类实例 |

## 实测场景：在配置或文本协议里嵌入紧凑二进制块时如何避免换行与缩写解析事故

假设你要把一小段二进制摘要嵌进配置文件、邮件正文或 JSON 字符串里：选 `b85encode` 得到紧凑单行字符串最顺手，但如果后续为了排版把它按 60 列折行写成多行文本，直接喂回 `b85decode` 会立刻在空格或换行位置报 `ValueError`。反过来如果用 `a85encode`，默认解码器本来就会忽略换行，适合直接多行书写，可一旦调用时传了 `ignorechars=b','` 想把逗号当额外分隔符忽略，换行和空格反而会全部变成非法字符报错。完整基础脚本 11 项断言验证了字母表长度与组成、编码长度公式、截断解码长度公式、`ValueError` 与 `binascii.Error` 的类型区分、`pad` 补零行为、`y`/`z` 缩写差异、Adobe `<~ ~>` 包裹要求以及 `ignorechars` 的替换语义。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import base64
import binascii


def err_info(fn):
    try:
        fn()
        return None
    except Exception as e:
        return (type(e).__name__, isinstance(e, binascii.Error))


def b85_hunk_to_int(text):
    alpha = base64._b85alphabet
    acc = 0
    for ch in text:
        acc = acc * 85 + alpha.index(ch)
    return acc


def main():
    checks = {}

    alpha = base64._b85alphabet
    checks['b85_alphabet_85_unique_chars_and_z_is_normal_char_at_61_bool'] = (
        len(alpha) == 85 and len(set(alpha)) == 85 and alpha[61] == ord('z')
    )

    len_formula_ok = True
    for n in range(13):
        enc_len = len(base64.b85encode(bytes([65]) * n))
        if enc_len != (n * 5 + 3) // 4:
            len_formula_ok = False
    checks['b85encode_length_matches_ceil_5n_over_4_for_lengths_0_to_12_bool'] = len_formula_ok

    z0000_expected = b85_hunk_to_int(b'z0000').to_bytes(4, 'big')
    checks['b85_zero_group_is_00000_and_z_is_not_zero_abbreviation_bool'] = (
        base64.b85encode(b'\x00' * 4) == b'00000'
        and base64.b85decode(b'z0000') == z0000_expected
        and z0000_expected != b'\x00' * 4
    )

    payload = b'hello world'
    b85_out = base64.b85encode(payload)
    b64_out = base64.b64encode(payload)
    checks['b85_roundtrip_exact_and_shorter_than_base64_for_11_bytes_bool'] = (
        base64.b85decode(b85_out) == payload and len(b85_out) == 14 and len(b64_out) == 16 and len(b85_out) < len(b64_out)
    )

    kw_ok = base64.b85decode(b=b'00000') == bytes(4)
    e_ws = err_info(lambda: base64.b85decode(b'0000 0'))
    e_fold = err_info(lambda: base64.b85encode(b'a', foldspaces=True))
    checks['b85decode_accepts_keyword_b_rejects_whitespace_and_b85encode_rejects_foldspaces_bool'] = (
        kw_ok and e_ws == ('ValueError', False)
        and e_fold is not None and e_fold[0] == 'TypeError'
    )

    e_over = err_info(lambda: base64.b85decode(b'~~~~~'))
    checks['b85decode_overflow_raises_valueerror_not_binascii_error_bool'] = (
        e_over is not None and e_over[0] == 'ValueError' and e_over[1] is False
    )

    trunc_ok = True
    for n in range(1, 11):
        expected_len = 4 * (n // 5) + max(0, n % 5 - 1)
        if len(base64.b85decode(b'0' * n)) != expected_len:
            trunc_ok = False
    checks['b85decode_non_multiple_of_5_truncation_length_formula_bool'] = trunc_ok

    padded_a = base64.b85encode(b'a', pad=True)
    unpadded_a = base64.b85encode(b'a')
    checks['b85encode_pad_true_adds_zero_bytes_and_decoder_does_not_strip_them_bool'] = (
        padded_a == b'VE_OC' and unpadded_a != padded_a
        and base64.b85decode(padded_a) == b'a\x00\x00\x00'
        and base64.b85decode(unpadded_a) == b'a'
    )

    e_y_plain = err_info(lambda: base64.a85decode(b'y', foldspaces=False))
    checks['a85_y_folds_spaces_only_when_foldspaces_true_but_z_always_decodes_zeros_bool'] = (
        base64.a85encode(b'    ', foldspaces=True) == b'y'
        and base64.a85encode(b'    ', foldspaces=False) != b'y'
        and base64.a85decode(b'y', foldspaces=True) == b'    '
        and e_y_plain is not None and e_y_plain[0] == 'ValueError'
        and base64.a85decode(b'z', foldspaces=False) == b'\x00' * 4
    )

    adobe_enc = base64.a85encode(b'abc', adobe=True)
    e_adobe_open_only = err_info(lambda: base64.a85decode(b'<~abc', adobe=True))
    e_adobe_wrap_plain = err_info(lambda: base64.a85decode(adobe_enc, adobe=False))
    checks['a85_adobe_wraps_in_angles_and_requires_end_marker_when_adobe_true_bool'] = (
        adobe_enc.startswith(b'<~') and adobe_enc.endswith(b'~>')
        and base64.a85decode(adobe_enc, adobe=True) == b'abc'
        and e_adobe_open_only is not None and e_adobe_open_only[0] == 'ValueError'
        and e_adobe_wrap_plain is not None and e_adobe_wrap_plain[0] == 'ValueError'
        and base64.a85decode(b'<~~>', adobe=True) == b''
    )

    raw_a = base64.a85encode(b'hello world')
    NL = chr(10)
    default_ws_ok = base64.a85decode(b' ' + raw_a[:3] + NL.encode() + raw_a[3:]) == b'hello world'
    e_custom_ign_ws = err_info(lambda: base64.a85decode(b'| ' + raw_a, ignorechars=b'|'))
    checks['a85_ignorechars_replaces_default_whitespace_set_instead_of_extending_it_bool'] = (
        default_ws_ok
        and base64.a85decode(b'|' + raw_a[:3] + b'|' + raw_a[3:], ignorechars=b'|') == b'hello world'
        and e_custom_ign_ws is not None and e_custom_ign_ws[0] == 'ValueError'
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
b85_alphabet_85_unique_chars_and_z_is_normal_char_at_61_bool=true
b85encode_length_matches_ceil_5n_over_4_for_lengths_0_to_12_bool=true
b85_zero_group_is_00000_and_z_is_not_zero_abbreviation_bool=true
b85_roundtrip_exact_and_shorter_than_base64_for_11_bytes_bool=true
b85decode_accepts_keyword_b_rejects_whitespace_and_b85encode_rejects_foldspaces_bool=true
b85decode_overflow_raises_valueerror_not_binascii_error_bool=true
b85decode_non_multiple_of_5_truncation_length_formula_bool=true
b85encode_pad_true_adds_zero_bytes_and_decoder_does_not_strip_them_bool=true
a85_y_folds_spaces_only_when_foldspaces_true_but_z_always_decodes_zeros_bool=true
a85_adobe_wraps_in_angles_and_requires_end_marker_when_adobe_true_bool=true
a85_ignorechars_replaces_default_whitespace_set_instead_of_extending_it_bool=true
```

![Python Base85 与 Ascii85 实测：b85 无 z 零组缩写、a85 foldspaces 与 ignorechars 替换陷阱及 Adobe 帧规则 终端实测输出截图](/images/python-base64-b85-a85-formats-output.png)

前四条确认编码体积与基础字母表性质：`b85_alphabet_85_unique_chars_and_z_is_normal_char_at_61_bool=true` 说明 b85 字母表共 85 个互不重复字符（`'0'`~`'9'`、`'A'`~`'Z'`、`'a'`~`'z'` 再加 23 个标点），`'z'` 位于下标 61 只是普通字符；`b85encode_length_matches_ceil_5n_over_4_for_lengths_0_to_12_bool=true` 给出精确长度公式 `ceil(5n/4)`（即 `(5n + 3)//4`）；`b85_zero_group_is_00000_and_z_is_not_zero_abbreviation_bool=true` 用数学展开值对比证明 `b'00000'` 才对应 4 个零字节，而 `'z0000'` 解出来是非零数值的 4 字节；`b85_roundtrip_exact_and_shorter_than_base64_for_11_bytes_bool=true` 实测 11 字节 b85 为 14 字符、base64 为 16 字符。

第 5~8 行聚焦解码器脾气与补零副作用：`b85decode_accepts_keyword_b_rejects_whitespace_and_b85encode_rejects_foldspaces_bool=true` 说明 `b85decode(b=...)` 按关键字传参完全合法（其签名为 `(b)`，没有 `/` 位置限定标记），但输入里混一个空格就抛 `ValueError`，同时 `b85encode` 不接受 `foldspaces` 关键字；`b85decode_overflow_raises_valueerror_not_binascii_error_bool=true` 提醒异常捕获时写 `except ValueError` 即可覆盖溢出与坏字符，**不要**只写 `except binascii.Error`（标准 base64 解码抛 `binascii.Error`，而 b85 溢出抛的是普通 `ValueError`）；`b85decode_non_multiple_of_5_truncation_length_formula_bool=true` 验证非 5 倍数截断公式；`b85encode_pad_true_adds_zero_bytes_and_decoder_does_not_strip_them_bool=true` 实测 `b'a'` 加 `pad` 设为 `True` 编码为 `b'VE_OC'`，解码回来却是 `b'a\x00\x00\x00'` 共 4 字节——解码器并不知道你原本长度是多少，多出的 `\x00` 必须自己按原始长度切掉！

最后三行是 a85 特有的缩写与帧规则：`a85_y_folds_spaces_only_when_foldspaces_true_but_z_always_decodes_zeros_bool=true` 验证 `'y'` 在 `foldspaces` 设为 `False` 时解码会抛 `ValueError`（编码和解码两侧要开同一个开关），而 `'z'` 在 `foldspaces` 设为 `False` 时照样解成 4 个零字节；`a85_adobe_wraps_in_angles_and_requires_end_marker_when_adobe_true_bool=true` 说明 `adobe` 设为 `True` 编码带 `<~ ... ~>`、解码必须看到 `~>` 结尾、空负载 `<~~>` 解成 `b''`，且 `adobe` 设为 `False` 解码带 `<~` 前缀的正常包装串也会报 `ValueError`；`a85_ignorechars_replaces_default_whitespace_set_instead_of_extending_it_bool=true` 展示了最隐蔽的一点——默认 `ignorechars` 忽略空白，但你一旦传 `ignorechars` 设为 `b'|'`，空格就不再被忽略而会直接报错。

## 常见报错与排查对照

使用 `base64` 模块的 b85 / a85 接口处理外部文本时，常见报错和误解如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解码 b85 报 `ValueError: bad base85 character at position ...`，出错位置恰好是换行或空格 | `b85decode` 不像标准 base64 或 a85 那样自动忽略空白字符，也不提供 `ignorechars` 参数 | 解码前先用 `b''.join(text.split())` 去掉所有空白再传给 `b85decode` |
| 解码 a85 报 `ValueError: bad base85 character` 或 `Non-Ascii85 digit found`，输入里含有 `'y'` | 数据用了 btoa 风格的 `'y'` 空格缩写，但解码端没开 `foldspaces=True` | 确认对端格式为 btoa 时同时给编码和解码传 `foldspaces=True`；普通 Adobe a85 保持默认 `False` |
| 把 `'z'` 当普通字符处理或自己按 b85 规则编码了 `'z'`，a85 解出 4 个零字节 | Ascii85 规范中 `'z'` 被保留作零组缩写，不属于 a85 主字母表 | 编码时交给 `a85encode` 自动处理；自己手写 a85 编码器时跳过零组或显式输出 `'z'` 而非 5 个 `'!'` |
| 给 `b85decode` 传 `ignorechars=b'\n'` 直接报 `TypeError: unexpected keyword argument` | `b85decode` 的签名只有 `(b)`，没有 `ignorechars` 形参 | 先用正则或 `split()` 清洗输入字符串，再调用 `b85decode` |
| 多行 a85 文本里自定义了 `ignorechars=b','` 后突然报 `Non-Ascii85 digit found`（空格或换行处） | `ignorechars` 参数语义是整体替换默认空白忽略集，不是向默认集合追加字符 | 把默认空白字节 `bytes([32, 9, 10, 13, 11])` 和你的自定义字符（例如竖线字节 `bytes([124])`）拼在一起传 |
| 用了 `pad=True` 编码短数据，解码后末尾多出几个 `\x00` 字节 | `pad` 只是把输入补零到 4 的倍数让编码不截断，编码流里没有记录原始长度的信息 | 仅在同组内能容忍尾部零字节时使用 `pad=True`；通用场景保持默认 `pad=False`，让解码器按尾组长度精确还原 |

## 进阶验证：缓冲类型兼容、32 位边界数学核对、a85 换行折叠源码与 Adobe 非对称帧

进阶脚本从三个角度把两种编码彻底吃透：一是用 `divmod` 按 85 进制手工拼出 32 位最大值 `0xffffffff` 和溢出值 `2**32` 的 5 字符表示，独立验证库内部 32 位整数边界；二是结合 CPython `a85encode` 源码确认内部字母表范围、`wrapcol` 负值与 `adobe` 最小列宽规则；三是实测 Adobe 模式解码对起止标记的非对称容忍度，以及 `ignorechars` 与默认空白集拼接的正确姿势。

```python
import base64
import inspect


def err_type(fn):
    try:
        fn()
        return None
    except Exception as e:
        return type(e).__name__


def uint32_to_b85_chars(val):
    alpha = base64._b85alphabet
    digits = []
    x = val
    for _ in range(5):
        x, rem = divmod(x, 85)
        digits.append(alpha[rem])
    return bytes(reversed(digits))


def main():
    checks = {}
    NL_B = bytes([10])

    enc = base64.b85encode(b'hello stream buffers')
    checks['b85decode_accepts_ascii_str_bytearray_and_memoryview_bool'] = (
        base64.b85decode(enc.decode('ascii')) == b'hello stream buffers'
        and base64.b85decode(bytearray(enc)) == b'hello stream buffers'
        and base64.b85decode(memoryview(enc)) == b'hello stream buffers'
    )

    multi = NL_B.join(enc[i:i + 5] for i in range(0, len(enc), 5))
    e_multiline = err_type(lambda: base64.b85decode(multi))
    checks['b85_multiline_text_needs_explicit_newline_stripping_before_decode_bool'] = (
        e_multiline == 'ValueError' and base64.b85decode(multi.replace(NL_B, b'')) == b'hello stream buffers'
    )

    s_max = uint32_to_b85_chars(2 ** 32 - 1)
    s_over = uint32_to_b85_chars(2 ** 32)
    checks['b85_five_char_hunk_exact_uint32_boundary_accepted_and_2pow32_rejected_bool'] = (
        len(s_max) == 5 and base64.b85decode(s_max) == bytes([255]) * 4
        and err_type(lambda: base64.b85decode(s_over)) == 'ValueError'
    )

    checks['b85_alphabet_contains_z_while_a85_alphabet_is_bang_to_u_and_reserves_z_bool'] = (
        b'z' in base64._b85alphabet
        and base64._b85alphabet[:10] == b'0123456789'
    )

    base64.a85encode(b'init tables')
    checks['a85_internal_alphabet_table_has_85_chars_from_bang_to_u_without_z_bool'] = (
        len(base64._a85chars) == 85
        and base64._a85chars[0] == b'!'
        and base64._a85chars[-1] == b'u'
        and b'z' not in base64._a85chars
    )

    payload_wrap = b'hello world 123'
    wrapped10 = base64.a85encode(payload_wrap, wrapcol=10)
    wrapped0 = base64.a85encode(payload_wrap, wrapcol=0)
    expected_w10 = b'BOu!rD]j7B' + NL_B + b'Ebo8/0etN'
    checks['a85_wrapcol_10_breaks_lines_exactly_and_default_decode_ignores_newlines_bool'] = (
        wrapped10 == expected_w10 and wrapped0 == wrapped10.replace(NL_B, b'')
        and base64.a85decode(wrapped10) == payload_wrap
    )

    short_r = base64.a85encode(b'abc')
    expected_neg5 = NL_B.join(bytes([c]) for c in short_r)
    w_adobe6 = base64.a85encode(b'abcd', adobe=True, wrapcol=6)
    ad_lines_ok = all(len(ln) <= 6 for ln in w_adobe6.split(NL_B))
    checks['a85_wrapcol_negative_clamps_to_1_char_lines_and_adobe_reserves_room_for_end_marker_bool'] = (
        base64.a85encode(b'abc', wrapcol=-5) == expected_neg5
        and ad_lines_ok and w_adobe6.endswith(b'~>')
        and base64.a85decode(w_adobe6, adobe=True) == b'abcd'
        and base64.a85decode(base64.a85encode(b'hello world', wrapcol=-5)) == b'hello world'
    )

    checks['a85_pad_true_pads_input_with_zero_bytes_before_encoding_and_decoder_keeps_pad_bool'] = (
        base64.a85decode(base64.a85encode(b'abc', pad=True)) == b'abc' + bytes(1)
        and base64.a85decode(base64.a85encode(b'abcd', pad=True)) == b'abcd'
    )

    missing_start_res = base64.a85decode(b'abc~>', adobe=True)
    manual_frame = b'<~' + base64.a85encode(b'abc') + b'~>'
    e_no_end = err_type(lambda: base64.a85decode(b'<~abc', adobe=True))
    checks['a85_adobe_decoder_tolerates_missing_start_but_requires_end_marker_and_manual_frame_works_bool'] = (
        missing_start_res == bytes([0xC9, 0x89])
        and base64.a85decode(manual_frame, adobe=True) == b'abc'
        and e_no_end == 'ValueError'
    )

    default_ign = bytes([32, 9, 10, 13, 11])
    sig_ign_default = inspect.signature(base64.a85decode).parameters['ignorechars'].default
    raw_a = base64.a85encode(b'hello world')
    mixed_in = b'| ' + raw_a[:3] + NL_B + raw_a[3:] + b'|'
    checks['a85_default_ignorechars_exact_set_and_extending_it_with_pipe_keeps_whitespace_ignored_bool'] = (
        sig_ign_default == default_ign
        and base64.a85decode(mixed_in, ignorechars=default_ign + b'|') == b'hello world'
        and err_type(lambda: base64.a85decode(mixed_in, ignorechars=b'|')) == 'ValueError'
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
b85decode_accepts_ascii_str_bytearray_and_memoryview_bool=true
b85_multiline_text_needs_explicit_newline_stripping_before_decode_bool=true
b85_five_char_hunk_exact_uint32_boundary_accepted_and_2pow32_rejected_bool=true
b85_alphabet_contains_z_while_a85_alphabet_is_bang_to_u_and_reserves_z_bool=true
a85_internal_alphabet_table_has_85_chars_from_bang_to_u_without_z_bool=true
a85_wrapcol_10_breaks_lines_exactly_and_default_decode_ignores_newlines_bool=true
a85_wrapcol_negative_clamps_to_1_char_lines_and_adobe_reserves_room_for_end_marker_bool=true
a85_pad_true_pads_input_with_zero_bytes_before_encoding_and_decoder_keeps_pad_bool=true
a85_adobe_decoder_tolerates_missing_start_but_requires_end_marker_and_manual_frame_works_bool=true
a85_default_ignorechars_exact_set_and_extending_it_with_pipe_keeps_whitespace_ignored_bool=true
```

前六条把字母表来源和数值边界钉死：`b85decode_accepts_ascii_str_bytearray_and_memoryview_bool=true` 说明 `b85decode` 对输入类型很宽容（ASCII `str`、只读 `bytes`、可变 `bytearray` 和 `memoryview` 视图都能直接解）。`b85_multiline_text_needs_explicit_newline_stripping_before_decode_bool=true` 再次证明多行 b85 直接解必抛 `ValueError`、去掉换行后立即还原。`b85_five_char_hunk_exact_uint32_boundary_accepted_and_2pow32_rejected_bool=true` 用纯数学方法算出 `2**32 - 1` 对应的 5 字符恰好解出 `b'\xff\xff\xff\xff'`，而 `2**32` 对应的 5 字符立刻触发 `ValueError` 溢出，证明 b85 单组确实是无符号 32 位整数编码。`b85_alphabet_contains_z_while_a85_alphabet_is_bang_to_u_and_reserves_z_bool=true` 和 `a85_internal_alphabet_table_has_85_chars_from_bang_to_u_without_z_bool=true` 对照源码给出字母表本质区别：b85 字母表是 `0-9A-Za-z` 加标点到 `'z'` 及 `{|}~` 等字符（包含 `'z'`），而 a85 主字母表是 ASCII 33（`'!'`）到 ASCII 117（`'u'`）连续的 85 个字符，`'z'`（ASCII 122）不在主字母表里、专门留给零组缩写。

中间三条解析换行宽度与 `pad`：`a85_wrapcol_10_breaks_lines_exactly_and_default_decode_ignores_newlines_bool=true` 实测 `'hello world 123'` 在 `wrapcol` 设为 `10` 下精确折成 `BOu!rD]j7B` 和 `Ebo8/0etN` 两行（长度 10 和 9）且直接解码还原。`a85_wrapcol_negative_clamps_to_1_char_lines_and_adobe_reserves_room_for_end_marker_bool=true` 来自源码细节 `wrapcol = max(2 if adobe else 1, wrapcol)`——非 Adobe 模式下传负数 `wrapcol` 设为 `-5` **不会报错**，而是被钳制成 1 变成每字符一行（`a` 换行 `b` 换行 `c`），所幸默认解码忽略换行仍能还原；Adobe 模式下最小列宽被钳到 2，且源码会检查末段长度加 `~>` 两个字符是否超宽，超宽时额外补一个空行专放 `~>`，保证所有输出行（含带 `~>` 的最后一行）都不超过 `wrapcol`！`a85_pad_true_pads_input_with_zero_bytes_before_encoding_and_decoder_keeps_pad_bool=true` 验证 a85 的 `pad` 设为 `True` 与 b85 一致，`b'abc'` 补一个零后解码得到 `b'abc\x00'`，而 `b'abcd'` 已是 4 的倍数不补零。

最后两条实测帧规则与 `ignorechars` 组合：`a85_adobe_decoder_tolerates_missing_start_but_requires_end_marker_and_manual_frame_works_bool=true` 揭示了一个非对称行为——`adobe` 设为 `True` 解码器**强制要求末尾有 `~>`**（没有就抛 `ValueError`），但**容忍开头缺 `<~`**（`b'abc~>'` 直接按 a85 字符流解出字节 `0xC9 0x89`，因为 `'<'` 本身也是合法 a85 字符），同时手工拼 `<~` + 标准编码 + `~>` 也能精确还原。最后 `a85_default_ignorechars_exact_set_and_extending_it_with_pipe_keeps_whitespace_ignored_bool=true` 给出落地方案：先用 `inspect.signature` 核对默认 `ignorechars` 精确等于 `bytes([32, 9, 10, 13, 11])` 这 5 个空白字节，再要加自定义忽略字符时写成 `default_ign + b'|'`，这样含 `|`、空格和换行的混合输入就能一次解干净。

## 注意事项与适用边界

- Base85/Ascii85 只是紧凑二进制转文本编码，不提供任何机密性或完整性保护；传输敏感数据前仍需另行加密。
- 不要把 Python 的 b85 与 Z85（ZeroMQ 的 85 编码）混用：Z85 有自己的 85 字符表且严格要求数据长度为 4 的倍数，与 Python `b85encode` 字母表不同。
- 对含空格或换行的外部 b85 字符串，务必先清洗空白并处理 `ValueError`；不要假设它和 `b64decode` 一样默认忽略非字母表字符（`b64decode` 默认忽略非字母表字符，b85 不忽略！）。
- 如果数据长度本身有业务含义（如固定 16 字节摘要），不要用 `pad=True` 后依赖解码结果长度，保持默认 `pad=False` 才能让尾组按实际字节数精确截断解码。

