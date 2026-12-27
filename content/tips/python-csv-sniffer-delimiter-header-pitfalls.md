---
title: csv.Sniffer 自动嗅探边界：分隔符乱猜、表头投票与转义引号陷阱
slug: python-csv-sniffer-delimiter-header-pitfalls
summary: Sniffer 猜不出常见分隔符时常乱猜字母而不报错，delimiters 白名单配合列数校验才可靠。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-07'
publishedAt: '2026-09-07'
tags:
- python
- csv
- stdlib
- parser
---

本篇拆解 Python 标准库 `csv.Sniffer` 的 `sniff` 与 `has_header` 两个启发式接口在 Python 3.13.10 上的真实算法边界，解释为什么「正常返回方言对象」和「猜对分隔符」是两回事，并给出一套能把坏样本稳定拦在入库前的白名单与形状校验组合。

很多人把 `preferred` 误当成允许嗅探的分隔符候选池，看到默认值是逗号、制表符、分号、空格、冒号这 5 个字符，就以为竖线文件一定嗅不出。实测纯竖线样例在默认实例上直接嗅出竖线分隔符。阅读 `csv.py` 可知，`preferred` 只在多个候选一致性打平时做优先级裁决，真正限制候选集合的是 `sniff` 的 `delimiters` 参数。把优先级表当白名单，会导致该传的候选约束没传，或改了 `preferred` 就以为挡住了外部分隔符。

失败模式的方向同样反直觉：`sniff` 遇到空串或纯空行时确实抛 `csv.Error`，但给它一行英文单词 `'justoneword'`、三行重复的 `'abc'`，它不抛错，反而返回分隔符为字母 `o` 或 `c` 的方言。用 `csv.reader` 拿这个方言读原样本，会切出看似规整的结构——三行 `'abc'` 切出来每行都是 `['ab', '']`，列数统一为 2，光靠「列数一致」检查根本拦不住。单词则被两个 `'o'` 切成三段非空文本。

`has_header` 也不是语义分类器：它内部先调用无白名单限制的 `self.sniff(sample)`（单列无分隔样本因此会抛 `csv.Error`），再按列尝试 `complex()` 数值转换或退化为比较字符串长度逐列投票。于是首行全数字也可能判 True、有文字表头却判 False，单个单词甚至判出 True。此外无内嵌引号样本嗅出的 `doublequote` 常为 False，跨块复用到含双引号转义的新数据会造成静默错列。下文结论均由本机实测。

## 操作与核心参数

下面代码在纯内存样本上演示嗅探关键边界：先看默认 `preferred` 与逗号方言属性、`reader` 还原结果；再对比单词、重复字母行、纯空行里乱猜与 `csv.Error` 的分界；随后验证 `delimiters` 白名单强制报错、`doublequote=False` 方言跨块复用导致的错列，以及 `has_header` 反直觉布尔。

```python
import csv

sn = csv.Sniffer()
comma_s = 'name,age\nAlice,30\nBob,25\nCarol,28\n'
d = sn.sniff(comma_s)
rows = list(csv.reader(comma_s.splitlines(), dialect=d))
print('preferred_ok:', sn.preferred == [',', '\t', ';', ' ', ':'])
print('dialect_comma_quote_doublequote:', repr(d.delimiter), repr(d.quotechar), d.quoting, d.doublequote)
print('rows2_header_bool:', rows[1], sn.has_header(comma_s), type(sn.has_header(comma_s)).__name__)

for label, s in [('word', 'justoneword'), ('letters', 'abc\nabc\nabc\n'), ('blank', '\n\n\n')]:
    try:
        w = sn.sniff(s)
        print('sniff_' + label + ': no_error delim=' + repr(w.delimiter))
    except csv.Error as e:
        print('sniff_' + label + ': ' + type(e).__name__ + ' ' + str(e))

d_single = sn.sniff('justoneword')
print('word_sliced_by_o:', list(csv.reader(['justoneword'], dialect=d_single)))

try:
    sn.sniff('justoneword', delimiters=',;\t|')
    print('whitelist_word: no_error')
except csv.Error as e:
    print('whitelist_word_raises:', type(e).__name__)

d_plain = sn.sniff(comma_s)
dq_text = 'name,note\nAlice,"he said ""hi"", ok"\nBob,"plain"\n'
bad_cols = [len(r) for r in csv.reader(dq_text.splitlines(), dialect=d_plain)]
good_cols = [len(r) for r in csv.reader(dq_text.splitlines(), dialect=sn.sniff(dq_text))]
print('doublequote_reuse_vs_direct_cols:', bad_cols, good_cols)
print('has_header_counterintuitive:', sn.has_header('1,2\nab,cd\nef,gh\n'), sn.has_header('name,val\naaa,bbb\nccc,ddd\n'))
```

