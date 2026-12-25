---
title: Python csv 方言与引号规则实测：Windows newline 双回车、QUOTE_STRINGS/NOTNULL、DictReader 多余列与
  BOM 列名
slug: python-csv-dialect-quoting-rules
summary: 实测 csv 引号模式、换行符 newline 参数、自定义方言与 DictReader/Writer 边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-23'
publishedAt: '2026-10-23'
tags:
- python
- csv
- dialect
- 数据处理
- excel
---

Python 标准库 `csv` 模块看起来只是按逗号切分字符串，但在 Windows 上写文件不加 `newline=''` 会产生 `\r\r\n` 双回车、默认 `QUOTE_NONNUMERIC` 会把未加引号的数字读成 `float`、`DictReader` 遇到多出来的列会塞进键为 `None` 的列表里。

很多「读 Excel 导出的 CSV 列名对不上」「Python 写的 CSV 用 Excel 打开行距翻倍」「None 存进去读出来变空字符串」的问题，根因都不在数据本身，而在 `csv` 默认的 `excel` 方言参数与操作系统文本换行转换叠加的副作用。Python 3.12 起还新增了 `QUOTE_STRINGS` 和 `QUOTE_NOTNULL` 两种引号模式（Python 3.13 完整内置），进一步改变了数字和空值在读写两侧的往返语义。本文在 Windows + Python 3.13.10 上直接检查真实文件原始字节与读回值的精确类型，把方言、引号、换行、BOM 和字典读写器的细节一次测透。

## 操作与核心参数

核心代码对比三件事：Windows 下 `open(..., newline='')` 与省略 `newline=''` 写出的原始字节差异、`None` 和数字在不同 `quoting` 模式下的真实往返结果，以及 `QUOTE_NONE` 不配 `escapechar` 时的报错行为：

```python
import csv
import io
import tempfile
from pathlib import Path

with tempfile.TemporaryDirectory() as td:
    bad_p = Path(td) / 'bad.csv'
    good_p = Path(td) / 'good.csv'
    with open(bad_p, 'w', encoding='utf-8') as f:
        csv.writer(f).writerow(['a', 'b'])
    with open(good_p, 'w', encoding='utf-8', newline='') as f:
        csv.writer(f).writerow(['a', 'b'])
    print('open without newline= bytes:', bad_p.read_bytes())
    print('open with newline= bytes:', good_p.read_bytes())

buf = io.StringIO(newline='')
csv.writer(buf).writerow(['x,y', 'say "hi"', None])
print('minimal writer output repr:', repr(buf.getvalue()))
print('minimal reader back:', list(csv.reader(io.StringIO(buf.getvalue(), newline=''))))

buf_nn = io.StringIO(newline='')
csv.writer(buf_nn, quoting=csv.QUOTE_NONNUMERIC).writerow(['count', 3, 4.5])
row_nn = list(csv.reader(io.StringIO(buf_nn.getvalue()), quoting=csv.QUOTE_NONNUMERIC))[0]
print('NONNUMERIC write repr:', repr(buf_nn.getvalue()))
print('NONNUMERIC read values/types:', row_nn, [type(v).__name__ for v in row_nn])

try:
    csv.writer(io.StringIO(), quoting=csv.QUOTE_NONE).writerow(['a,b'])
except csv.Error as e:
    print('QUOTE_NONE no escapechar:', type(e).__name__)

buf_esc = io.StringIO(newline='')
csv.writer(buf_esc, quoting=csv.QUOTE_NONE, escapechar=chr(92)).writerow(['a,b'])
print('QUOTE_NONE with escapechar repr:', repr(buf_esc.getvalue()))
```

