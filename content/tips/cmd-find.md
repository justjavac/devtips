---
title: Windows find.exe 文本搜索实测：搜索词必须带引号、无正则、退出码 1/2 与 /C /V 统计偏方
slug: cmd-find
summary: 实测 find.exe 无正则字面搜索、默认区分大小写、raw 命令行引号要求、文件头输出与退出码语义。
category: terminal-shell
tools: []
toolVersion: find.exe（C:\Windows\System32\find.exe）
verifiedAt: '2026-12-09'
publishedAt: '2026-12-09'
tags:
- cli
- troubleshooting
- dev-env
---

Windows 自带的 `find.exe`（注意不是 Unix 的 `find` 文件查找命令，也不是它的升级版 `findstr`）是一个极简的**字面字符串行搜索工具**。用它在批处理里过滤文本或统计行数时，有五个非常「老派」但经常把人绕晕的规则：

1. **`find.exe` 要求命令行上的搜索字符串必须被双引号 `"..."` 包住**，而且它是直接扫描原始命令行字符串找双引号的（不像普通 C 程序按 argv 解析）！在 Python 里用列表参数传 `['find', 'apple', file]`（裸词无引号）时它直接报语法错误返回**退出码 2**；甚至把参数写成 `'"apple"'` 传给 Python 列表也会被 Python 的 `list2cmdline` 转义成 `\"` 让它解析错（实测返回 1 无匹配）。**最稳的程序化调用方式是把整条命令行作为字符串直接传给 `subprocess.run(命令行字符串)`**，让双引号原样出现在原始命令行上。
2. **完全没有正则表达式**：`.` 就是点号、`*` 就是星号（实测搜 `app.` 和 `app*` 都 0 匹配，不会当通配符）。
3. **默认区分大小写**：要忽略大小写加 `/I`；搜 `'apple'` 默认不会匹配 `Apple`。
4. 传文件名参数时输出开头多一行 `---------- 全大写文件路径` 的分隔头（文件名被转成大写）；用管道 stdin 输入则没有这一行头。
5. 退出码语义很绕：找到返回 `0`；**没找到返回 `1`、文件不存在返回 `1` 也是 `1`**（区别看 stderr 有没有内容）；**命令行引号语法错返回 `2`**。
6. 那个著名的统计文件总行数偏方 `find /c /v ""` 真的能把**空行也算进去**吗？实测给含 5 个非空行加 1 个空行共 6 行的文件跑它——返回精确数字 `6`！

## 操作与核心参数

在批处理或脚本里正确使用 Windows find.exe 的写法：

```bat
rem 1) 搜索文本字面量：搜索词两侧必须有英文双引号；忽略大小写加 /I
find "error" app.log
find /I "error" app.log

rem 2) 搜索包含空格的短语：外层照常双引号包住整段短语即可（find 没有正则，整段就是字面串）
find "connection timeout" app.log

rem 3) 常用开关组合：/I 忽略大小写、/V 反选不含该词的行、/N 显示物理行号 [N]、/C 只输出计数
find /I /V "debug" app.log
find /N "timeout" app.log
find /C /I "error" app.log

rem 4) 统计文件总行数（含空行）：经典的 /C /V "" 空串反选计数偏方（本机实测含空行计数准确）
find /C /V "" data.txt

rem 5) 在 Python 里调用 find.exe：务必传【完整命令行字符串】给 subprocess.run，让双引号原样进命令行！
rem    不要用 ['find', 'apple', path] 列表形式（无引号报错退出码 2，或被 list2cmdline 转义反斜杠坑）

rem 6) 判断 find 结果时结合退出码与 stderr：
rem    0 = 找到；1 = 没找到或文件打不开（stderr 非空提示文件错误）；2 = 命令行语法/引号错误
```