| 实测规则与工程边界 | 默认值与类型 | 实测规则与工程边界 |
|---|---|---|
| `sniff(sample, delimiters=None)` | `delimiters` 默认 None 表示不限定候选池 | 返回动态创建的 `Dialect` 子类（类对象而非实例）；无法确定候选时抛 `csv.Error` |
| `delimiters` 候选白名单参数 | 可传字符串、`list`、`tuple` 等容器或 None | 严格过滤候选字符；传空列表或空字符串代表空白名单而非不限定，必定抛 `csv.Error` |
| 实例属性 `preferred` 列表（实测确认） | 默认含逗号、制表符、分号、空格、冒号五项 | 仅在多个候选一致性打平时按顺序裁决，不阻止候选池外字符被嗅出 |
| 返回方言的 `delimiter` 等属性 | `quoting` 恒为 `QUOTE_MINIMAL`，`quotechar` 缺省为双引号 | `lineterminator` 固定为回车换行，`escapechar` 为 None，`_name` 为 `sniffed` |
| `doublequote` 嗅探属性（实测确认） | 样本含连续双引号转义模式时为 True，否则 False | 把无引号样本嗅出的 False 方言复用到含双引号转义的新数据块会产生多余列 |
| `skipinitialspace` 推断 | 首行分隔符个数与分隔符后紧跟空格次数相等时为 True | 部分列后带空格时判 False，`reader` 保留字段前导空格；全带空格时判 True 并去除 |
| `has_header(sample)` 方法 | 仅接收 `self` 与 `sample`，返回原生 `bool` | 内部自行调用无 `delimiters` 限制的 `self.sniff`；最多只检查前 21 行数据行 |

## 外部用户上传 CSV 导入管道的格式自动识别与拦截

设想报表系统允许合作方上传 CSV 或类表格文本：财务软件导逗号分隔带双引号备注，海外伙伴导分号分隔，日志系统导制表符或竖线分隔。开发第一版直接写 `csv.Sniffer().sniff(text)` 再按返回方言入库。很快就有坏数据混入：无分隔说明文字被当成三列表格，单行英文单词被按字母 `'o'` 切出三段怪字段。

更隐蔽的问题在跨块复用与表头猜测：如果在文件前 4KB 嗅出 `doublequote=False` 的方言，再拿它读后面含双引号转义字段的正文，原本 2 列的一行被切成 3 列致错列；无条件按 `has_header` 丢弃首行，也可能把无表头文本数据的首行误删。

稳妥架构分四步。第一，显式传业务允许的 `delimiters`（逗号、分号、制表符、竖线）嗅探并捕获 `csv.Error`。第二，核对分隔符白名单并用 `csv.reader` 试读非空行，要求至少 2 行、列数不少于 2 且全表一致。第三，对含引号分块重新确认 `doublequote` 或显式指定转义规则。第四，把 `has_header` 仅作界面默认勾选建议，低置信样本由人工看预览确认。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import csv
import inspect
import sys


def check_preferred_default_and_tiebreak():
    try:
        sn = csv.Sniffer()
        if sn.preferred != [',', '\t', ';', ' ', ':'] or type(sn.preferred) is not list:
            return False
        mix = 'a,b;c\n1,2;3\n4,5;6\n'
        if sn.sniff(mix).delimiter != ',':
            return False
        sn_semi = csv.Sniffer()
        sn_semi.preferred = [';', ',']
        if sn_semi.sniff(mix).delimiter != ';':
            return False
        return csv.Sniffer().preferred == [',', '\t', ';', ' ', ':']
    except Exception:
        return False


def check_comma_dialect_attributes():
    try:
        sn = csv.Sniffer()
        text = 'name,age,city\nAlice,30,BJ\nBob,25,SH\nCarol,28,SZ\n'
        d = sn.sniff(text)
        if d.delimiter != ',' or d.quotechar != '"' or d.quoting != csv.QUOTE_MINIMAL:
            return False
        if d.doublequote is not False or d.lineterminator != '\r\n' or d.skipinitialspace is not False:
            return False
        if d.escapechar is not None or getattr(d, '_name', None) != 'sniffed':
            return False
        if not isinstance(d, type) or not issubclass(d, csv.Dialect):
            return False
        if d.__name__ != 'dialect' or isinstance(d, csv.Dialect):
            return False
        rows = list(csv.reader(text.splitlines(), dialect=d))
        return rows == [['name', 'age', 'city'], ['Alice', '30', 'BJ'], ['Bob', '25', 'SH'], ['Carol', '28', 'SZ']]
    except Exception:
        return False


def check_pipe_and_skipinitialspace():
    try:
        pipe_s = 'a|b|c\n1|2|3\n4|5|6\n'
        dp = csv.Sniffer().sniff(pipe_s)
        if dp.delimiter != '|':
            return False
        sn_custom = csv.Sniffer()
        sn_custom.preferred = ['|', '\t']
        if sn_custom.sniff(pipe_s).delimiter != '|':
            return False
        tab_s = 'name\tage\nAlice\t30\nBob\t25\n'
        dt = csv.Sniffer().sniff(tab_s)
        if dt.delimiter != '\t':
            return False
        sp_s = 'a, b, c\n1, 2, 3\n4, 5, 6\n'
        dsp = csv.Sniffer().sniff(sp_s)
        return dsp.delimiter == ',' and dsp.skipinitialspace is True
    except Exception:
        return False


def check_has_header_clean_cases():
    try:
        sn = csv.Sniffer()
        sig = list(inspect.signature(csv.Sniffer.has_header).parameters)
        if sig != ['self', 'sample']:
            return False
        cases = [
            ('name,age\nAlice,30\nBob,25\nCindy,28\n', True),
            ('1,2\n4,5\n7,8\n', False),
            ('1,2\nab,cd\nef,gh\n', True),
            ('name,val\naaa,bbb\nccc,ddd\n', False),
            ('ab,cd\nef,gh\nij,kl\n', False),
        ]
        for text, want in cases:
            got = sn.has_header(text)
            if type(got) is not bool or got is not want:
                return False
        return True
    except Exception:
        return False


