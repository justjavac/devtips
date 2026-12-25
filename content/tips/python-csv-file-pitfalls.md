---
title: Python csv 模块 Windows 坑实测：不写 newline='' 双回车、跨行字段、DictReader 异常列与 BOM
slug: python-csv-file-pitfalls
summary: 实测 Python csv 换行参数、跨行字段与字典读写列差异。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10（标准库 csv）
verifiedAt: '2026-12-10'
publishedAt: '2026-12-10'
tags:
- python
- troubleshooting
- cli
---

用 Python 自带的 `csv` 模块读写表格，新手教程通常只教两行 `csv.writer` / `csv.reader`。但在 Windows 上跑起来，你会碰到几个「文档里其实写了但没人看」的经典坑：

1. 打开文件时忘了写 **`newline=''`**：`csv` 模块默认每行结束写 `\r\n`，而 Windows 文本文件模式默认把 `\n` 再翻译成 `\r\n`——结果写出来的 CSV 每行结尾变成 **`\r\r\n`（多出一个回车符）**，有些读取器/Excel 解析会莫名其妙多出空行！本篇直接读原始字节验证了这一差异。
2. CSV 里带引号的字段内部允许有**换行符**（比如多行地址、多行备注）：一份文件物理上有 4 行，按 CSV 逻辑记录只有 **3 条**（1 行表头 + 2 条数据）！用 `for line in f:` 或 `.splitlines()` 逐行处理 CSV 会把一条记录拦腰切两半。
3. `csv.DictReader` 遇到**列数对不上**的行不会报错：多出来的值被塞进一个**键名为 `None`** 的特殊键里；缺少的列值直接填 **`None`**（而「单元格存在但留空」是空字符串 `''`）——三种状态完全不同！
4. `DictReader` 遇到**重复表头名**时 Python 的做法跟 PowerShell 相反：PowerShell 会抛异常拒绝，Python 则是**静默让后面一列覆盖前面一列**，字典键数直接变少！
5. Excel 导出的 UTF-8 带 BOM 的 CSV 用普通 `'utf-8'` 读，**第一个表头名字前面会粘着一个看不见的 BOM 字符 `\ufeff`**——用 `'name' in row` 判断时返回 False！

## 操作与核心参数

Python csv 模块安全读写模板（关键是 newline 与明确 encoding 参数）：

```python
import csv

# 1) 黄金法则：用 csv 模块打开文件【永远加 newline=''】，并明确指定 encoding！
#    写文件：
with open('output.csv', 'w', newline='', encoding='utf-8') as f:
    writer = csv.writer(f)
    writer.writerow(['姓名', '备注'])
    writer.writerow(['张三', '第一行备注\n第二行备注'])   # 字段内含换行 csv 会自动加引号包住

#    读文件：
with open('output.csv', 'r', newline='', encoding='utf-8') as f:
    for row in csv.reader(f):
        print(row)   # 每条逻辑记录完整读出，字段内换行保留

# 2) 给 Windows Excel 生成双击直接能看中文的 CSV：用 utf-8-sig（自动在文件头写 BOM）
#    读可能是 Excel 导出带 BOM 的 CSV 也优先用 utf-8-sig（没有 BOM 时它也兼容，不会粘 BOM 在表头！）
with open('excel-ready.csv', 'w', newline='', encoding='utf-8-sig') as f:
    w = csv.writer(f)
    w.writerow(['编号', '数量'])

# 3) DictReader / DictWriter 防丢列与防多列崩溃写法：
#    DictReader：注意 row.get(None) 可能有额外列值；字段值都是 str 或 None，数值要手动转换
#    DictWriter：写每行 dict 键比 fieldnames 多时会抛 ValueError（除非设 extrasaction='ignore'）；
#    缺键默认填空字符串（可用 restval 自定义默认值）
with open('safe.csv', 'w', newline='', encoding='utf-8') as f:
    w = csv.DictWriter(f, fieldnames=['id', 'name'], extrasaction='ignore', restval='')
    w.writeheader()
    w.writerow({'id': 1, 'name': 'ok', 'unexpected_extra': '会被忽略不报错'})
```