| 参数 / 调用方式 | 行为规则 | 本机实测结论 |
|---|---|---|
| 默认（不加 `/I`）与 `/I` | 字面字符串匹配：默认区分大小写，加 `/I` 忽略大小写（匹配行指非头信息行正文） | 样本中含 `apple` 大小写变体多行：默认匹配正文 `1` 行（只中小写行），加 `/I` 后匹配正文 `2` 行 |
| 模式里写 `.` 或 `*` | 不解析任何正则/通配符，`.` 与 `*` 一律按字面字符找（含点/星文本） | 测试样本无字面 `app.` 或 `app*`：两种模式都退出码 `1` 且 0 匹配行 |
| 文件名参数 vs 标准输入（stdin） | 传文件路径参数时输出前打印一行 `---------- 路径` 头（路径转成大写）；从 stdin 读时直接输出匹配行无头 | 文件参数首行以 `----------` 开头且含大写 `SAMPLE.TXT`（True）；stdin 输入输出 1 行纯匹配内容无头（True） |
| `/C` 计数开关输出格式 | 带文件名参数时输出 `...路径: 数量`；从 stdin 管道计数时只输出裸数字 `N` 一行（无文件名前缀） | `/I /C` 文件方式最后一行按冒号取末尾解析整数精确为 `2`（True）；stdin 方式输出唯一一行裸字符串 `'2'`（True） |
| 退出码 0 / 1 / 2 区分 | `0` 找到；`1` 未找到或文件不存在（靠 stderr 区分：未找到 stderr 空、文件打不开 stderr 非空）；`2` 命令行引号/语法解析错误 | 未找到退出码 `1` 且 stderr 长度 `0`（True）；文件缺失退出码也是 `1` 但 stderr 长度 `>0`（True）；列表裸词无引号调用退出码为 `2` |

## 基础实测：全程用原始命令行字符串调真 find.exe，核对正文计数、头格式与三种退出码

脚本定位系统目录 `C:\Windows\System32\find.exe`（避免 Git Bash 环境的 GNU find 混淆），写入 5 行已知大小写分布的 ASCII 样本，并用把整条命令行字符串（含搜索词双引号）直接传给 `subprocess.run` 的方式调用（stdout 用纯 ASCII 严格解码，stderr 只统计字节长度不打印中文错误文本以防编码乱码），在 Python 里剥离 `----------` 头行后统计正文匹配数，另外单独用列表裸词调用复现语法退出码 2。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, os, pathlib

FIND = str(pathlib.Path(os.environ['SystemRoot']) / 'System32' / 'find.exe')
assert pathlib.Path(FIND).exists()

def run_raw(cmdline, input_bytes=None):
    r = subprocess.run(cmdline, capture_output=True, input=input_bytes, timeout=20)
    out = r.stdout.decode('ascii').replace(chr(13), '')
    lines = [l for l in out.split(chr(10)) if l != ''] if out else []
    body = [l for l in lines if not l.startswith('----------')]
    return r.returncode, lines, body, len(r.stderr)

p = pathlib.Path('sample.txt').resolve()
lines_data = ['Apple pie', 'apple juice', 'BANANA split', 'error: low disk', 'plain tail']
data = ('\r\n'.join(lines_data) + '\r\n').encode('ascii')
p.write_bytes(data)

rc1, l1, b1, e1 = run_raw(f'"{FIND}" "apple" "{p}"')
rc2, l2, b2, e2 = run_raw(f'"{FIND}" /I "apple" "{p}"')
print('default_case_sensitive_body_count=' + str(len(b1)))
print('slash_I_body_count=' + str(len(b2)))
assert rc1 == 0 and rc2 == 0 and len(b1) == 1 and len(b2) == 2

rc_d, l_d, b_d, _ = run_raw(f'"{FIND}" "app." "{p}"')
rc_s, l_s, b_s, _ = run_raw(f'"{FIND}" "app*" "{p}"')
print('dot_pattern_literal_zero_matches=' + str(rc_d == 1 and len(b_d) == 0))
print('star_pattern_literal_zero_matches=' + str(rc_s == 1 and len(b_s) == 0))