def check_has_header_sniff_error_propagation():
    try:
        sn = csv.Sniffer()
        for bad in ('', '\n\n\n'):
            try:
                sn.has_header(bad)
                return False
            except csv.Error as e:
                if type(e) is not csv.Error or len(str(e)) == 0:
                    return False
        try:
            sn.has_header('a,b\n1,2\n', delimiters=',')
            return False
        except TypeError:
            return True
    except Exception:
        return False


def check_single_word_guessed_char():
    try:
        sn = csv.Sniffer()
        d = sn.sniff('justoneword')
        if d.delimiter != 'o':
            return False
        rows = list(csv.reader(['justoneword'], dialect=d))
        return rows == [['just', 'new', 'rd']] and len(rows[0]) == 3
    except Exception:
        return False


def check_uniform_wrong_char_samples():
    try:
        sn = csv.Sniffer()
        d_abc = sn.sniff('abc\nabc\nabc\n')
        if d_abc.delimiter != 'c':
            return False
        rows_abc = list(csv.reader('abc\nabc\nabc\n'.splitlines(), dialect=d_abc))
        if rows_abc != [['ab', ''], ['ab', ''], ['ab', '']]:
            return False
        lens = [len(r) for r in rows_abc]
        if lens != [2, 2, 2]:
            return False
        d_sp = sn.sniff('     \n     \n')
        if d_sp.delimiter != ' ':
            return False
        rows_sp = list(csv.reader('     \n     \n'.splitlines(), dialect=d_sp))
        return len(rows_sp) == 2 and all(len(r) == 6 and all(c == '' for c in r) for r in rows_sp)
    except Exception:
        return False


def check_true_csv_error_samples():
    try:
        sn = csv.Sniffer()
        for s in ('', '\n\n\n', 'aaaa\nbbbb\n'):
            try:
                sn.sniff(s)
                return False
            except csv.Error as e:
                if type(e) is not csv.Error or str(e) != 'Could not determine delimiter':
                    return False
        return True
    except Exception:
        return False


def check_delimiters_whitelist_param():
    try:
        sn = csv.Sniffer()
        d1 = sn.sniff('a,b:c\n1,2:3\n4,5:6\n', delimiters=';,:')
        if d1.delimiter not in (';', ',', ':'):
            return False
        d2 = sn.sniff('a,b\n1,2\n3,4\n', delimiters=[',', ':'])
        if d2.delimiter != ',':
            return False
        try:
            sn.sniff('a,b:c\n1,2:3\n4,5:6\n', delimiters=';')
            return False
        except csv.Error as e:
            if type(e) is not csv.Error or str(e) != 'Could not determine delimiter':
                return False
        for s in ('justoneword', 'abc\nabc\nabc\n', '     \n     \n'):
            try:
                sn.sniff(s, delimiters=',;\t|')
                return False
            except csv.Error as e:
                if type(e) is not csv.Error:
                    return False
        return True
    except Exception:
        return False


def check_quoted_fields_and_doublequote_reuse():
    try:
        sn = csv.Sniffer()
        q_s = 'id,note\n1,"hello, world"\n2,"a,b,c"\n3,"x,y"\n'
        dq = sn.sniff(q_s)
        if dq.delimiter != ',' or dq.quoting != csv.QUOTE_MINIMAL or sn.has_header(q_s) is not True:
            return False
        plain_s = 'name,age,city\nAlice,30,BJ\nBob,25,SH\nCarol,28,SZ\n'
        d_plain = sn.sniff(plain_s)
        if d_plain.doublequote is not False:
            return False
        text_dq = 'name,note\nAlice,"he said ""hi"", ok"\nBob,"plain"\n'
        rows_bad = list(csv.reader(text_dq.splitlines(), dialect=d_plain))
        if rows_bad != [['name', 'note'], ['Alice', 'he said "hi""', ' ok"'], ['Bob', 'plain']]:
            return False
        d_direct = sn.sniff(text_dq)
        if d_direct.doublequote is not True:
            return False
        rows_good = list(csv.reader(text_dq.splitlines(), dialect=d_direct))
        return rows_good == [['name', 'note'], ['Alice', 'he said "hi", ok'], ['Bob', 'plain']]
    except Exception:
        return False


checks = [
    ('preferred_default_list_and_tiebreak_order', check_preferred_default_and_tiebreak),
    ('comma_sniff_dialect_attributes_and_reader', check_comma_dialect_attributes),
    ('pipe_tab_delimiters_and_skipinitialspace_sniff', check_pipe_and_skipinitialspace),
    ('has_header_column_vote_heuristics_cases', check_has_header_clean_cases),
    ('has_header_propagates_sniff_error_and_rejects_delimiters_kw', check_has_header_sniff_error_propagation),
    ('single_word_no_error_but_guesses_o_delimiter', check_single_word_guessed_char),
    ('uniform_lines_guess_letter_or_space_delimiters', check_uniform_wrong_char_samples),
    ('empty_blank_unregular_samples_raise_csv_error', check_true_csv_error_samples),
    ('delimiters_candidate_whitelist_forces_csv_error', check_delimiters_whitelist_param),
    ('quoted_fields_ok_but_doublequote_false_reuse_misaligns', check_quoted_fields_and_doublequote_reuse),
]

results = []
for name, fn in checks:
    try:
        ok = fn() is True
    except Exception:
        ok = False
    results.append((name, ok))