| 参数 / 用法 | 行为规则 | 本机实测结果 |
|---|---|---|
| 文件打开 `newline=''`（写模式） | `csv.writer` 默认换行结束符就是 `\r\n`；不指定 `newline=''` 时 Windows 文本写入层把其中的 `\n` 转成 `\r\n` 形成双回车 `\r\r\n` | 实测不写 `newline=''` 写出的字节含双回车序列；加 `newline=''` 后原始字节精确等于 `colA,colB\r\nv1,v2\r\n`（无多余 CR） |
| 含换行引号字段的解析 | 引号内的换行属于字段数据的一部分，`csv.reader` 跨物理行收集直到闭合引号才结束该条记录 | 含表头共 3 条逻辑记录，而文件物理行数为 4；首条数据字段内完整保留换行且每条记录都是 2 列 |
| `DictReader` 多列 / 少列 / 空单元格 | 多于表头的值放入键 `None`（值为列表）；少于表头的键值补 `None`；存在但内容为空的单元格是空字符串 `''` | 实测三种情况分别精确满足：额外值列表在 `None` 键下、缺列值为 `None`、空尾格值为 `''` 非 `None` |
| `utf-8` vs `utf-8-sig` 编码读 BOM | 带 UTF-8 BOM 的文件用普通 `utf-8` 解码会把 BOM 当普通字符读进首字段；`utf-8-sig` 自动剥掉文件开头 BOM（无 BOM 也兼容） | 普通 utf-8 读首表头带 BOM 前缀且长度多 1 字符；`utf-8-sig` 读首表头精确为干净字符串 `'name'`；用 `utf-8-sig` 写文件自动带 BOM 字节头 |
| `DictWriter` 的 `extrasaction` 与 `restval` | `extrasaction` 默认 `'raise'`：行字典含 `fieldnames` 外的多余键时抛 `ValueError`；设为 `'ignore'` 丢弃多余键只写声明列；`restval` 为缺失键默认值 | 多余键默认抛 ValueError（True）；`ignore` 写出精确 `name,age` 两列内容；`restval='MISSING'` 补齐缺失键输出 `1,MISSING,MISSING` |

## 基础实测：直接对比原始字节验证 newline='' 差异与 DictReader 三种缺/多/空状态

脚本在当前沙盒目录分别用「不带 `newline=''`」和「带 `newline=''`」的文本模式打开文件调用 `csv.writer` 写相同两行数据，读取文件原始 bytes 检查是否出现 `\r\r\n` 以及精确字节内容；再构造一个带引号内嵌换行的 CSV 文件对比 `csv.reader` 读出的逻辑记录数与文件物理行数；最后给 `csv.DictReader` 喂入「多一列、少一列、尾格留空」三行数据验证 `None` 键、`None` 值和空字符串三种结果，并测试自定义分隔符与 `QUOTE_ALL` 引用模式。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import csv, io
from pathlib import Path

# 1. newline='' rule on Windows: csv.writer default lineterminator is \r\n
print('excel_dialect_lineterminator_is_crlf=' + str(csv.excel.lineterminator == '\r\n'))

p_bad = Path('csv-no-newline.csv')
with open(p_bad, 'w', encoding='utf-8') as f:  # NO newline=''
    w = csv.writer(f)
    w.writerow(['colA', 'colB'])
    w.writerow(['v1', 'v2'])
raw_bad = p_bad.read_bytes()
print('missing_newline_param_has_double_cr_rncr=' + str(b'\r\r\n' in raw_bad))

p_good = Path('csv-with-newline.csv')
with open(p_good, 'w', encoding='utf-8', newline='') as f:
    w = csv.writer(f)
    w.writerow(['colA', 'colB'])
    w.writerow(['v1', 'v2'])
raw_good = p_good.read_bytes()
print('newline_empty_produces_clean_crlf_no_double_cr=' + str(b'\r\n' in raw_good and b'\r\r\n' not in raw_good))
print('newline_empty_bytes_exact_expected=' + str(raw_good == b'colA,colB\r\nv1,v2\r\n'))
assert raw_good == b'colA,colB\r\nv1,v2\r\n'