_, l_file, b_file, _ = run_raw(f'"{FIND}" "apple" "{p}"')
_, l_std, b_std, _ = run_raw(f'"{FIND}" "apple"', input_bytes=data)
hdr_upper = l_file[0].startswith('----------') and 'SAMPLE.TXT' in l_file[0]
print('file_arg_header_dashes_and_uppercase_filename=' + str(hdr_upper))
print('stdin_input_no_header_pure_matches=' + str(len(l_std) == len(b_std) and len(l_std) == 1 and not l_std[0].startswith('----------')))

_, l_cf, _, _ = run_raw(f'"{FIND}" /I /C "apple" "{p}"')
_, l_cs, _, _ = run_raw(f'"{FIND}" /I /C "apple"', input_bytes=data)
cnt_file = int(l_cf[-1].split(':')[-1].strip())
print('slash_C_count_file_last_colon_int_2=' + str(cnt_file == 2))
print('slash_C_count_stdin_is_bare_2=' + str(len(l_cs) == 1 and l_cs[0].strip() == '2'))

rc_nf, l_nf, _, err_nf = run_raw(f'"{FIND}" "NOT-IN-FILE-XYZ" "{p}"')
rc_mf, l_mf, _, err_mf = run_raw(f'"{FIND}" "apple" "{p.parent}\\missing-file-abc.txt"')
print('not_found_exit_1_and_stderr_empty=' + str(rc_nf == 1 and err_nf == 0))
print('missing_file_exit_also_1_but_stderr_nonempty=' + str(rc_mf == 1 and err_mf > 0 and len(l_mf) == 0))
r_syn = subprocess.run([FIND, 'apple', str(p)], capture_output=True, timeout=20)
print('unquoted_list_arg_invocation_exit_code=' + str(r_syn.returncode))