bad = [k for k, v in results if not v]
if bad or len(results) != 10:
    sys.stderr.write('FAILED: ' + ','.join(bad) + '\n')
    sys.exit(1)
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
preferred_default_list_and_tiebreak_order=true
comma_sniff_dialect_attributes_and_reader=true
pipe_tab_delimiters_and_skipinitialspace_sniff=true
has_header_column_vote_heuristics_cases=true
has_header_propagates_sniff_error_and_rejects_delimiters_kw=true
single_word_no_error_but_guesses_o_delimiter=true
uniform_lines_guess_letter_or_space_delimiters=true
empty_blank_unregular_samples_raise_csv_error=true
delimiters_candidate_whitelist_forces_csv_error=true
quoted_fields_ok_but_doublequote_false_reuse_misaligns=true
```

![csv.Sniffer 自动嗅探边界：分隔符乱猜、表头投票与转义引号陷阱 终端实测输出截图](/images/python-csv-sniffer-delimiter-header-pitfalls-output.png)

前两条摆清默认配置与逗号方言属性。`preferred_default_list_and_tiebreak_order=true` 验证新实例 `sn.preferred` 是 `list` 且精确等于 `[',', '\\t', ';', ' ', ':']`（依次为逗号、制表符、分号、空格、冒号）。在 `'a,b;c'` 这种逗号与分号每行出现次数完全相同的平局样本上，默认实例选逗号；把另一个实例的 `preferred` 改成分号在前，同一文本改选分号，而新建默认实例不受影响——它是实例属性而非全局常量。`comma_sniff_dialect_attributes_and_reader=true` 检查标准四行逗号文本嗅出的方言：返回值本身是类对象（`type(d)` 为 `type`，`issubclass(d, csv.Dialect)` 为 True 而 `isinstance(d, csv.Dialect)` 为 False），类名 `d.__name__` 是 `dialect`，`_name` 属性为 `sniffed`；`delimiter` 是逗号、`quotechar` 是双引号、`quoting` 为 `0`（即 `QUOTE_MINIMAL`）、`doublequote` 实测为 `False`、`lineterminator` 固定为回车换行、`skipinitialspace` 为 False、`escapechar` 为 None。把它传给 `csv.reader` 作 `dialect`，四行文本精确还原成 4 行 3 列字符串列表。

第 3、4、5 条覆盖扩展分隔符与表头启发式。`pipe_tab_delimiters_and_skipinitialspace_sniff=true` 证实纯竖线文本在默认实例上就能嗅出竖线（`preferred` 不含竖线也不妨碍），制表符样本能嗅出制表符；而 `'a, b, c'` 这类每个逗号后都带空格的样本嗅出的 `skipinitialspace` 为 True。`has_header_column_vote_heuristics_cases=true` 钉死五个典型布尔：`name,age` 配数字数据行是 True；纯数字行是 False；首行 `'1,2'` 是数字但后两行是等长文本 `'ab,cd'`、`'ef,gh'` 时为 True（数据行把列型定为长度 2 字符串，首行长度 1 不等各加一票）；`'name,val'` 配 `'aaa,bbb'`、`'ccc,ddd'` 时反为 False（列长度与表头相同投反对票，合计未过半）；等长字符串数据行也判 False，返回值类型均为原生 `bool`。`has_header_propagates_sniff_error_and_rejects_delimiters_kw=true` 证明其内部不可直接控参：空串和纯换行让 `has_header` 也抛精确类型 `csv.Error` 且消息非空；签名只有 `self` 与 `sample`，传 `delimiters` 关键字直接抛 `TypeError`。

中间两条展示「`sniff` 不报错乱猜字符」的核心实证。`single_word_no_error_but_guesses_o_delimiter=true` 实测 `'justoneword'` 不抛异常，返回方言的 `delimiter` 竟是字母 `'o'`；用 `csv.reader` 配此方言读它得到一行三列 `[['just', 'new', 'rd']]`（单词里两个 `'o'` 分别把位置前后切开）。这三段都非空且列数为 3，所以「列数大于等于 2 且非空」这类朴素检查会放行。`uniform_lines_guess_letter_or_space_delimiters=true` 给出更隐蔽的假阳性：三行 `'abc'` 嗅出分隔符 `'c'`，`csv.reader` 切出每行 `['ab', '']`——列数统一为 2，形状规整度满分，可分隔符完全猜错；纯空格行则嗅出空格 `' '`（空格在默认 `preferred` 里），每行切出 6 个空字符串，列数同样整齐。这两条共同证明「列数统一」只是必要条件而非充分条件，必须配合候选白名单或业务分隔符复核。

最后三条给出报错边界、白名单防线与转义引号对照。`empty_blank_unregular_samples_raise_csv_error=true` 找出确实抛 `csv.Error` 的三个样本：空串 `''`、纯换行样本、以及行间字符频率不一致的 `'aaaa\\nbbbb\\n'`，异常类型经 `type(e) is csv.Error` 确认，消息精确为 `Could not determine delimiter`。`delimiters_candidate_whitelist_forces_csv_error=true` 展示最有效的反制：`delimiters` 既接受字符串 `';,:'` 也接受列表 `[',', ':']`；限定为分号去嗅探只含逗号和冒号一致模式的样本时抛 `csv.Error` 而不猜池外字符；把白名单限定为逗号、分号、制表符、竖线四字符后，刚才乱猜的单词、重复字母行和纯空格行全部转为抛 `csv.Error` 被拦下。`quoted_fields_ok_but_doublequote_false_reuse_misaligns=true` 先确认 `'id,note'` 配 `"hello, world"` 的样本不被引号内逗号带偏：分隔符为逗号、`quoting` 为 `QUOTE_MINIMAL`、`has_header` 为 True。随后实测跨块陷阱：用无引号样本嗅出的 doublequote=False 方言去读含 `"he said ""hi"", ok"` 的新文本，该数据行被切成 3 列（得到 `'he said "hi""'` 与 `' ok"'` 等碎字段，三行长度序列是 `[2, 3, 2]`）；直接对新文本做 `sniff` 时 `doublequote` 变为 True，读取结果恢复为正确的 2 列 `he said "hi", ok`。

## 常见报错与排查对照

下面汇总接入 csv.Sniffer 做外部文件自动识别时最容易出现的静默错列、误抛异常与表头误判现象，按触发原因给出对应的工程处理办法，便于构建稳定的导入前检查。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `csv.Error: Could not determine delimiter` | 样本为空、全空行或限定 `delimiters` 后无一致候选 | 捕获 `csv.Error` 后回退到业务默认分隔符或提示用户手选，不要盲目扩大候选池 |
| 无分隔单词被切成多列且首列叫 just | `sniff` 未传 `delimiters` 时把单词中间的字母 `o` 选为分隔符 | 显式传业务白名单限定逗号、分号、制表符与竖线，强制此类文本抛 `csv.Error` |
| 切出的每行列数相同但内容明显错位 | 重复字母行嗅出字母 `c` 这类奇怪字符，列数恰好整齐 | 除列数一致外再加 `d.delimiter` 业务白名单核对与表头字段模式校验 |
| `has_header(text, delimiters=...)` 抛 `TypeError` | `has_header` 签名只接受 `self` 和 `sample` 两个参数 | 先用 `sniff(sample, delimiters=...)` 校验分隔符，再单独调用 `has_header` |
| `has_header` 在单列文本上抛 `csv.Error` | `has_header` 内部直接调用 `self.sniff(sample)` 未做异常隔离 | 单列导入场景跳过 `has_header` 改由业务规则判断，或在调用处捕获 `csv.Error` |
| 含连续双引号转义的行突然多出几列 | 复用了从未含内嵌引号样本嗅出的 `doublequote=False` 方言 | 对含引号数据块重新嗅探，或改用显式 `doublequote=True` 参数构建读取器 |
| 字段前面多出一个前导空格（导入侧常见反馈） | 样本部分分隔符后带空格导致 `skipinitialspace` 嗅成 False | 显式按业务约定传 `skipinitialspace=True`，或对字符串字段统一 `.strip()` |
| 首行明明有表头却返回 False 被当数据 | 表头字符串长度恰好等于下方数据字符串长度，投票未过半 | 不要单独依赖 `has_header`，结合已知表头名称集合或业务列名匹配确认 |

## 投票计分细节、一致性阈值与闭环拦截验证

进阶脚本深入 `csv.py` 的启发式源码逻辑：拆解 `has_header` 按 `complex` 类型与字符串长度投票、最多检查 21 个数据行以及不规则行消耗预算的细节；验证 `preferred` 与 `delimiters` 的本质区别、`delimiters` 空容器的语义、一致性阈值为何仍放进个别错列行；并演示嗅出动态方言类的身份特征与一套多层闭环校验函数对好坏样本的分流效果。

```python
import csv
import io
import sys