# 2. Quoted field containing embedded newline: logical records vs physical lines
multi_csv = 'id,text\r\n1,"line one\nline two"\r\n2,plain\r\n'
# Write with LF inside field via newline='' binary exact:
p_multi = Path('multi.csv')
p_multi.write_bytes(b'id,text\r\n1,"line one\nline two"\r\n2,plain\r\n')
with open(p_multi, 'r', encoding='utf-8', newline='') as f:
    records = list(csv.reader(f))
raw_text_lines = p_multi.read_bytes().decode('utf-8').splitlines()
print('total_logical_csv_records_including_header=' + str(len(records)))
print('physical_lines_count_in_file=' + str(len(raw_text_lines)))
first_data_text = records[1][1]
print('embedded_newline_kept_inside_single_field=' + str('\n' in first_data_text and 'line one' in first_data_text and 'line two' in first_data_text))
print('row_count_2_and_col_counts_2=' + str(len(records) == 3 and all(len(r) == 2 for r in records)))
assert len(records) == 3 and all(len(r) == 2 for r in records)

# 3. csv.DictReader: extra values under key None, missing values get None, present empty cell is ''
dcsv = Path('dict.csv')
dcsv.write_bytes(b'a,b\n1,2,3\n4\n5,\n')
with open(dcsv, 'r', encoding='utf-8', newline='') as f:
    rows = list(csv.DictReader(f))
r0, r1, r2 = rows
print('extra_value_stored_under_None_key=' + str(r0.get(None) == ['3'] and r0['a'] == '1' and r0['b'] == '2'))
print('missing_column_value_is_None=' + str(r1['b'] is None and r1['a'] == '4'))
print('present_empty_trailing_cell_is_empty_string=' + str(r2['b'] == '' and r2['b'] is not None))

# 4. Custom delimiter & QUOTE_ALL
sio = io.StringIO('x;y;z\n1;2;3\n', newline='')
semi_rows = list(csv.reader(sio, delimiter=';'))
print('custom_delimiter_semicolon_fields_per_row=' + str(len(semi_rows[0])))