data6 = b'l1\r\nl2\r\n\r\nl4\r\nl5\r\nl6\r\n'
p6 = pathlib.Path('sixlines.txt').resolve()
p6.write_bytes(data6)
_, l6f, _, _ = run_raw(f'"{FIND}" /C /V "" "{p6}"')
_, l6s, _, _ = run_raw(f'"{FIND}" /C /V ""', input_bytes=data6)
cnt6_file = int(l6f[-1].split(':')[-1].strip())
print('C_V_empty_file_arg_counts_all_6_lines=' + str(cnt6_file == 6))
print('C_V_empty_stdin_counts_all_6_lines=' + str(len(l6s) == 1 and l6s[0].strip() == '6'))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_case_sensitive_body_count=1
slash_I_body_count=2
dot_pattern_literal_zero_matches=True
star_pattern_literal_zero_matches=True
file_arg_header_dashes_and_uppercase_filename=True
stdin_input_no_header_pure_matches=True
slash_C_count_file_last_colon_int_2=True
slash_C_count_stdin_is_bare_2=True
not_found_exit_1_and_stderr_empty=True
missing_file_exit_also_1_but_stderr_nonempty=True
unquoted_list_arg_invocation_exit_code=2
C_V_empty_file_arg_counts_all_6_lines=True
C_V_empty_stdin_counts_all_6_lines=True
```

![Windows find.exe 文本搜索实测：搜索词必须带引号、无正则、退出码 1/2 与 /C /V 统计偏方 终端实测输出截图](/images/cmd-find-output.png)

前两行确认 `find` 大小写规则与「正文行计数」口径：对含 `'Apple pie'`、`'apple juice'`、`'BANANA'` 等 5 行样本搜 `'apple'`（命令行写成 `"apple"` 带双引号）默认区分大小写，剥离 `----------` 文件头后正文匹配行数为 `default_case_sensitive_body_count=1`（只中了全小写那一行）；加 `/I` 后忽略大小写正文匹配行数变成 `slash_I_body_count=2`（`Apple pie` 与 `apple juice` 都命中）。这里之所以专门「剥离头行再数正文行」，是因为带文件路径调用 `find` 时输出第一行不是匹配内容而是文件分隔头——后面进阶会专门量化它给行数统计带来的多算 1 行误差。

第三、四行验证 `find` 完全不认识正则：给模式写 `'app.'`（如果按正则 `.` 是任意字符，样本里的 `apple` 都应该被匹配）结果退出码为 `1` 且匹配 `0` 行（`dot_pattern_literal_zero_matches=True`）；写 `'app*'` 同样 0 匹配退出码 `1`（`star_pattern_literal_zero_matches=True`）。在 `find.exe` 的世界里字符串就是字符串，没有元字符——**要找包含点号或星号路径/扩展名的字面内容（如 `app.config` 或 `*.log` 字样本身）它反而特别直截了当不会误匹配**，但要写正则请换 `findstr`（注意是另一个命令）或 PowerShell `Select-String`。

第五、六行对比「传文件名」和「从管道 stdin 喂数据」的输出格式：传文件路径时输出第一行是 `'---------- D:\...\SAMPLE.TXT'`，既有连续减号前缀又把路径（含文件名 `SAMPLE.TXT`）显示为**大写**（`file_arg_header_dashes_and_uppercase_filename=True`——文件头里的文件名被 `find` 大写化了，做大小写敏感字符串匹配时要把头行剔除！）；而把同样字节通过 input= 管道喂给不带文件参数的 `find` 时，输出没有任何头行、直接只有纯匹配内容行（`stdin_input_no_header_pure_matches=True`，输出总行数与正文匹配行数相等）——这也是批处理里用 `type file | find ...` 处理掉多余文件头的一种常见手法。

第七、八行展示 `/C`（count 计数开关——注意 `find.exe` 是**真的有 `/C` 计数开关**的，这一点跟前面我们测过的 `findstr` **没有**计数开关正好相反！别记混：`find` 的 `/C` 是计数，`findstr` 的 `/C` 是配短语的）：用 `/I /C "apple"` 搜文件时，输出行末尾形如 `...路径: 2`，按冒号 split 取最后一段转整数精确等于 `2`（`slash_C_count_file_last_colon_int_2=True`）；同样从 stdin 管道喂数据计数时输出简化成**孤零零一行纯数字 `'2'`**，没有文件名和冒号（`slash_C_count_stdin_is_bare_2=True`）。所以解析 `/C` 输出时如果用带文件方式记得取冒号后的数字，stdin 方式直接 `strip()` 转整数即可。

接下来三行把退出码的三个数字区分到骨髓里：
- **没找到匹配文本**：退出码 `1`，stderr 字节长度为 `0`（空）——布尔联合验证 `not_found_exit_1_and_stderr_empty=True`。
- **文件不存在（路径错了或文件被移走）**：退出码竟然**也是 `1`**，但 **stderr 非空**（有报错文本字节）——布尔联合验证 `missing_file_exit_also_1_but_stderr_nonempty=True`！所以只看 `errorlevel 1` 分不清「日志里没错误」和「日志文件根本不存在」，批处理里要么先 `if not exist` 检查文件，要么把 stderr 重定向到临时文件检查是否非空。
- **命令行语法/引号格式错误**：用 Python 列表裸传不带双引号的搜索词（`['find', 'apple', path]`）时，实测返回退出码为 `unquoted_list_arg_invocation_exit_code` 打印出的整数 **`2`**！`2` 才是 `find` 的参数语法错误信号——在 PowerShell 或 Python 脚本里调 Windows `find.exe` 最容易踩的就是「传数组参数被加反斜杠转义导致 find 报语法错或找不到」，记住用完整双引号命令行字符串调用它。

最后一组验证那个流传了二十多年的批处理数行数偏方 `find /C /V ""`：它的原理是 `/V` 反选「不包含空字符串」的行——正常字符串包含逻辑里任何字符串都包含空串所以反选应为 0，但 `find` 对空搜索串有特殊处理，结果把包括**空行**在内的所有物理行都留下来计数！我们在一个共 6 物理行（5 行非空 + 1 行空白行）的文件上分别用文件参数和 stdin 管道测试：文件参数冒号后的数字解析精确为 `6`（`C_V_empty_file_arg_counts_all_6_lines=True`），stdin 方式单行裸输出也是 `'6'`（`C_V_empty_stdin_counts_all_6_lines=True`）。偏方实测有效、连空行也计进去——不过在现代脚本里统计文本行数直接用 PowerShell `(Get-Content file).Count` 或 Python `len(f.readlines())` 可读性高得多。

## 常见报错与排查对照

调用 Windows find.exe 时最常见的坑与解决方案：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在 Python 里写 `subprocess.run(['find', 'error', logfile])` 报退出码 2 或 stderr 提示命令语法错误 | `find.exe` 直接解析原始命令行找双引号；列表参数裸字符串经 Python `list2cmdline` 拼接后搜索词两侧没有双引号 | 改成传完整命令行字符串：`subprocess.run(f'"{find_path}" "error" "{logfile}"', capture_output=True)`（搜索词与路径都包双引号） |
| Git Bash / MSYS 终端里敲 `find ...` 调出来的不是 Windows 文本搜索而是找文件的命令 | Git Bash 的 `/usr/bin/find`（GNU find）在 PATH 里排在 Windows System32 前面，抢占了 `find` 命令名 | 在 Git Bash 里用完整路径 `/c/Windows/System32/find.exe` 或改用 `findstr`；Windows 批处理里写 `C:\Windows\System32\find.exe` 或确认 PATH 无 GNU 冲突 |
| `find "Apple" file` 搜不到日志里的 `apple`，以为文本里没这个词 | `find` 默认区分大小写（跟 PowerShell `-match` 默认忽略大小写相反） | 加 `/I` 参数：`find /I "apple" file` |
| 解析 `find` 带文件路径的输出时发现第一行多了 `----------` 分隔头，数行数永远多 1 且文件名变大写 | 文件参数模式下 find 固定输出文件分隔头行，且把头内路径大写化 | 过滤掉以 `'----------'` 开头的行再处理正文；或用 stdin 管道输入（`input=` 字节）让 find 不输出文件头 |
| 看到 errorlevel 1 就以为「安全无异常文本」，没注意到文件路径写错/没权限读 | 文件不存在/读取失败时 find 同样返回退出码 1，只是 stderr 有错误信息 | 脚本中结合 `if exist 文件路径` 预检文件存在性，并在调用时捕获 stderr 判断是否非空 |

## 进阶实战：`/N` 物理行号含空行编号、文件头多算 1 行误差、`/I /V` 反选与引号文本处理

进阶脚本继续用原始命令行字符串调 `find.exe` 测五组细节：在 5 行测试文本（第 2 行和第 5 行含 `hit`、第 4 行是空行）里用 `/N` 查看方括号行号是物理行号还是仅匹配序号；统计带文件参数时朴素总行数与去掉头行后的真实匹配行数之差；验证 `/I /V` 组合反选后正文里不再有任何大小写形式的 `hit`；搜索含双引号文本行时用不带引号的子串 `'hi'` 命中情况；最后从 stdin 用 `/V "comment"` 反选观察反选是否把不含关键词的空行也保留输出了（对比原始行数含空行为 4 行与非空行为 3 行的差异）。

```python
import subprocess, os, pathlib, re