def check_has_header_vote_length_and_complex():
    try:
        sn = csv.Sniffer()
        cases = [
            ('first,second\n11,22\n33,44\n55,66\n', True),
            ('name,val\naaa,bbb\ncccc,ddd\n', False),
            ('name,val\naaaa,bbb\nbbbb,ddd\n', False),
            ('h1,h2\n1,2\n3,4\n5,6\n', True),
        ]
        for text, want in cases:
            got = sn.has_header(text)
            if type(got) is not bool or got is not want:
                return False
        return True
    except Exception:
        return False


def check_has_header_single_word_and_budget_cap():
    try:
        sn = csv.Sniffer()
        if sn.has_header('justoneword') is not True:
            return False
        if sn.has_header('abc\nabc\nabc\n') is not False:
            return False
        b25 = 'c1,c2\n' + '1,2\n' * 25 + ('abcdefghij,klmno\n' * 5)
        b10 = 'c1,c2\n' + '1,2\n' * 10 + ('abcdefghij,klmno\n' * 5)
        if sn.has_header(b25) is not True or sn.has_header(b10) is not False:
            return False
        q_irr = 'h1,"a,b"\n' + 'x,y,z\n' * 21 + '100,200\n300,400\n'
        return sn.has_header(q_irr) is True
    except Exception:
        return False


def check_has_header_uses_internal_sniff_single_col_error():
    try:
        sn = csv.Sniffer()
        for text in ('a\n1\n2\n', ''):
            try:
                sn.has_header(text)
                return False
            except csv.Error as e:
                if type(e) is not csv.Error or str(e) != 'Could not determine delimiter':
                    return False
        d_oh = sn.sniff('onlyheader\n')
        if d_oh.delimiter != 'e' or sn.has_header('onlyheader\n') is not True:
            return False
        s_mix = 'a;b\n1;2\n3;4\n'
        return sn.has_header(s_mix) is True
    except Exception:
        return False