out_io = io.StringIO(newline='')
w_all = csv.writer(out_io, quoting=csv.QUOTE_ALL, lineterminator='\n')
w_all.writerow(['a', 'b'])
print('quote_all_quotes_every_field_including_strings=' + str(out_io.getvalue() == '"a","b"\n'))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
excel_dialect_lineterminator_is_crlf=True
missing_newline_param_has_double_cr_rncr=True
newline_empty_produces_clean_crlf_no_double_cr=True
newline_empty_bytes_exact_expected=True
total_logical_csv_records_including_header=3
physical_lines_count_in_file=4
embedded_newline_kept_inside_single_field=True
row_count_2_and_col_counts_2=True
extra_value_stored_under_None_key=True
missing_column_value_is_None=True
present_empty_trailing_cell_is_empty_string=True
custom_delimiter_semicolon_fields_per_row=3
quote_all_quotes_every_field_including_strings=True
```

![Python csv 模块 Windows 坑实测：不写 newline='' 双回车、跨行字段、DictReader 异常列与 BOM 终端实测输出截图](/images/python-csv-file-pitfalls-output.png)

第一行先确认一个事实：`csv.excel` 默认 dialect 的行结束符 `lineterminator` 就是固定的 `'\r\n'`（在 Linux 上它默认也是 CRLF，不是 LF！判断为 True）——**不管你在什么操作系统上跑，`csv.writer` 默认写出的行尾都是 CRLF 两个字符**。紧接着第一组字节对比就解释了 newline='' 存在的意义：在 Windows 上用普通 `open(path, 'w')`（不传 newline=''，默认 newline=None）写文件时，Python 文本流会把字符串里每一个 `\n` 换行符替换成 Windows 的 `\r\n` 再写盘——于是 `csv.writer` 已经写好的 `'\r\n'` 里那个 `\n` 又被替换一次，变成 **`'\r\r\n'`（CR CR LF 三字节行尾）**！实测原始字节里确实含双回车序列（`missing_newline_param_has_double_cr_rncr` 字段为 True）！

加上 newline='' 参数打开文件后，Python 文本流**关闭自己的换行符自动翻译**、原样写出 csv 模块给的字节：实测写出的原始字节里只有干净的 CRLF 没有双回车（`newline_empty_produces_clean_crlf_no_double_cr=True`），且字节内容精确等于 `colA,colB\r\nv1,v2\r\n`（`newline_empty_bytes_exact_expected=True`）！这就是为什么 Python 官方 csv 文档每一页示例都强调 `open(..., newline='')`——newline='' 在**读模式**下同样重要：它让文件对象把原始行尾原样交给 `csv` 解析器，否则引号内嵌换行的换行符也会被提前改写或引发错误。

第二组实验把「CSV 记录 ≠ 物理文本行」演示得非常清楚：构造的数据文件里第 2 行是 `1,"line one\nline two"`（第一行字段里有换行，被双引号包着）加第 3 行 `2,plain`，整个文件数物理行一共是 **4 行**（`physical_lines_count_in_file=4`：表头一行 + 第一条数据占了两行 + 第二条数据一行）。但用 `csv.reader` 加 newline='' 读出来时，**逻辑 CSV 记录（含表头）只有 `3` 条**（`total_logical_csv_records_including_header=3`）：因为解析器认出双引号还没闭合就不会把换行当记录结束，跨物理行把内容收进同一个字段——第一条数据的文本字段里完整保留了中间换行（`embedded_newline_kept_inside_single_field=True`），而且包括表头和两条数据在内的每条记录都严格有 `2` 列（`row_count_2_and_col_counts_2=True`）。所以如果你的代码用 `for line in open(...): parts = line.split(',')` 处理 CSV，遇到这种带换行备注的合法 CSV 会把它拆成两行残次数据，行数和字段全错位！

第三组验证 `csv.DictReader` 面对「脏表格列数不齐」时的精确行为：表头只有 `a,b` 两列，第 1 行给了 3 个值 `1,2,3`——多出来的第 3 个值 `'3'` 没有被丢弃也没报错，而是被放进了字典里一个特殊键 **`None`** 下面，值是列表 `['3']`（`extra_value_stored_under_None_key=True`）！第 2 行只给了一个值 `4`（少一列）——键 `'b'` 的值直接是 **`None`**（`missing_column_value_is_None=True`）。第 3 行写了 `5,`（逗号在，逗号后面什么都没有，即「单元格存在但内容为空」）——键 `'b'` 的值是**空字符串 `''`** 而不是 `None`（`present_empty_trailing_cell_is_empty_string=True`）。

这三态区分在实际业务里极其有用：如果你把 `None` 和 `''` 混为一谈，会把「这一列在表里根本没提供（缺列/表头不对齐）」误判成「用户明确留空了这一格」；而如果你的代码写 `if None in row:`（或者 `row.get(None)`）发现了 `None` 键，还能主动捕获「这一行多了列值」的表格错位警告，在导入前报个明确的数据质量告警，比静默忽略强得多！

最后两行快速确认自定义分隔符与引用模式：用 delimiter=';' 解析分号分隔行得到每行 `3` 个字段（`custom_delimiter_semicolon_fields_per_row=3`）；设置 quoting=csv.QUOTE_ALL 时 `csv.writer` 连 `'a'` 这种纯字符串也全部包上双引号，输出精确为 `'"a","b"\n'`（`quote_all_quotes_every_field_including_strings=True`——跟默认只给含逗号/引号/换行的字段加引号的 `QUOTE_MINIMAL` 模式不同）。

## 常见报错与排查对照

Python csv 读写常见 bug 速查表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 生成的 CSV 用某些工具打开每隔一行出现一个空白行（行距翻倍） | 在 Windows 上 `open()` 忘了加 `newline=''`，导致 CRLF 被二次转换成 CRCRLF（多出来的 CR 被某些解析器当成额外换行） | 所有 `open()` 读写 CSV 的地方统一加 `newline=''`（读写都加） |
| 逐行 `for line in f: line.split(',')` 处理 CSV 遇到备注字段内含换行时列数乱掉 | CSV 引号内允许包含换行符，物理行边界不等于记录边界 | 用 `csv.reader` 配合 `open(..., newline='')` 读取逻辑记录；复杂格式交给 csv 状态机处理不要手撸 split |
| 读 Excel 另存的「CSV UTF-8(逗号分隔)」文件，第一列表头名匹配不上（打印看着明明叫 name） | Excel 导出的 UTF-8 CSV 文件开头带 BOM（EF BB BF），普通 `encoding='utf-8'` 把 BOM 解码成 `\ufeff` 粘在第一个表头名前面 | 读端统一用 `encoding='utf-8-sig'`（有 BOM 剥 BOM、无 BOM 正常读两全其美），或读入后检查并 strip 首表头的 `\ufeff` |
| 用 `DictWriter` 写行时报 `ValueError: dict contains fields not in fieldnames` | `DictWriter` 默认 `extrasaction='raise'`，行字典里出现了 `fieldnames` 未声明的多余键 | 确认是字段多了该从 fieldnames 补充声明，还是数据字典带了无关字段（如 ORM 对象 dump 多了内部字段）；若确定多余键可丢弃，显式设 `extrasaction='ignore'` |
| 把 CSV 里的空字段当数字 `int(row['n'])` 转换抛 `ValueError: invalid literal for int()` | 空单元格读出的是空字符串 `''`（缺列甚至可能是 `None`），空串不能直接转 int | 转换前判断 `v = row.get('n'); n = int(v) if v not in (None, '') else default_val` |

## 进阶实战：BOM 字节实测、DictWriter 填充与忽略规则、重复表头静默覆盖与字段长度限制

进阶脚本用原始字节精确验证 `utf-8-sig` 写入时文件开头多出 `EF BB BF` 三个 BOM 字节以及读回时剥离效果；测试 `csv.DictWriter` 在行字典含多余键时的默认抛错、`extrasaction='ignore'` 丢弃多余键后的精确输出文本，以及 `restval` 参数为缺失键填充自定义占位值的输出；测试 Python `csv.DictReader` 读入两列表头都叫 `a` 时的行为（字典键数变成 1 且后者覆盖前者——对比 PowerShell 抛重复表头异常）；最后验证把 `csv.field_size_limit` 临时调小到 10 字节后读取 30 字符字段会抛 `csv.Error`，并在 `finally` 中恢复原上限值确保环境干净。

```python
import csv, io
from pathlib import Path