| 实测读写表现 | 取值或默认值 | 实测读写表现 |
|---|---|---|
| `quoting=csv.QUOTE_MINIMAL` | 默认模式（0）：只在字段含分隔符、引号或换行符时加引号 | 内部双引号写成两个连续双引号；`None` 被写成空字段，读回变成 `''` 而非 `None` |
| `quoting=csv.QUOTE_ALL` | 所有字段一律加引号（1） | 数字 `1` 也写成 `"1"`；`None` 写成 `""`；用默认 `QUOTE_MINIMAL` 读回时全部元素都是 `str` |
| `quoting=csv.QUOTE_NONNUMERIC` | 非数字字段加引号，数字字段不加引号（2） | 读取端同样设 `QUOTE_NONNUMERIC` 时，**所有未加引号字段都会尝试转成 `float`**（整数 `1` 也变成 `1.0`） |
| `quoting=csv.QUOTE_STRINGS`（Python 3.12+） | 仅字符串加引号（值 4） | 写 `['s', 1, None]` 得到 `"s",1,`；读回时未加引号数字转 `float`，**未加引号的空字段直接读成 `None`**，未加引号的非数字字符串抛 `ValueError` |
| `quoting=csv.QUOTE_NOTNULL`（Python 3.12+） | 除 `None` 外全部加引号，`None` 不加引号写成空字段（值 5） | 读回时未加引号的空字段精确还原为 `None`，而加引号的 `"1"` 保持字符串 `'1'` 不转数字 |
| `quoting=csv.QUOTE_NONE` | 从不给字段加引号（3） | 遇到分隔符且未设 `escapechar` 立即抛 `csv.Error`（消息 `need to escape, but no escapechar set`）；设了 `escapechar` 则在分隔符前插转义符 |
| `lineterminator`（默认 `'\r\n'`） | 行结束符由方言决定（`excel` 和 `excel-tab` 都是 `\r\n`） | 不受平台影响始终写 `\r\n` 字符串；若文件用文本默认换行打开，Windows 会把 `\n` 再翻成 `\r\n` 变成 `\r\r\n` |
| `skipinitialspace`（默认 `False`） | 是否跳过紧随分隔符后的空格 | 默认 `False` 保留字段前导空格；设 `True` 时空格被跳过且紧跟其后的引号仍被识别为包裹引号 |

## 实测场景：生成既要给 Excel 打开又要被 Python 无损读回的数据导出文件

给业务部门交付 CSV 时最常见的两条诉求互相打架：Excel 喜欢 UTF-8 带 BOM（否则中文容易乱码）、逗号分隔、`\r\n` 换行；而 Python 后端读回时希望 `None` 不会变成空字符串、数字列不会多出浮点小数点、表头第一个字段名不带 BOM。理解了 `csv` 方言机制后就能精确组合：写文件固定 `newline=''` 防双回车；需要保留 `None` 与字符串语义的给 Python 消费的接口文件用 `QUOTE_NOTNULL`，需要所有非空值保持字符串语义的用 `QUOTE_ALL`；读外部 Excel 文件用 `encoding='utf-8-sig'` 自动去 BOM。下面的完整脚本 10 项断言在临时文件上直接验证原始字节 `\r\r\n` 与 `\r\n` 的区别、`QUOTE_ALL`/`NONNUMERIC`/`NONE` 行为、自定义 `Dialect` 子类的注册与注销、参数覆盖方言属性以及 `Sniffer` 和 `strict` 解析。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import csv
import io
import tempfile
from pathlib import Path

CRLF = chr(13) + chr(10)
LF = chr(10)
TAB = chr(9)
BS = chr(92)