def check_doublequote_fix_mutate_copy_and_explicit_kwargs():
    try:
        sn = csv.Sniffer()
        text_dq = 'name,note\nAlice,"he said ""hi"", ok"\nBob,"plain"\n'
        d_false = sn.sniff('name,age,city\nAlice,30,BJ\nBob,25,SH\nCarol,28,SZ\n')
        bad = list(csv.reader(text_dq.splitlines(), dialect=d_false))
        if [len(r) for r in bad] != [2, 3, 2]:
            return False
        kw_rows = list(csv.reader(text_dq.splitlines(), delimiter=d_false.delimiter, quotechar=d_false.quotechar,
                                  doublequote=True, quoting=d_false.quoting, skipinitialspace=d_false.skipinitialspace))
        want = [['name', 'note'], ['Alice', 'he said "hi", ok'], ['Bob', 'plain']]
        if kw_rows != want:
            return False
        if not hasattr(d_false, 'escapechar') or d_false.escapechar is not None:
            return False
        d_mut = sn.sniff('a,b\n1,2\n3,4\n')
        d_mut.doublequote = True
        if list(csv.reader(text_dq.splitlines(), dialect=d_mut)) != want:
            return False
        return True
    except Exception:
        return False


def check_preferred_never_restricts_candidates():
    try:
        sn_p = csv.Sniffer()
        sn_p.preferred = ['|']
        if sn_p.sniff('a,b\n1,2\n3,4\n').delimiter != ',':
            return False
        sn_e = csv.Sniffer()
        sn_e.preferred = []
        if sn_e.sniff('a,b;c\n1,2;3\n4,5;6\n').delimiter != ';':
            return False
        try:
            sn_p.sniff('a,b\n1,2\n3,4\n', delimiters='|')
            return False
        except csv.Error as e:
            return type(e) is csv.Error and str(e) == 'Could not determine delimiter'
    except Exception:
        return False


def check_delimiters_container_types_and_empty_pool():
    try:
        sn = csv.Sniffer()
        text = 'a,b\n1,2\n3,4\n'
        if sn.sniff(text, delimiters=(',', ':')).delimiter != ',':
            return False
        if sn.sniff(text, delimiters=frozenset({',', ':'})).delimiter != ',':
            return False
        if sn.sniff(text, delimiters=None).delimiter != ',':
            return False
        for bad_pool in ([], '', ()):
            try:
                sn.sniff(text, delimiters=bad_pool)
                return False
            except csv.Error as e:
                if type(e) is not csv.Error:
                    return False
        return True
    except Exception:
        return False


def check_consistency_threshold_and_blank_line_behavior():
    try:
        sn = csv.Sniffer()
        for bad in ('a,b,c\n1,2\n', 'a,b,c\n' + '1,2,3\n' * 8 + '1,2\n'):
            try:
                sn.sniff(bad, delimiters=',;')
                return False
            except csv.Error:
                pass
        ok19 = 'a,b,c\n' + '1,2,3\n' * 19 + '9,8\n'
        d19 = sn.sniff(ok19, delimiters=',;\t|')
        if d19.delimiter != ',':
            return False
        rows19 = list(csv.reader(ok19.splitlines(), dialect=d19))
        if len(rows19) != 21 or sorted(set(len(r) for r in rows19)) != [2, 3]:
            return False
        s_blank = 'a,b\n\n1,2\n\n3,4\n'
        db = sn.sniff(s_blank)
        if db.delimiter != ',':
            return False
        rb = list(csv.reader(s_blank.splitlines(), dialect=db))
        return rb == [['a', 'b'], [], ['1', '2'], [], ['3', '4']]
    except Exception:
        return False


def check_skipinitialspace_partial_and_crlf():
    try:
        sn = csv.Sniffer()
        sp_part = 'a,b, c\n1,2, 3\n4,5, 6\n'
        dp = sn.sniff(sp_part)
        if dp.skipinitialspace is not False or dp.delimiter != ',':
            return False
        r_part = list(csv.reader(['1,2, 3'], dialect=dp))
        if r_part != [['1', '2', ' 3']]:
            return False
        sp_all = 'a, b, c\n1, 2, 3\n4, 5, 6\n'
        da = sn.sniff(sp_all)
        if da.skipinitialspace is not True:
            return False
        r_all = list(csv.reader(sp_all.splitlines(), dialect=da))
        if r_all != [['a', 'b', 'c'], ['1', '2', '3'], ['4', '5', '6']]:
            return False
        crlf = 'a,b\r\n1,2\r\n3,4\r\n'
        dc = sn.sniff(crlf)
        return dc.delimiter == ',' and list(csv.reader(io.StringIO(crlf), dialect=dc)) == [['a', 'b'], ['1', '2'], ['3', '4']]
    except Exception:
        return False


def check_dynamic_dialect_class_identity_and_single_quote():
    try:
        sn = csv.Sniffer()
        d1 = sn.sniff('a,b\n1,2\n')
        d2 = sn.sniff('a,b\n1,2\n')
        if d1 is d2 or d1.__name__ != 'dialect' or d1._name != 'sniffed':
            return False
        if 'delimiter' not in vars(d1) or 'lineterminator' not in vars(d1):
            return False
        if 'sniffed' in csv.list_dialects():
            return False
        sq_s = "id,note\n1,'hello, world'\n2,'a,b'\n3,'c,d'\n"
        dsq = sn.sniff(sq_s)
        if dsq.delimiter != ',' or dsq.quotechar != "'" or dsq.quoting != csv.QUOTE_MINIMAL:
            return False
        want = [['id', 'note'], ['1', 'hello, world'], ['2', 'a,b'], ['3', 'c,d']]
        return list(csv.reader(sq_s.splitlines(), dialect=dsq)) == want
    except Exception:
        return False