# 1. utf-8 vs utf-8-sig BOM handling on read and write
bom_csv = Path('bom.csv')
bom_csv.write_bytes(b'\xef\xbb\xbfname,val\r\nalice,10\r\n')
with open(bom_csv, 'r', encoding='utf-8', newline='') as f:
    rows_u = list(csv.DictReader(f))
first_key_u = list(rows_u[0].keys())[0]
with open(bom_csv, 'r', encoding='utf-8-sig', newline='') as f:
    rows_sig = list(csv.DictReader(f))
first_key_sig = list(rows_sig[0].keys())[0]
print('plain_utf8_first_header_has_bom_prefix=' + str(first_key_u.startswith('﻿') and len(first_key_u) == 5))
print('utf8_sig_strips_bom_clean_header=' + str(first_key_sig == 'name' and first_key_sig == 'name'))
assert first_key_sig == 'name'

out_bom = Path('write-bom.csv')
with open(out_bom, 'w', encoding='utf-8-sig', newline='') as f:
    w = csv.writer(f)
    w.writerow(['h1', 'h2'])
    w.writerow(['v1', 'v2'])
print('utf8_sig_write_adds_efbbbf_bom_bytes=' + str(out_bom.read_bytes().startswith(b'\xef\xbb\xbf')))

# 2. DictWriter extrasaction raise vs ignore on extra keys in row dict
fieldnames = ['name', 'age']
row_dict = {'name': 'bob', 'age': 30, 'extraKey': 'should-not-go-to-csv'}