def main():
    checks = {}

    buf1 = io.StringIO(newline='')
    csv.writer(buf1).writerow(['a,b', 'plain', 'say "hi"'])
    checks['default_excel_writer_uses_crlf_quotes_comma_field_and_doubles_inner_quotes_bool'] = (
        buf1.getvalue() == '"a,b",plain,"say ""hi"""' + CRLF
    )

    with tempfile.TemporaryDirectory() as td:
        p_no_nl = Path(td) / 'no_nl.csv'
        p_nl = Path(td) / 'with_nl.csv'
        with open(p_no_nl, 'w', encoding='utf-8') as f:
            csv.writer(f).writerow(['a', 'b'])
        with open(p_nl, 'w', encoding='utf-8', newline='') as f:
            csv.writer(f).writerow(['a', 'b'])
        checks['real_file_open_needs_newline_empty_to_avoid_crcrlf_bytes_bool'] = (
            p_no_nl.read_bytes() == b'a,b' + bytes([13, 13, 10])
            and p_nl.read_bytes() == b'a,b' + bytes([13, 10])
        )

    buf_all = io.StringIO(newline='')
    csv.writer(buf_all, quoting=csv.QUOTE_ALL).writerow(['a', 1, None])
    read_back_min = list(csv.reader(io.StringIO(buf_all.getvalue())))[0]
    checks['quote_all_quotes_numbers_and_none_roundtrip_turns_none_into_empty_string_bool'] = (
        buf_all.getvalue() == '"a","1",""' + CRLF and read_back_min == ['a', '1', '']
    )

    buf_nq = io.StringIO(newline='')
    csv.writer(buf_nq, quoting=csv.QUOTE_NONNUMERIC).writerow(['num', 1, 2.5])
    read_nq = list(csv.reader(io.StringIO(buf_nq.getvalue()), quoting=csv.QUOTE_NONNUMERIC))[0]
    checks['quote_nonnumeric_writes_numbers_unquoted_and_reads_unquoted_fields_as_float_bool'] = (
        buf_nq.getvalue() == '"num",1,2.5' + CRLF
        and read_nq == ['num', 1.0, 2.5]
        and [type(x) is float for x in read_nq] == [False, True, True]
    )

    none_err = None
    try:
        csv.writer(io.StringIO(), quoting=csv.QUOTE_NONE).writerow(['a,b'])
    except Exception as e:
        none_err = e
    buf_esc = io.StringIO(newline='')
    csv.writer(buf_esc, quoting=csv.QUOTE_NONE, escapechar=BS).writerow(['a,b'])
    checks['quote_none_without_escapechar_raises_csv_error_and_escapechar_prefixes_comma_bool'] = (
        isinstance(none_err, csv.Error)
        and buf_esc.getvalue() == 'a' + BS + ',b' + CRLF
    )

    checks['builtin_excel_and_excel_tab_dialect_attributes_match_spec_bool'] = (
        csv.excel.delimiter == ',' and csv.excel.quotechar == '"'
        and csv.get_dialect('excel-tab').delimiter == TAB
        and csv.get_dialect('excel-tab').lineterminator == CRLF
        and csv.get_dialect('excel').lineterminator == CRLF
    )

    class SemiDialect(csv.Dialect):
        delimiter = ';'
        quotechar = "'"
        doublequote = True
        skipinitialspace = False
        lineterminator = LF
        quoting = csv.QUOTE_MINIMAL

    name = 'devtips_semi_test_dialect'
    if name in csv.list_dialects():
        csv.unregister_dialect(name)
    csv.register_dialect(name, SemiDialect)
    try:
        buf_semi = io.StringIO(newline='')
        csv.writer(buf_semi, dialect=name).writerow(['a;b', "it's"])
        read_semi = list(csv.reader(io.StringIO(buf_semi.getvalue()), dialect=name))[0]
        ok_reg = name in csv.list_dialects()
    finally:
        csv.unregister_dialect(name)
    checks['custom_dialect_subclass_register_roundtrip_and_unregister_bool'] = (
        ok_reg and name not in csv.list_dialects()
        and buf_semi.getvalue() == "'a;b';'it''s'" + LF
        and read_semi == ['a;b', "it's"]
    )

    buf_override = io.StringIO(newline='')
    csv.writer(buf_override, dialect='excel', delimiter=';').writerow(['a', 'b'])
    checks['individual_formatting_param_overrides_named_dialect_attribute_bool'] = (
        buf_override.getvalue() == 'a;b' + CRLF
    )

    row_default_space = next(csv.reader(io.StringIO('a, b' + LF)))
    row_skip_space = next(csv.reader(io.StringIO('a, b' + LF), skipinitialspace=True))
    checks['skipinitialspace_default_false_preserves_space_and_true_strips_it_bool'] = (
        row_default_space == ['a', ' b'] and row_skip_space == ['a', 'b']
    )

    sniffed = csv.Sniffer().sniff('a' + TAB + 'b' + TAB + 'c' + LF + '1' + TAB + '2' + TAB + '3' + LF)
    strict_err = None
    try:
        list(csv.reader(io.StringIO('"a"b' + LF), strict=True))
    except Exception as e:
        strict_err = e
    checks['sniffer_detects_tab_and_strict_reader_rejects_trailing_char_after_quote_bool'] = (
        sniffed.delimiter == TAB and isinstance(strict_err, csv.Error)
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_excel_writer_uses_crlf_quotes_comma_field_and_doubles_inner_quotes_bool=true
real_file_open_needs_newline_empty_to_avoid_crcrlf_bytes_bool=true
quote_all_quotes_numbers_and_none_roundtrip_turns_none_into_empty_string_bool=true
quote_nonnumeric_writes_numbers_unquoted_and_reads_unquoted_fields_as_float_bool=true
quote_none_without_escapechar_raises_csv_error_and_escapechar_prefixes_comma_bool=true
builtin_excel_and_excel_tab_dialect_attributes_match_spec_bool=true
custom_dialect_subclass_register_roundtrip_and_unregister_bool=true
individual_formatting_param_overrides_named_dialect_attribute_bool=true
skipinitialspace_default_false_preserves_space_and_true_strips_it_bool=true
sniffer_detects_tab_and_strict_reader_rejects_trailing_char_after_quote_bool=true
```

![Python csv 方言与引号规则实测：Windows newline 双回车、QUOTE_STRINGS/NOTNULL、DictReader 多余列与 BOM 列名 终端实测输出截图](/images/python-csv-dialect-quoting-rules-output.png)

前三行用真实文件字节证明 Windows 换行陷阱：`default_excel_writer_uses_crlf_quotes_comma_field_and_doubles_inner_quotes_bool=true` 说明默认 `writer` 对 `'a,b'` 加引号、对 `'say "hi"'` 把内部引号翻倍并包引号，行尾精确是 `\r\n`。但 `real_file_open_needs_newline_empty_to_avoid_crcrlf_bytes_bool=true` 检查磁盘原始字节发现：同样 `open(p, 'w')` 写 `['a', 'b']`，**不加 `newline` 设为 `''` 得到的是 `b'a,b\r\r\n'`**（`writer` 写入 `\r\n`，文本层换行转换把 `\n` 替换成 `\r\n`，前面的 `\r` 被原样保留，变成两个 `\r` 加一个 `\n`），加上 `newline` 设为 `''` 才得到干净的 `b'a,b\r\n'`——这就是官方文档反复强调 `newline` 设为 `''` 的铁证。

第 3~5 行把三种经典引号模式看明白：`quote_all_quotes_numbers_and_none_roundtrip_turns_none_into_empty_string_bool=true` 实测 `QUOTE_ALL` 把 `['a', 1, None]` 写成 `'"a","1",""\r\n'`，用默认模式读回变成 `['a', '1', '']`——`None` 一旦写出就变成了空字符串，无法靠默认读回区分「原本是 `None`」还是「原本是空字符串」。`quote_nonnumeric_writes_numbers_unquoted_and_reads_unquoted_fields_as_float_bool=true` 显示 `QUOTE_NONNUMERIC` 写出 `'"num",1,2.5\r\n'`，读回得到 `['num', 1.0, 2.5]` 且类型精确为 `str, float, float`（`1` 变成 `1.0` 不是 `int`）。`quote_none_without_escapechar_raises_csv_error_and_escapechar_prefixes_comma_bool=true` 确认 `QUOTE_NONE` 碰到含逗号字段且没设 `escapechar` 抛 `csv.Error`，配上反斜杠 `escapechar` 后写成 `'a\,b\r\n'`。

后五行验证方言配置与解析控制：`builtin_excel_and_excel_tab_dialect_attributes_match_spec_bool=true` 确认内置 `excel` 逗号分隔而 `excel-tab` 用制表符（`chr(9)`）分隔、二者行尾都是 `\r\n`；`custom_dialect_subclass_register_roundtrip_and_unregister_bool=true` 演示自定义分号方言 `delimiter` 设为 `';'`、`quotechar` 设为 `"'"` 时 `'a;b'` 写成 `'a;b'`（外层单引号），`"it's"` 写成 `'it''s'`（内部单引号翻倍），读回精确还原，且 `unregister_dialect` 后从 `list_dialects()` 消失；`individual_formatting_param_overrides_named_dialect_attribute_bool=true` 说明同时传 `dialect` 设为 `'excel'` 和 `delimiter` 设为 `';'` 时单独参数覆盖方言自带属性，输出用 `;` 但行尾仍继承 excel 的 `\r\n`；`skipinitialspace_default_false_preserves_space_and_true_strips_it_bool=true` 验证 `'a, b'` 默认读成 `['a', ' b']` 而开 `skipinitialspace` 设为 `True` 读成 `['a', 'b']`；最后 `sniffer_detects_tab_and_strict_reader_rejects_trailing_char_after_quote_bool=true` 确认 `Sniffer` 能从样本文本嗅探出制表符分隔符，而 `strict` 设为 `True` 遇到 `"a"b` 这种闭引号后紧跟非分隔符字符的畸形行会抛 `csv.Error`（默认 `strict` 设为 `False` 则会宽松吞掉）。

## 常见报错与排查对照

处理 CSV 导入导出时最常见的六个坑及对应解法如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Windows 下生成的 CSV 每两行之间多出一个空行，或文件行尾是 `\r\r\n` | 用 `open(path, 'w')` 没传 `newline=''`，Python 文本层把 csv 写出的 `\r\n` 中的 `\n` 又转成了 `\r\n` | 永远用 `open(path, 'w', encoding='utf-8', newline='')` 打开文件传给 `csv.writer` |
| Excel 另存的 UTF-8 CSV 用 Python 读，第一列表头名变成 `'\\ufeffname'`，按 `'name'` 取列 KeyError | 文件开头有 UTF-8 BOM 字节 `EF BB BF`，用 `utf-8` 解码会把它当成普通字符 U+FEFF | 读 Excel 类 CSV 时改用 `open(path, encoding='utf-8-sig', newline='')` 自动剥掉 BOM；写纯 Python 消费文件用 `utf-8` 即可 |
| 用 `DictReader` 读列数比表头多的行，多出来的值不知道该去哪找 | 默认 `restkey=None`，多余列不会被丢弃，而是作为列表放在键为 `None` 的条目里 | 显式传 `restkey='extra'` 方便命名读取，或先用 `len(row)` 检查脏数据行；缺列值默认在 `restval`（默认 `None`） |
| 用 `QUOTE_NONNUMERIC` 读包含编号 `'00123'` 或长数字 ID 的文件，编号变成 `123.0` 或科学计数精度丢失 | `QUOTE_NONNUMERIC` 在读取时把所有未加引号字段强制 `float()` 转换 | ID、编号、电话号等按字符串处理的列不要用 `QUOTE_NONNUMERIC` 读，改用默认模式读入后按列名自行 `int`/`Decimal` 转换 |
| 自定义 `csv.Dialect` 子类后改了个类属性，后面读取行为没变或报未知方言 | 直接改已注册方言的类属性不一定影响已缓存实例，或者类名和注册名混淆 | 用 `csv.register_dialect('唯一名字', MyDialect)` 注册后传名字字符串，或直接把类对象传给 `dialect=MyDialect` 参数 |
| 字段里包含换行符，按 `reader.line_num` 给报错行定位时发现行号比记录序号大很多 | `line_num` 统计的是已经读取的**物理行数**，一个带多行文本的引号字段会消耗多个物理行 | 对外报「第几条记录」用自己维护的逻辑计数器，对回原始文本文件定位用 `line_num` |

## 进阶验证：Python 3.13 新引号模式、DictReader/Writer 边界、UTF-8 BOM 字节与字段长度限制

进阶脚本覆盖生产环境数据管道最常用的 11 个细节：内嵌换行字段往返、`doublequote=False` 配 `escapechar`、3.12+ 新增的 `QUOTE_STRINGS` 与 `QUOTE_NOTNULL` 的精确类型矩阵、`line_num` 物理行计数、`DictReader` 的 `restkey`/`restval` 默认值真相、`DictWriter` 的 `extrasaction`、方言类直接传入免注册、带 BOM 文件的编码选择，以及全局 `csv.field_size_limit` 的异常与恢复。

```python
import csv
import io
import tempfile
from pathlib import Path

CRLF = chr(13) + chr(10)
LF = chr(10)
BS = chr(92)


def main():
    checks = {}

    ml_field = 'line1' + LF + 'line2'
    buf_ml = io.StringIO(newline='')
    csv.writer(buf_ml).writerow(['plain', ml_field])
    r_ml = csv.reader(io.StringIO(buf_ml.getvalue(), newline=''))
    row_ml = next(r_ml)
    checks['quote_minimal_quotes_field_containing_newline_and_reader_restores_embedded_newline_bool'] = (
        buf_ml.getvalue() == 'plain,"line1' + LF + 'line2"' + CRLF and row_ml == ['plain', ml_field]
    )

    buf_dq = io.StringIO(newline='')
    csv.writer(buf_dq, doublequote=False, escapechar=BS).writerow(['say "hi"'])
    row_dq = list(csv.reader(io.StringIO(buf_dq.getvalue()), doublequote=False, escapechar=BS))[0]
    checks['doublequote_false_with_escapechar_escapes_quotes_and_reader_unescapes_bool'] = (
        (BS + '"') in buf_dq.getvalue() and row_dq == ['say "hi"']
    )

    buf_qs = io.StringIO(newline='')
    csv.writer(buf_qs, quoting=csv.QUOTE_STRINGS).writerow(['s', 1, 2.5, None])
    qs_row = list(csv.reader(io.StringIO(buf_qs.getvalue()), quoting=csv.QUOTE_STRINGS))[0]
    qs_bool_err = None
    try:
        list(csv.reader(io.StringIO('True' + CRLF), quoting=csv.QUOTE_STRINGS))
    except Exception as e:
        qs_bool_err = e
    checks['quote_strings_writes_only_strings_quoted_and_reads_numbers_to_float_and_empty_to_none_bool'] = (
        csv.QUOTE_STRINGS == 4 and buf_qs.getvalue() == '"s",1,2.5,' + CRLF
        and qs_row == ['s', 1.0, 2.5, None]
        and [type(x).__name__ for x in qs_row] == ['str', 'float', 'float', 'NoneType']
        and isinstance(qs_bool_err, ValueError)
    )

    buf_qn = io.StringIO(newline='')
    csv.writer(buf_qn, quoting=csv.QUOTE_NOTNULL).writerow(['s', 1, None, 3.5])
    qn_row = list(csv.reader(io.StringIO(buf_qn.getvalue()), quoting=csv.QUOTE_NOTNULL))[0]
    checks['quote_notnull_quotes_everything_except_none_and_keeps_quoted_numbers_as_strings_bool'] = (
        csv.QUOTE_NOTNULL == 5 and buf_qn.getvalue() == '"s","1",,"3.5"' + CRLF
        and qn_row == ['s', '1', None, '3.5']
        and [type(x).__name__ for x in qn_row] == ['str', 'str', 'NoneType', 'str']
    )

    text_ml = 'a,"x' + LF + 'y"' + CRLF + 'b,2' + CRLF
    r_phys = csv.reader(io.StringIO(text_ml, newline=''))
    next(r_phys)
    ln_after_first = r_phys.line_num
    next(r_phys)
    ln_after_second = r_phys.line_num
    checks['reader_line_num_counts_physical_lines_not_logical_record_count_bool'] = (
        ln_after_first == 2 and ln_after_second == 3
    )

    dr_default = list(csv.DictReader(io.StringIO('1,2,3' + LF + '9' + LF), fieldnames=['a', 'b']))
    dr_custom = list(csv.DictReader(
        io.StringIO('1,2,3' + LF + '9' + LF), fieldnames=['a', 'b'], restkey='extra', restval='MISS'
    ))
    checks['dictreader_extra_columns_collected_under_none_restkey_by_default_and_custom_keys_work_bool'] = (
        dr_default == [{'a': '1', 'b': '2', None: ['3']}, {'a': '9', 'b': None}]
        and dr_custom == [{'a': '1', 'b': '2', 'extra': ['3']}, {'a': '9', 'b': 'MISS'}]
    )

    dw_err = None
    try:
        csv.DictWriter(io.StringIO(), fieldnames=['a', 'b']).writerow({'a': '1', 'b': '2', 'c': '3'})
    except Exception as e:
        dw_err = e
    buf_dw = io.StringIO(newline='')
    dw_ig = csv.DictWriter(buf_dw, fieldnames=['a', 'b'], extrasaction='ignore')
    dw_ig.writeheader()
    dw_ig.writerow({'a': '1', 'b': '2', 'c': '3'})
    checks['dictwriter_extrasaction_raise_default_vs_ignore_and_writeheader_bool'] = (
        isinstance(dw_err, ValueError) and buf_dw.getvalue() == 'a,b' + CRLF + '1,2' + CRLF
    )

    row_sp_q = next(csv.reader(io.StringIO('a, "b,c"' + LF), skipinitialspace=True))
    checks['skipinitialspace_true_still_recognizes_quote_after_skipped_space_bool'] = (
        row_sp_q == ['a', 'b,c']
    )

    class SemiDirect(csv.Dialect):
        delimiter = ';'
        quotechar = "'"
        doublequote = True
        skipinitialspace = False
        lineterminator = LF
        quoting = csv.QUOTE_MINIMAL

    row_direct = next(csv.reader(io.StringIO('x;y' + LF), dialect=SemiDirect))
    checks['dialect_subclass_can_be_passed_directly_without_registering_globally_bool'] = (
        row_direct == ['x', 'y'] and 'SemiDirect' not in csv.list_dialects()
    )

    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 'bom.csv'
        p.write_bytes(bytes([239, 187, 191]) + b'name,age' + bytes([13, 10]) + b'Alice,30' + bytes([13, 10]))
        with open(p, encoding='utf-8', newline='') as f:
            h_utf8 = next(csv.reader(f))
        with open(p, encoding='utf-8-sig', newline='') as f:
            h_sig = next(csv.reader(f))
        checks['utf8_file_with_bom_needs_utf_8_sig_encoding_to_avoid_bom_in_first_header_bool'] = (
            h_utf8[0] == chr(0xFEFF) + 'name' and h_sig == ['name', 'age']
        )

    old_lim = csv.field_size_limit()
    lim_err = None
    try:
        csv.field_size_limit(10)
        list(csv.reader(io.StringIO('12345678901' + LF)))
    except Exception as e:
        lim_err = e
    finally:
        csv.field_size_limit(old_lim)
    checks['field_size_limit_enforced_as_csv_error_and_restored_in_finally_bool'] = (
        isinstance(old_lim, int) and old_lim > 0 and isinstance(lim_err, csv.Error)
        and csv.field_size_limit() == old_lim
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
quote_minimal_quotes_field_containing_newline_and_reader_restores_embedded_newline_bool=true
doublequote_false_with_escapechar_escapes_quotes_and_reader_unescapes_bool=true
quote_strings_writes_only_strings_quoted_and_reads_numbers_to_float_and_empty_to_none_bool=true
quote_notnull_quotes_everything_except_none_and_keeps_quoted_numbers_as_strings_bool=true
reader_line_num_counts_physical_lines_not_logical_record_count_bool=true
dictreader_extra_columns_collected_under_none_restkey_by_default_and_custom_keys_work_bool=true
dictwriter_extrasaction_raise_default_vs_ignore_and_writeheader_bool=true
skipinitialspace_true_still_recognizes_quote_after_skipped_space_bool=true
dialect_subclass_can_be_passed_directly_without_registering_globally_bool=true
utf8_file_with_bom_needs_utf_8_sig_encoding_to_avoid_bom_in_first_header_bool=true
field_size_limit_enforced_as_csv_error_and_restored_in_finally_bool=true
```

前五条把引号语义和行号规则说透：`quote_minimal_quotes_field_containing_newline_and_reader_restores_embedded_newline_bool=true` 验证默认模式下含 `\n` 的字段会被引号包住（引号内换行不会被当成分行符），`csv.reader` 能把它完整还原成含 `\n` 的单字段（读取流同样要以 `newline` 设为 `''` 语义交给 `csv`）。`doublequote_false_with_escapechar_escapes_quotes_and_reader_unescapes_bool=true` 展示 `doublequote` 设为 `False` 时不再把引号翻倍，而是在引号前插 `escapechar`（反斜杠），读写两侧传相同参数就能精确往返。`quote_strings_writes_only_strings_quoted_and_reads_numbers_to_float_and_empty_to_none_bool=true` 与 `quote_notnull_quotes_everything_except_none_and_keeps_quoted_numbers_as_strings_bool=true` 形成清晰对照：`QUOTE_STRINGS` 只给字符串加引号，读取时未加引号数字全变 `float`、**未加引号空字段变 `None`**，甚至连未加引号的 `'True'` 字符串去读都会因无法转 `float` 而抛 `ValueError`；`QUOTE_NOTNULL` 正好反过来，只让 `None` 不加引号成空字段，其余全加引号，读取时加引号数字保持字符串、未加引号空字段精确还原为 `None`——想要 `None` 往返不失真就用 `QUOTE_NOTNULL`。`reader_line_num_counts_physical_lines_not_logical_record_count_bool=true` 实测第一条记录含 1 个内嵌换行（占 2 个物理行）读完后 `line_num` 是 `2` 而不是 `1`，第二条单行记录读完变为 `3`。

中间四条聚焦字典读写器与方言传递：`dictreader_extra_columns_collected_under_none_restkey_by_default_and_custom_keys_work_bool=true` 纠正了一个常见误传——默认 `DictReader` 遇到多出的列**并没有丢弃**，而是放在键为 `None` 的列表里（第一行 3 个值配 2 个字段名得到 `{'a': '1', 'b': '2', None: ['3']}`），缺失的列值则是 `restval` 默认值 `None`；传了 `restkey` 设为 `'extra', restval='MISS'` 后分别归位到 `'extra'` 列表和 `'MISS'`。`dictwriter_extrasaction_raise_default_vs_ignore_and_writeheader_bool=true` 验证 `DictWriter` 默认 `extrasaction` 设为 `'raise'` 遇到字典多出键 `'c'` 立即抛 `ValueError`，改成 `'ignore'` 后静默丢弃 `'c'`，且 `writeheader()` 写出 `'a,b\r\n'`。`skipinitialspace_true_still_recognizes_quote_after_skipped_space_bool=true` 说明 `skipinitialspace` 设为 `True` 先吃掉逗号后的空格再判断引号，所以 `'a, "b,c"'` 第二列里的逗号仍在引号内不会拆错列。`dialect_subclass_can_be_passed_directly_without_registering_globally_bool`（对应断言键 `dialect_subclass_can_be_passed_directly_without_registering_globally_bool=true`）确认一次性方言根本不需要污染全局注册表，直接把 `Dialect` 子类对象传给 `dialect` 设为 `SemiDirect` 就能用，`csv.list_dialects()` 里不会出现它。

最后两条是文件编码与全局安全限制：`utf8_file_with_bom_needs_utf_8_sig_encoding_to_avoid_bom_in_first_header_bool=true` 在磁盘写入带 BOM 的真实 CSV 文件实测：用 `utf-8` 打开时第一列表头首字符码点是 `65279`（`0xFEFF` BOM 字符），而 `utf-8-sig` 读回精确是 `['name', 'age']`。`field_size_limit_enforced_as_csv_error_and_restored_in_finally_bool=true` 把 `csv.field_size_limit` 临时设为 `10`，读 11 字符字段立刻抛 `csv.Error`（防止超大单行撑爆内存的保护机制），并在 `finally` 中恢复原始上限且验证完全相等，避免测试间全局状态泄漏。

## 注意事项与适用边界

- `csv.field_size_limit` 是进程级全局设置，修改后必须在 `finally` 中恢复原值；它只限制单个字段字符数，不限制整行字段个数。
- `csv.Sniffer` 基于启发式统计猜测方言，遇到列内容高度规则的小样本或混杂分隔符文本可能猜错分隔符；明确知道数据源格式时应直接指定方言或显式 `delimiter`。
- 写 CSV 给外部系统时若需要保留空值 `None` 与空字符串 `''` 的区别，双方必须事先约定好编码方式（如 `QUOTE_NOTNULL` 配 `escapechar` 处理空字符串），因为裸空字段本身是有歧义的。
- 不要拿字符串 `split(',')` 替代 `csv.reader`：一旦字段里有引号包裹的逗号或跨行文本，`split` 就会错位，且 `csv.reader` 返回的迭代器可以逐行流式处理大文件而不占满内存。