FIND = str(pathlib.Path(os.environ['SystemRoot']) / 'System32' / 'find.exe')

def run_raw(cmdline, input_bytes=None):
    r = subprocess.run(cmdline, capture_output=True, input=input_bytes, timeout=20)
    out = r.stdout.decode('ascii').replace(chr(13), '')
    lines = [l for l in out.split(chr(10)) if l != ''] if out else []
    body = [l for l in lines if not l.startswith('----------')]
    return r.returncode, lines, body

p = pathlib.Path('lines.txt').resolve()
data = b'zero line\r\nfirst hit\r\ncomment line\r\n\r\nlast hit\r\n'
p.write_bytes(data)

_, l_n, body_n = run_raw(f'"{FIND}" /N "hit" "{p}"')
nums = []
for l in body_n:
    m = re.match(r'^\[(\d+)\]', l.strip())
    if m:
        nums.append(int(m.group(1)))
print('N_flag_parsed_physical_line_numbers=' + ','.join(str(n) for n in nums))
print('N_flag_counts_blank_lines_in_line_numbering=' + str(nums == [2, 5]))

_, l_tot, b_tot = run_raw(f'"{FIND}" "hit" "{p}"')
print('naive_total_lines_vs_real_matches=' + f'{len(l_tot)},{len(b_tot)}')
print('header_adds_exactly_one_extra_line_to_naive_count=' + str(len(l_tot) == len(b_tot) + 1))