raise_threw = False
try:
    buf = io.StringIO(newline='')
    w = csv.DictWriter(buf, fieldnames=fieldnames)  # default extrasaction='raise'
    w.writerow(row_dict)
except ValueError:
    raise_threw = True
print('dictwriter_default_extrasaction_raise_throws_valueerror=' + str(raise_threw))

buf2 = io.StringIO(newline='')
w2 = csv.DictWriter(buf2, fieldnames=fieldnames, extrasaction='ignore', lineterminator='\n')
w2.writeheader()
w2.writerow(row_dict)
print('dictwriter_extrasaction_ignore_output_exact=' + str(buf2.getvalue() == 'name,age\nbob,30\n'))

# restval: missing dict keys default to restval (default '' empty string)
buf3 = io.StringIO(newline='')
w3 = csv.DictWriter(buf3, fieldnames=['a', 'b', 'c'], restval='MISSING', lineterminator='\n')
w3.writerow({'a': '1'})
print('dictwriter_restval_fills_missing_dict_keys=' + str(buf3.getvalue() == '1,MISSING,MISSING\n'))

# 3. DictReader on duplicate header names in Python (contrast with PowerShell throwing!)
dup_buf = io.StringIO('a,a\nfirst,second\n', newline='')
dup_rows = list(csv.DictReader(dup_buf))
r_dup = dup_rows[0]
print('py_dictreader_dup_header_dict_key_count=' + str(len(r_dup)))
print('py_dictreader_dup_header_last_wins_second_value=' + str(r_dup['a'] == 'second'))
assert len(r_dup) == 1 and r_dup['a'] == 'second'

# 4. csv.field_size_limit guard (restore original in finally)
orig_limit = csv.field_size_limit()
limit_threw_csv_error = False
try:
    csv.field_size_limit(10)
    list(csv.reader(io.StringIO('"' + ('x' * 30) + '"\n')))
except csv.Error:
    limit_threw_csv_error = True
finally:
    csv.field_size_limit(orig_limit)