def check_closed_loop_whitelist_and_column_shape_gate():
    try:
        allowed = (',', ';', '\t', '|')

        def safe_rows(sample):
            if not isinstance(sample, str) or not sample.strip():
                return None
            try:
                d = csv.Sniffer().sniff(sample, delimiters=''.join(allowed))
            except csv.Error:
                return None
            if d.delimiter not in allowed:
                return None
            lines = [ln for ln in sample.splitlines() if ln.strip()]
            if len(lines) < 2:
                return None
            try:
                rows = list(csv.reader(lines, dialect=d))
            except csv.Error:
                return None
            if len(rows) < 2:
                return None
            ncols = len(rows[0])
            if ncols < 2 or any(len(r) != ncols for r in rows):
                return None
            return rows

        good_comma = 'name,note\n1,"hello, world"\n2,plain\n'
        rc = safe_rows(good_comma)
        if rc != [['name', 'note'], ['1', 'hello, world'], ['2', 'plain']]:
            return False
        if safe_rows('a|b|c\n1|2|3\n4|5|6\n') != [['a', 'b', 'c'], ['1', '2', '3'], ['4', '5', '6']]:
            return False
        if safe_rows('a\tb\n1\t2\n3\t4\n') != [['a', 'b'], ['1', '2'], ['3', '4']]:
            return False
        bad_list = [
            'justoneword',
            'abc\nabc\nabc\n',
            '     \n     \n',
            '',
            '\n\n\n',
            'a,b,c\n' + '1,2,3\n' * 19 + '9,8\n',
            'a\n1\n2\n',
            'a,b\n1\n2\n',
        ]
        for bad in bad_list:
            if safe_rows(bad) is not None:
                return False
        return True
    except Exception:
        return False


checks = [
    ('has_header_vote_complex_types_and_string_lengths', check_has_header_vote_length_and_complex),
    ('has_header_single_word_true_and_21_row_budget_cap', check_has_header_single_word_and_budget_cap),
    ('has_header_internal_sniff_single_column_raises', check_has_header_uses_internal_sniff_single_col_error),
    ('doublequote_fix_via_kwargs_mutation_or_resniff', check_doublequote_fix_mutate_copy_and_explicit_kwargs),
    ('preferred_is_tiebreak_only_never_candidate_pool', check_preferred_never_restricts_candidates),
    ('delimiters_accepts_containers_but_empty_pool_fails', check_delimiters_container_types_and_empty_pool),
    ('consistency_threshold_allows_stray_bad_row_and_blanks', check_consistency_threshold_and_blank_line_behavior),
    ('skipinitialspace_partial_space_and_crlf_reader', check_skipinitialspace_partial_and_crlf),
    ('sniff_returns_unregistered_dynamic_dialect_class', check_dynamic_dialect_class_identity_and_single_quote),
    ('closed_loop_sniff_whitelist_and_shape_gate_blocks_bad', check_closed_loop_whitelist_and_column_shape_gate),
]

results = []
for name, fn in checks:
    try:
        ok = fn() is True
    except Exception:
        ok = False
    results.append((name, ok))