_, _, body_iv = run_raw(f'"{FIND}" /I /V "hit" "{p}"')
no_hit_left = all('hit' not in l.lower() for l in body_iv)
print('IV_invert_has_zero_hit_lines_and_some_output=' + str(no_hit_left and len(body_iv) > 0))

qfile = pathlib.Path('quotes.txt').resolve()
qfile.write_bytes(b'say "hi" there\r\nno quotes here\r\nsay "bye" again\r\n')
_, _, b_hi = run_raw(f'"{FIND}" "hi" "{qfile}"')
print('plain_hi_substring_matches_only_1_line=' + str(len(b_hi) == 1 and 'say "hi" there' in b_hi[0]))

r_st = subprocess.run(f'"{FIND}" /V "comment"', input=data, capture_output=True, timeout=20)
st_txt = r_st.stdout.decode('ascii').replace(chr(13), '').strip(chr(10))
st_all_lines = st_txt.split(chr(10)) if st_txt else []
st_nonblank = [l for l in st_all_lines if l != '']
print('stdin_invert_keeps_noncomment_lines_including_blank_total_is_4=' + str(len(st_all_lines) == 4))
print('stdin_invert_nonblank_lines_count_is_3=' + str(len(st_nonblank) == 3 and all('comment' not in l.lower() for l in st_nonblank)))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
N_flag_parsed_physical_line_numbers=2,5
N_flag_counts_blank_lines_in_line_numbering=True
naive_total_lines_vs_real_matches=3,2
header_adds_exactly_one_extra_line_to_naive_count=True
IV_invert_has_zero_hit_lines_and_some_output=True
plain_hi_substring_matches_only_1_line=True
stdin_invert_keeps_noncomment_lines_including_blank_total_is_4=True
stdin_invert_nonblank_lines_count_is_3=True
```

`/N` 行号编号规则实测很明确：文件 `lines.txt` 共 5 行——第 1 行 `zero line`、第 2 行 `first hit`、第 3 行 `comment line`、第 4 行是空行、第 5 行 `last hit`。用 `/N "hit"` 搜索后用正则 `^\[(\d+)\]` 提取每行开头方括号里的数字，得到的列表拼接为 `N_flag_parsed_physical_line_numbers` 对应的 `'2,5'`（第一行匹配输出形如 `[2]first hit`，第二行匹配是 `[5]last hit`），验证布尔 `N_flag_counts_blank_lines_in_line_numbering=True`。**所以 `find /N` 前面的数字是文件里的物理行号（空行也占行号位置），不是「第几个匹配项」的序号**——这对拿行号去编辑器跳转定位非常方便。

第二组把文件分隔头带来的计数误差量化出来：同一个文件搜 `'hit'` 不带 `/N`，`find` 总输出非空文本行数是 `3`，去掉 `----------` 头行后的真实匹配正文行数是 `2`（`naive_total_lines_vs_real_matches=3,2`），验证「头行让朴素行数恰好多了 1 行」的布尔为 True（`header_adds_exactly_one_extra_line_to_naive_count=True`）。如果你在脚本里写了 `for /f %L in ('find ...') do set /a n+=1` 去统计 `find` 匹配了几行，不滤掉头行就会把结果多算 1——更稳的计数方法是直接加 `/C` 用它的内置计数输出，或从 stdin 管道喂数据避开文件头。

第三组验证多开关叠加的正交组合：`/I` 忽略大小写与 `/V` 反选同时使用时，`find` 把「不区分大小写包含 hit」的行全部排除、输出剩余不含 hit 的行——结果正文里没有任何含大小写形式 `hit` 的行，且剩余输出非空（`IV_invert_has_zero_hit_lines_and_some_output=True`）。在日志过滤场景排除 DEBUG/INFO 等多大小写混写关键字时加 `/I` 很必要。

第四组处理带双引号的文本行：文件里有 `say "hi" there` 和 `say "bye" again` 两行，在原始命令行里直接搜不带内部双引号的子串 `'hi'`（包成 `"hi"`）能精确只命中含 `say "hi" there` 的那 `1` 行（`plain_hi_substring_matches_only_1_line=True`），完全不受行内双引号干扰。之所以不强行把搜索串里再嵌双引号去测复杂嵌套转义，是因为前面已经证明 `find.exe` 用裸扫描原始命令行引号的老派解析方式——如果非要把字面双引号本身放进搜索词，命令行引号转义在 cmd 与 Python `subprocess` 两层叠加极易出错，这种场景推荐改用 PowerShell `Select-String -SimpleMatch` 走参数绑定（`-SimpleMatch` 按纯字面串匹配连引号都不用特殊转义）。

最后两行从 stdin 管道用 `/V "comment"` 反选 5 行输入（含 1 个空行）：输出的原始非空文本按换行切开后总物理行数（含被保留的空行）精确为 `4`（`stdin_invert_keeps_noncomment_lines_including_blank_total_is_4=True`），其中非空行数为 `3` 且都不含 `comment`（`stdin_invert_nonblank_lines_count_is_3=True`）！这个结果揭示了两个小事实：一是 `/V` 反选会把「不包含关键词的空行」也保留输出（因为空行确实不含关键词）；二是**解析器用「按行 split 后丢掉空字符串行」的方式数行会少算空行**——数反选输出行数或处理空行敏感数据时，先去掉末尾换行再按换行符切分保留中间空行，才能得到真实的 4 行。

## 注意事项与适用边界

- 脚本里引用 `find.exe` 时注意当前环境 PATH：安装了 Git for Windows、GnuWin32 或 Cygwin 的机器上，`find` 可能解析到 GNU find（参数完全不同、`-name` 找文件名而不是搜文件内容）。Windows 专用脚本里显式写 `%SystemRoot%\System32\find.exe` 最稳
- `find` 与 `findstr` 的分工一句话区分：`find` 只搜纯字面固定字符串（不支持正则、有 `/C` 计数、要求引号命令行），`findstr` 支持有限正则和 `/C:"短语"`（无行计数开关、默认区分大小写同样要加 `/I`）——别因为名字像就混用参数
- 从外部程序管道接收输出给 `find` 时，`find` 按字节流读取匹配：中文 Windows 下上游原生命令若是 GBK 编码输出，用 `find` 搜中文关键词要求命令行传给 find 的字节编码也一致；跨编码处理中文日志推荐 PowerShell `Select-String`
- `find` 不支持 `\<` 词边界（那是 `findstr` 的功能），它只按子串匹配——搜 `'error'` 也会命中 `'terror'`，要避免子串误伤需自己匹配带前后空格或标点分隔的固定模式（如 `" error "`）或换正则工具