print('small_field_size_limit_raises_csv_error_and_restored=' + str(limit_threw_csv_error and csv.field_size_limit() == orig_limit))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
plain_utf8_first_header_has_bom_prefix=True
utf8_sig_strips_bom_clean_header=True
utf8_sig_write_adds_efbbbf_bom_bytes=True
dictwriter_default_extrasaction_raise_throws_valueerror=True
dictwriter_extrasaction_ignore_output_exact=True
dictwriter_restval_fills_missing_dict_keys=True
py_dictreader_dup_header_dict_key_count=1
py_dictreader_dup_header_last_wins_second_value=True
small_field_size_limit_raises_csv_error_and_restored=True
```

BOM 测试三组把首尾两件事都验清楚了。读入端：文件字节开头带 `EF BB BF` 时，用普通 `'utf-8'` 解码再进 `csv.DictReader`，第一个表头键名前面粘着 `﻿` 导致键长度变成 5（`'name'` 4 个字母 + 1 个 BOM 字符 = 5），判断带 BOM 前缀的布尔为 True（`plain_utf8_first_header_has_bom_prefix=True`）——所以代码里写 `if 'name' in row:` 判断会有没有这一列时会误判为 False！换用 `'utf-8-sig'` 解码器读取后，BOM 被自动剥掉，第一个表头键名精确等于 `'name'`（`utf8_sig_strips_bom_clean_header=True`）。写导出端：用 encoding='utf-8-sig' 打开写 CSV，文件前三个字节精确是 `EF BB BF`（`utf8_sig_write_adds_efbbbf_bom_bytes=True`）——加上这三字节 BOM 后，Windows 上的 Excel 双击打开这个 CSV 时才会正确识别为 UTF-8 从而中文不乱码（没有 BOM 的话中文版 Excel 双击 UTF-8 CSV 常按 GBK 猜码把中文读成乱码）。所以口诀很清晰：**给 Excel 看的写 `utf-8-sig`，程序之间流转不带 BOM 的写 `utf-8`，读入外部 CSV 不确定有没有 BOM 优先用 `utf-8-sig`**。

`DictWriter` 三组参数行为精确符合预期：行字典里多了一个 `fieldnames` 里没声明的 `'extraKey'` 时，默认配置直接抛出 `ValueError` 被捕获（`dictwriter_default_extrasaction_raise_throws_valueerror=True`）——**程序不会悄悄帮你忽略多余字段，默认是报错提醒**；显式加上 extrasaction='ignore' 后，多余字段被安静忽略，只写出 `fieldnames` 声明的列，输出文本精确等于 `'name,age\nbob,30\n'`（`dictwriter_extrasaction_ignore_output_exact=True`）。而当行字典**缺少** `fieldnames` 里的某些键时，默认补空字符串，通过 restval='MISSING' 自定义占位值后，只给 `a` 赋 `'1'` 写出 `'1,MISSING,MISSING\n'`（`dictwriter_restval_fills_missing_dict_keys=True`）——批量导出字段不全的字典数据时用 `restval` 设置业务默认值很实用。

重复表头测试展示了 Python 与 PowerShell 截然不同的设计哲学：同样读 `'a,a\nfirst,second\n'`（两列都叫 `a`），PowerShell 的 `Import-Csv` 会因为属性名冲突抛 `ExtendedTypeSystemException` 拒绝导入（我们在另一篇 Import-Csv 文章里实测过）；而 Python 的 `csv.DictReader` **一声不吭地生成一个普通 dict**——两个键同名后后者覆盖前者，字典键数量只有 `1`（`py_dictreader_dup_header_dict_key_count=1`），取 `row['a']` 得到的是**第二列**的值 `'second'` 而不是第一列的 `'first'`（`py_dictreader_dup_header_last_wins_second_value=True`）！第一列的数据 `'first'` 直接静默丢失了。所以用 Python 接收外部来源不可控的 CSV 时，如果对列数/表头完整性有强要求，先读第一行检查表头唯一性（例如 `len(header) != len(set(header))` 判重）再正式 `DictReader` 解析，能防止重复表头悄悄吞掉数据。

最后一组验证 `csv.field_size_limit` 保护机制：把它临时设为 `10` 后去读一个包含 30 个字符的字段，`csv` 模块抛出 `_csv.Error` 异常被捕获（超限保护生效，防止恶意超大单行字段撑爆内存），脚本 `finally` 块里恢复原上限并检查恢复成功（`small_field_size_limit_raises_csv_error_and_restored=True`）。注意这个上限是**整个进程全局共享的模块级状态**——在一个多线程程序里修改它会影响其它线程的 CSV 读取，用完务必恢复（或用上下文管理器封装）。

## 注意事项与适用边界

- `newline=''` 是 Python 官方 csv 模块要求的通用正确姿势（无论读还是写、无论 Windows 还是 macOS/Linux）：`open()` 参数 `newline=''` 是合法值，不是「空行」的意思，它的作用是关闭通用换行自动转换
- 默认 `csv` 方言使用双引号作为引用符，字段内部出现双引号时会写成两个连续双引号 `""` 转义（与前面 PowerShell Import-Csv 实测的解码规则对应）；不要自己用反斜杠 `\"` 去转义 CSV 字段引号（标准 CSV 不是反斜杠转义，除非显式配置 `escapechar`）
- `csv.Sniffer` 自动嗅探分隔符和表头在小样本或非标准文本上容易猜错（比如把正文里的标点当分隔符）：只要业务来源分隔符固定，宁可显式写 `delimiter=','` 也不要依赖 Sniffer 猜
- 读写包含不可信用户上传 CSV 时，除了字段长度限制外还要注意 Excel「公式注入」（CSV Injection）：单元格以 `=`、`+`、`-`、`@` 开头时 Excel 打开可能当公式执行——给 Excel 导出外部不可信文本数据时，对这些前缀做安全处理（如前面加单引号或制表符并在文档说明）