bad = [k for k, v in results if not v]
if bad or len(results) != 10:
    sys.stderr.write('FAILED: ' + ','.join(bad) + '\n')
    sys.exit(1)
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
has_header_vote_complex_types_and_string_lengths=true
has_header_single_word_true_and_21_row_budget_cap=true
has_header_internal_sniff_single_column_raises=true
doublequote_fix_via_kwargs_mutation_or_resniff=true
preferred_is_tiebreak_only_never_candidate_pool=true
delimiters_accepts_containers_but_empty_pool_fails=true
consistency_threshold_allows_stray_bad_row_and_blanks=true
skipinitialspace_partial_space_and_crlf_reader=true
sniff_returns_unregistered_dynamic_dialect_class=true
closed_loop_sniff_whitelist_and_shape_gate_blocks_bad=true
```

前两条深入 `has_header` 的计分与检查预算。`has_header_vote_complex_types_and_string_lengths=true` 对照四组样本验证源码分派：对首行之后的数据单元格先试 `complex(cell)`，成功记列型为数值类型，失败记为字符串长度 `len(cell)`；同列后续行推得类型不一致时（如长度 3 与 4 混杂）直接删列退出投票。`'first,second'` 表头配 `'11,22'` 等数值行时两列数值型而表头转不了复数各加一票判 True；`'name,val'` 配 `'aaa,bbb'` 与 `'cccc,ddd'` 时首列因长度不稳被删、次列数据长度 3 与表头长度 3 相同投反对票判 False；首列数据都改成 4 字符时表头 `name` 也是 4 字符继续投反对判 False；而 `'1,2'` 数据行配 `'h1,h2'` 表头因表头转不了数值而两列各加一票判 True。`has_header_single_word_true_and_21_row_budget_cap=true` 揭示四个边角事实：单词 `'justoneword'` 的 `has_header` 为 True（嗅出的 `'o'` 把它切成 3 列表头，后面无数据行，`columnTypes` 留 None 调用抛 `TypeError` 被捕获后每列加 1 票，3 票过半）；`'abc'` 三行重复因每行 `['ab', '']` 长度与表头一致投反对票为 False；25 行数字数据后接 5 行文本判 True 而 10 行数字后接同样 5 行文本判 False，证明源码 `checked > 20` 上限只处理前 21 个数据行；用 `'h1,"a,b"'` 作 2 列表头、前 21 行放解析为 3 列但含 2 个逗号的 `'x,y,z'`，这些行列数不等被跳过投票却照耗 21 行预算，使后续行不再参与而判 True。

中间三条把内部嗅探、转义引号修复和 `preferred` 边界串起来。`has_header_internal_sniff_single_column_raises=true` 验证 `'a\\n1\\n2\\n'` 与空串让 `has_header` 抛 `Could not determine delimiter` 的 `csv.Error`；但 `'onlyheader\\n'` 里字母 `'e'` 出现两次、单行一致率 100%，被嗅出分隔符 `'e'` 后 `has_header` 返回 True，分号数字文本 `'a;b\\n1;2\\n3;4\\n'` 则正常判 True。`doublequote_fix_via_kwargs_mutation_or_resniff=true` 给出三种可落地的错列修复：当 doublequote=False 旧方言把两行备注样本读成列长序列 `[2, 3]` 时，改用 `csv.reader` 显式关键字参数传入 `delimiter`、`quotechar`、doublequote=True、`quoting`、`skipinitialspace`（不依赖旧方言对象整体），结果精确还原为 2 列 `['1', ...]` 目标行；也可以直接修改返回方言类上的 d.doublequote = True 属性（它是类对象所以属性直接挂在类上）或用对新块重新 `sniff` 得到的 doublequote=True 方言，三者都恢复正确 2 列读取。`preferred_is_tiebreak_only_never_candidate_pool=true` 从两面确认：`preferred` 改成只含竖线后嗅探逗号文本仍得逗号（只有一个一致候选时不查 `preferred`）；preferred=[] 嗅探逗号分号平局样本时走末尾字符排序兜底选出分号 `';'`（ASCII 59 大于逗号 44）；但传 `delimiters` 限定为竖线去嗅探逗号样本必抛 `csv.Error`，证明 `preferred` 只是平局优先级而 `delimiters` 才是候选池。

接下来三条覆盖容器参数、阈值宽容度与空格/换行细节。`delimiters_accepts_containers_but_empty_pool_fails=true` 验证元组 `(',', ':')`、冻结集合 `frozenset({',', ':'})` 和 None 都能当 `delimiters` 正常嗅出逗号；空列表、空字符串、空元组全部抛 `csv.Error`，因为源码只对 `is None` 豁免 `k in delimiters` 判断。因此不要把用户传入的空列表当成「不限制」直接透传，应映射为 None。`consistency_threshold_allows_stray_bad_row_and_blanks=true` 实测 2 行 1 坏与 10 行数据 9 好 1 坏都抛 `csv.Error`（未达源码从 1.0 每次减 0.01 的一致性门槛）；但 19 行三列正常数据加 1 行两列坏数据（共 21 行里 20 行有 2 个逗号）时 `sniff` 成功返回逗号方言，而 `reader` 读出的 21 行里列数集合同时含 2 和 3——证明 `delimiters` 白名单之外仍必须做全表列数一致性后置检查。空行穿插样本里 `sniff` 滤空行后仍嗅出逗号，而 `csv.reader` 对空行会产出 `[]` 空列表，后置形状校验应先跳过空白行。`skipinitialspace_partial_space_and_crlf_reader=true` 验证 `'a,b, c\\n1,2, 3\\n4,5, 6\\n'` 部分带空格时 `skipinitialspace` 为 False，`reader` 读 `'1,2, 3'` 得 `['1', '2', ' 3']` 保留前导空格；全带空格时判 True 并自动去空格；Windows 回车换行样本能被 `reader` 干净解析为 3 行 2 列不留 `\\r` 尾巴。

收尾两条看返回对象的工程属性与闭环防线效果。`sniff_returns_unregistered_dynamic_dialect_class=true` 验证连续两次 `sniff` 同一字符串返回不同类对象（`d1 is d2` 为 False），类名都是 `dialect`、`_name` 为 `sniffed`，`'delimiter'` 和 `'lineterminator'` 直接存在于类字典 `vars(d)` 中，而全局 `csv.list_dialects()` 里没有 `'sniffed'`——它没走 `csv.register_dialect` 注册，不污染全局方言表。单引号字段样本嗅出的 `quotechar` 是 `'`、分隔符是逗号、`quoting` 为 `QUOTE_MINIMAL`，`reader` 正确剥掉单引号并保留字段内逗号。`closed_loop_sniff_whitelist_and_shape_gate_blocks_bad=true` 把四层防线封装成 `safe_rows`：非空字符串守卫、`delimiters` 限定逗号分号制表符竖线并捕获 `csv.Error`、`d.delimiter` 白名单复核、非空行至少 2 行且列数不少于 2 并全表列数一致。实测标准逗号带引号字段、竖线、制表符三组好样本都返回完整正确的行列表；单词乱猜、重复字母乱猜、纯空格、空串、纯空行、19 好 1 坏错列混入样本、无分隔单列样本、首行两列后全一列的畸形文本共 8 组坏输入全部返回 None 拦截，闭环验证通过。

## 注意事项与适用边界

- `sniff` 正常返回方言对象不代表嗅探成功，无分隔单词可能把字母当分隔符，必须传 `delimiters` 白名单并核对列形状。
- `preferred` 只用于多个一致候选平局时排序，不能用来限制候选池；`delimiters` 传空列表或空字符串会一律抛 `csv.Error`。
- `has_header` 内部会自行调用无白名单限制的 `sniff` 并可能抛 `csv.Error`，同时只统计前 21 个数据行且按字符串长度投票。
- 从无引号样本嗅出的方言 `doublequote` 常为 False，跨数据块复用到含双引号转义的文本会产生错列，需逐块确认或显式指定 True。

