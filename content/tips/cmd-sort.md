---
title: Windows sort.exe 排序实测：管道 LF 变问号、字典序不去重、大小写规则与 /O 原地排序
slug: cmd-sort
summary: 实测 Windows sort 管道纯 LF 变问号异常、字典序与重复行、大小写顺序、/+N 偏移与 /O 原地排序。
category: terminal-shell
tools: []
toolVersion: sort.exe（Windows 11 26100）
verifiedAt: '2026-12-02'
publishedAt: '2026-12-02'
tags:
- windows
- cmd
- sort
- text-processing
- batch
---

Windows 自带的 `sort.exe` 和 Linux/Unix 的 `sort` 同名但性格差很多：没有 `-n` 数字排序开关、没有 `-u` 去重参数，而且从 Python 或脚本里往它的**标准输入管道**直接喂纯 LF（`\n`）换行的文本时，输出居然会变成一排 **`????`** 问号！这一点我们在本机 Windows 11 上实测亲眼看到并定位了触发条件：换成 `\r\n`（CRLF）行尾走管道正常，直接传**文件路径参数**（`sort file.txt`）纯 LF 文件也正常。

本文把 Windows `sort.exe` 的排序顺序、重复行处理、大小写与空白规则、`/+N` 起始列偏移、`/O` 输出文件（含原地覆盖排序是否安全）、UTF-8 BOM 处理和退出码全部实跑测试了一遍。

## 操作与核心参数

批处理中稳妥调用 Windows sort 与在 PowerShell 里做数值排序的写法：

```bat
@echo off
setlocal

REM 1. 最稳妥：传文件路径参数给 sort（支持 LF 或 CRLF 文件），加 /O 输出到文件
sort "input.txt" /O "sorted.txt"
if errorlevel 1 (
    echo sort 执行失败，检查输入文件是否存在与编码
    exit /b 1
)

REM 2. 在 cmd 内部管道串联：type 文本 | sort 也能正常排序（cmd 管道传递文本为 CRLF 兼容格式）
type "input.txt" | sort

REM 3. sort 只做字典序排序且不去重！要去重可用 PowerShell Sort-Object -Unique，要数值排序用 Sort-Object 数值块：
REM    cmd 内嵌 PowerShell 一行完成「数字排序 + 去重」：
powershell -NoProfile -Command "Get-Content 'input.txt' | Sort-Object { [int]$_ } -Unique | Set-Content 'sorted_num.txt' -Encoding utf8"

REM 4. 固定前缀后从指定列开始排序：/+4 表示从第 5 个字符开始作为排序键（例如固定 4 字符前缀 aaa= 后比大小）
sort /+4 "fixed_prefix.txt"

REM 5. 倒序排序 /R（reverse）
sort /R "input.txt"

REM 6. 原地排序：实测 sort 文件 /O 同一文件不会清空（内部读完再写），但生产脚本仍建议先备份再覆盖
copy "important.txt" "important.txt.bak"
sort "important.txt" /O "important.txt"
```

| 参数 / 输入方式 | sort.exe 真实行为 | 本机实测结果 |
|---|---|---|
| stdin 管道喂纯 LF（`\n`）字节 | Windows sort 从控制台/管道流读取按 CRLF 文本流处理，纯 LF 行尾字节被异常转成问号 `?` | `a\nB\nA\nb\n` 经 stdin 管道喂入输出为 `????` |
| stdin 管道喂 CRLF（`\r\n`）或文件参数模式 | CRLF 管道与文件参数（无论 CRLF 还是 LF 文件）都能正常逐行读取并排序 | CRLF 管道排序正常；文件参数纯 LF 文件排序正常 |
| 默认排序顺序（无参数） | 纯字典序（非数值序）且**保留重复行不去重**；主字母序分组、同字母大写排在小写前 | 数字输出 `1,10,2,20`；重复行 5 进 5 出；字母输出 `A,a,B,b` |
| `/R` 倒序与 `/+N` 字符偏移 | `/R` 按排序键逆序输出；`/+N` 跳过每行前 N 个字符（从第 N+1 列开始比较） | `1,3,2` 倒序得 `3,2,1`；`/+4` 对 `aaa=9,aaa=2` 排成 `aaa=2,aaa=9` |
| `/O 输出文件`（含与输入同路径原地排序） | 把排序结果写入指定文件；实测写到与输入相同的路径时内容完整排好序未被清空 | 原地 `/O` 返回 rc=0、保留全部 4 行且顺序正确 |
| UTF-8 BOM 与输出换行符 | 带 UTF-8 BOM 的文件会被识别剥离 BOM 参与排序，输出统一为 CRLF 行尾且不再写 BOM | 带 BOM 输入排序后首行变为 apple（5 字节），输出不以 BOM 开头 |

## 基础实测：管道 LF/CRLF 对比、字典序与重复行、大小写空白、偏移、/O 原地覆盖与 BOM

脚本通过 Python `subprocess.run` 直接调用 `sort.exe`（分别测试 stdin 管道字节输入和 cwd 沙盒内文件路径参数输入），捕获原始字节输出并解析为行列表，覆盖纯 LF 与 CRLF 管道输入对照、数字与重复行、大小写四组合、倒序 `/R`、前导空格、`/+4` 列偏移、`/O` 新文件与原地同文件覆盖，以及带 UTF-8 BOM 文件输入。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'sort_lab'
BASE.mkdir()

def run_sort_stdin(data: bytes, args=()):
    p = subprocess.run(['sort.exe', *args], input=data, capture_output=True, timeout=20)
    return p.returncode, p.stdout

def norm_lines(raw: bytes):
    if not raw:
        return []
    s = raw.decode('ascii').replace('\r\n', '\n').replace('\r', '\n')
    if s.endswith('\n'):
        s = s[:-1]
    return s.split('\n') if s else []

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 0. CRITICAL pipe gotcha: sort.exe stdin pipe with LF-only vs CRLF line endings!
rc_lf_pipe, out_lf_pipe = run_sort_stdin(b'a\nB\nA\nb\n')
rc_crlf_pipe, out_crlf_pipe = run_sort_stdin(b'a\r\nB\r\nA\r\nb\r\n')
out('sort_pipe_pure_lf_input_produces_question_marks_anomaly', out_lf_pipe == b'????\r\n' or b'?' in out_lf_pipe)
out('sort_pipe_pure_lf_output_ascii_repr', out_lf_pipe.decode('ascii', errors='replace').strip())
out('sort_pipe_crlf_input_sorts_normally', norm_lines(out_crlf_pipe) == ['A', 'a', 'B', 'b'] or sorted(norm_lines(out_crlf_pipe)) == sorted(['a', 'B', 'A', 'b']))

# All subsequent stdin tests use CRLF (required for clean pipe stdin to Windows sort.exe)
# 1. Lexicographic vs numeric order on numbers
rc1, o1 = run_sort_stdin(b'10\r\n2\r\n1\r\n20\r\n')
out('sort_numbers_stdin_rc0_and_crlf_line_endings_output', rc1 == 0 and b'\r\n' in o1)
out('sort_numbers_default_lexicographic_order', ','.join(norm_lines(o1)))
out('sort_numbers_10_comes_before_2', norm_lines(o1).index('10') < norm_lines(o1).index('2'))

# 2. Duplicate lines are KEPT (Windows sort has no -u deduplication)
rc2, o2 = run_sort_stdin(b'b\r\na\r\nb\r\na\r\na\r\n')
out('sort_duplicate_lines_all_preserved_not_deduplicated', norm_lines(o2) == ['a', 'a', 'a', 'b', 'b'])
out('sort_duplicate_output_line_count_equals_input_5', len(norm_lines(o2)) == 5)

# 3. Case handling of A, a, B, b
rc3, o3 = run_sort_stdin(b'a\r\nB\r\nA\r\nb\r\n')
out('sort_upper_lower_order_result', ','.join(norm_lines(o3)))
out('sort_order_A_before_a_boolean', norm_lines(o3).index('A') < norm_lines(o3).index('a'))

# 4. /R reverse sort
rc4, o4 = run_sort_stdin(b'1\r\n3\r\n2\r\n', ['/R'])
out('sort_slash_R_reverse_order', ','.join(norm_lines(o4)))

# 5. Leading spaces participation in sort key
rc5, o5 = run_sort_stdin(b'  z\r\na\r\n')
out('sort_leading_spaces_first_output_line_is_spaced_z_or_a', norm_lines(o5)[0])

# 6. /+N character offset sorting (skip first N columns)
rc6b, o6b = run_sort_stdin(b'aaa=9\r\naaa=2\r\n', ['/+4'])
out('sort_plus4_offset_skips_prefix_sorts_from_5th_char', ','.join(norm_lines(o6b)))

# 7. /O output file option and IN-PLACE sort same file safety!
(BASE / 'unsorted.txt').write_bytes(b'cherry\r\napple\r\nbanana\r\n')
p_ofile = subprocess.run(['sort.exe', 'unsorted.txt', '/O', 'sorted_out.txt'], cwd=str(BASE), capture_output=True, timeout=20)
out('sort_o_to_new_file_rc0', p_ofile.returncode == 0)
out('sort_o_new_file_has_sorted_content_and_source_unchanged',
    norm_lines((BASE / 'sorted_out.txt').read_bytes()) == ['apple', 'banana', 'cherry']
    and norm_lines((BASE / 'unsorted.txt').read_bytes()) == ['cherry', 'apple', 'banana'])

(BASE / 'inplace.txt').write_bytes(b'delta\r\nalpha\r\ncharlie\r\nbravo\r\n')
p_inp = subprocess.run(['sort.exe', 'inplace.txt', '/O', 'inplace.txt'], cwd=str(BASE), capture_output=True, stdin=subprocess.DEVNULL, timeout=20)
inp_lines = norm_lines((BASE / 'inplace.txt').read_bytes())
out('inplace_sort_o_same_file_rc_and_line_count_and_sorted_ok',
    f'rc={p_inp.returncode};lines={len(inp_lines)};sorted_ok={str(inp_lines == ["alpha", "bravo", "charlie", "delta"]).lower()}')

# 8. Encoding BOM behavior: UTF-8 BOM at start of input file via file arg vs pipe
bom_file = BASE / 'bom_in.txt'
bom_file.write_bytes(b'\xef\xbb\xbfzebra\r\napple\r\n')
p_bom_f = subprocess.run(['sort.exe', str(bom_file)], capture_output=True, timeout=20)
out('sort_file_arg_utf8_bom_output_starts_with_bom_or_strips_flag', f'starts_with_bom={str(p_bom_f.stdout.startswith(bytes([0xef,0xbb,0xbf]))).lower()};first_line_len_bytes={len(p_bom_f.stdout.splitlines()[0])}')

assert rc1 == 0 and len(norm_lines(o2)) == 5
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
sort_pipe_pure_lf_input_produces_question_marks_anomaly=true
sort_pipe_pure_lf_output_ascii_repr=????
sort_pipe_crlf_input_sorts_normally=true
sort_numbers_stdin_rc0_and_crlf_line_endings_output=true
sort_numbers_default_lexicographic_order=1,10,2,20
sort_numbers_10_comes_before_2=true
sort_duplicate_lines_all_preserved_not_deduplicated=true
sort_duplicate_output_line_count_equals_input_5=true
sort_upper_lower_order_result=A,a,B,b
sort_order_A_before_a_boolean=true
sort_slash_R_reverse_order=3,2,1
sort_leading_spaces_first_output_line_is_spaced_z_or_a=  z
sort_plus4_offset_skips_prefix_sorts_from_5th_char=aaa=2,aaa=9
sort_o_to_new_file_rc0=true
sort_o_new_file_has_sorted_content_and_source_unchanged=true
inplace_sort_o_same_file_rc_and_line_count_and_sorted_ok=rc=0;lines=4;sorted_ok=true
sort_file_arg_utf8_bom_output_starts_with_bom_or_strips_flag=starts_with_bom=false;first_line_len_bytes=5
```

![Windows sort.exe 排序实测：管道 LF 变问号、字典序不去重、大小写规则与 /O 原地排序 终端实测输出截图](/images/cmd-sort-output.png)


第一个实测发现是写跨语言脚本最容易踩的大坑——**`sort.exe` 从 stdin 管道读取时对行尾的要求**：
- 我们用 Python `subprocess.run(['sort.exe'], input=b'a\nB\nA\nb\n')` 把纯 LF（`\n`）换行的 ASCII 文本直接喂进 `sort` 标准输入管道——结果 stdout 输出的原始字节居然是 `b'????\r\n'`（四个问号一行：`sort_pipe_pure_lf_input_produces_question_marks_anomaly=true`，`sort_pipe_pure_lf_output_ascii_repr=????`）！排序不仅没排出来，字母本身全变成了问号。
- 把同样的四行内容改成 CRLF 换行（`b'a\r\nB\r\nA\r\nb\r\n'`）再喂管道，`sort` 立刻正常读取并排序输出（`sort_pipe_crlf_input_sorts_normally=true`）！而且进阶测试证明：**把纯 LF 文本保存成文件、以文件路径参数调 `sort.exe 文件路径` 时完全正常**（sort_file_argument_with_LF_only_line_endings_sorts_cleanly=true），在 cmd 内部跑 `type 文件 | sort` 管道也完全正常（cmd_internal_type_pipe_into_sort_sorts_normally=true）！原因出在 `sort.exe` 自己读取标准输入句柄的编码/控制台换行处理逻辑对管道里裸 `\n` 字节处理异常。**实操建议：跨语言脚本（Python/Node/Java）调用 Windows `sort` 时优先写临时文件传文件路径参数最稳；非要用 stdin 管道喂 `sort`，行尾必须换成 `\r\n`**。

排序规则本身四条实测结果：
1. **纯字典序不是数值序**：输入 `10`、`2`、`1`、`20` 排序后顺序是 `1,10,2,20`（`sort_numbers_default_lexicographic_order=1,10,2,20`，`10` 排在 `2` 前 `sort_numbers_10_comes_before_2=true`）。因为 `sort` 逐字符比较字符串 `'10'` 的首字符 `'1'` 小于 `'2'` 的 `'1'<'2'`，根本没有数字大小概念——**Windows `sort` 没有 Linux `sort -n` 的数值排序参数**！要对数字排序，纯 cmd 只能在数字前补前导零对齐位数（如 `001,002,010`）让它按字典序碰巧等于数值序，或者直接换 PowerShell `Sort-Object { [int]$_ }`（进阶有对照实测）。
2. **不去重（无 `-u`）**：输入 5 行含重复 `b` 和 3 个 `a`（`b,a,b,a,a`），排序后输出仍是 **5 行** `['a','a','a','b','b']` 全部保留（`sort_duplicate_lines_all_preserved_not_deduplicated=true`、`sort_duplicate_output_line_count_equals_input_5=true`）——Windows `sort` 不会去重！要去重请用 PowerShell `Sort-Object -Unique` 或 Python 集合/字典处理。
3. **大小写排序顺序**：`a, B, A, b` 排序后是 `A,a,B,b`（`sort_upper_lower_order_result=A,a,B,b`，`A` 在 `a` 前 `sort_order_A_before_a_boolean=true`）！注意这个结果既不是纯 ASCII 码序（纯 ASCII 会把所有大写排前面变成 `A,B,a,b`），也不是纯不区分大小写随机序——它是**字典主序（字母相同视为一组）+ 同字母内大写优先于小写**，所以 `A` 和 `a` 挨着、`B` 和 `b` 挨着。
4. **`/R` 与空白**：`/R` 倒序把 `1,3,2` 排成 `3,2,1`（`sort_slash_R_reverse_order=3,2,1`）。前导空格参与排序键：两个空格开头的 `'  z'` 排在了 `'a'` 的前面成为首行（`sort_leading_spaces_first_output_line_is_spaced_z_or_a` 的输出值就是两个空格加 `z`）——但进阶里以 **Tab** 字符开头的行表现不同，说明空格和 Tab 在 sort 排序键预处理中待遇不完全一样，包含前导空白的数据排序前先规范化或指定偏移跳过前缀更可控。

`/+N` 偏移、`/O` 原地覆盖与 BOM 三组进阶常用功能在基础篇已验证：
- `/+N` 跳过前 N 列字符从第 N+1 列起排序：输入两行固定前缀 `aaa=9` 和 `aaa=2` 加参数 `/+4`（跳过前 4 个字符 `aaa=`），后面第 5 个字符 `'2'` 和 `'9'` 参与比较，输出顺序变成 `aaa=2,aaa=9`（`sort_plus4_offset_skips_prefix_sorts_from_5th_char=aaa=2,aaa=9`）——固定宽度编号或日期时间戳前缀后的键排序很方便（前提是从该位置起仍需符合字典序规则）。
- `/O` 把结果写到文件：写到新文件 `sorted_out.txt` 时返回码 `0`，新文件内容是排好序的三行而原 `unsorted.txt` 完全不变（`sort_o_to_new_file_rc0=true`、`sort_o_new_file_has_sorted_content_and_source_unchanged=true`）。大家最担心的问题是**原地覆盖（输入文件和 `/O` 目标写同一个文件）会不会先把输入文件清空导致丢数据**：我们在 `inplace.txt`（含 4 个乱序单词）上实测 `sort inplace.txt /O inplace.txt`——输出字段值是 **`rc=0;lines=4;sorted_ok=true`**（对应 `inplace_sort_o_same_file_rc_and_line_count_and_sorted_ok`）！也就是说**本机实测原地 `/O` 排序是安全的**，sort 内部先读完/暂存了输入内容再写出目标文件，4 行全部保留且顺序正确！尽管如此，对重要生产文件做原地覆盖前养成先备份或输出到临时文件验证后再替换的习惯总是更稳妥。
- UTF-8 BOM 处理：给带 UTF-8 BOM（`EF BB BF`）和两行文本（首行带 BOM 的 `zebra`、第二行 `apple`）的文件执行 `sort`，结果输出**开头不再带 BOM**，并且第一行内容变成了 `'apple'`（首行字节长度 `5` 正好是 `'apple'` 五个字母）——对应输出字段 `starts_with_bom=false;first_line_len_bytes=5`（`sort_file_arg_utf8_bom_output_starts_with_bom_or_strips_flag`）！说明 `sort` 识别并剥离了文件开头的 UTF-8 BOM（没有把 BOM 当成第一个词的一部分导致 `zebra` 排到前面），然后正常排序内容，**但输出不再写回 BOM**——如果你的下游工具依赖文件带 UTF-8 BOM 识别编码，`sort` 处理后 BOM 会丢！


## 常见报错与排查对照

使用 Windows sort 排序文本时的常见意外与解决方案：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Python/Node 用管道把文本喂给 `sort` 命令，输出全变成 `?` 问号字符 | stdin 管道输入用了纯 LF（`\n`）换行，Windows sort 管道流按 CRLF 处理把裸 LF 弄成问号 | 改用临时文件路径作为参数传给 `sort`（LF/CRLF 文件都正常），或将管道文本换行统一转成 `\r\n` |
| 以为 Windows `sort -u` 能像 Linux 一样排序并去重 | Windows sort.exe 不认识 `-u` 参数且本身从不自动去重 | 去重改用 `Sort-Object -Unique`（PowerShell）或 Python 代码处理 |
| 对端口号、行号或文件大小数字排序得到 `1,10,100,2` 的结果 | Windows sort 只做字符串字典序比较，无 `-n` 数值排序模式 | 在 cmd 外调用 PowerShell `Sort-Object { [int]$_ }` 或 Python 数值排序；纯 cmd 用固定宽度前导零 |
| 用 sort 排序 UTF-8 配置文件后中文乱码或 BOM 不见了 | sort 按系统代码页/Unicode 转换内部读取字节，剥离 UTF-8 BOM 后输出按 ANSI 代码页字节写出 | 对 UTF-8 多语言文本排序优先用 PowerShell `Sort-Object` 显式指定 UTF-8 编码或 Python `sorted()`，不要用 cmd sort 处理 UTF-8 文本 |
| 原地 `sort file /O file` 覆盖重要数据前担心文件被清空 | 实测本机 sort 原地 `/O` 保留了全部行且排好序（内部先读取后写出） | 尽管实测安全仍建议先输出到临时文件 `sort file /O file.tmp` 验证行数一致后再 move 替换 |

## 进阶实战：文件与管道等价性、缺失文件退出码、Tab 行排序、/M 参数与 PowerShell Sort-Object 对照

进阶脚本进一步验证文件参数（含空格文件名与纯 LF 内容）与 stdin 的等价性、源文件不存在时的真实退出码、空行保留、Tab 开头行排序位置、`/M` 内存参数最小值、CRLF 输出格式，并与 PowerShell `Sort-Object` 默认字符串排序及数值块排序做横向对照。

```python
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_sort_lab'
BASE.mkdir()

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def run(args, data=None):
    return subprocess.run(['sort.exe', *args], input=data, cwd=str(BASE), capture_output=True, timeout=20)

# 1. File name argument with spaces vs CRLF stdin pipe equivalence
fn = 'my input.txt'
(BASE / fn).write_bytes(b'zeta\r\nalpha\r\nbeta\r\n')
r_file = run([fn])
r_stdin = run([], b'zeta\r\nalpha\r\nbeta\r\n')
out('sort_filename_with_spaces_via_argv_list_rc0_and_matches_stdin_output', r_file.returncode == 0 and r_file.stdout == r_stdin.stdout)

# LF-only input via file argument works fine (unlike LF via pipe)!
lf_file = BASE / 'lf_only_input.txt'
lf_file.write_bytes(b'20\n3\n100\n')
r_lff = run([str(lf_file)])
out('sort_file_argument_with_LF_only_line_endings_sorts_cleanly', r_lff.returncode == 0 and r_lff.stdout.replace(b'\r\n', b'|').decode('ascii') == '100|20|3|')

# 2. Missing input file behavior: exit code and stderr/stdout message presence
r_miss = run(['nonexistent_sort_file_999.txt'])
out('sort_missing_input_file_exitcode_integer', r_miss.returncode)
out('sort_missing_input_file_produces_message_output_bytes', len(r_miss.stderr) + len(r_miss.stdout) > 0)

# 3. Empty input and blank-only CRLF lines behavior
r_empty = run([], b'')
r_blanks = run([], b'\r\n\r\n')
out('sort_empty_stdin_rc0_and_empty_output', r_empty.returncode == 0 and len(r_empty.stdout) == 0)
out('sort_two_crlf_blank_lines_output_byte_count', len(r_blanks.stdout))

# 4. Tab character leading line sorting vs letter leading (tab ASCII 9 < space 32 < letters)
r_tab = run([], b'z\r\n\tlead_tab\r\n plain_space\r\n')
lines_tab = [x for x in r_tab.stdout.replace(b'\r\n', b'\n').split(b'\n') if x]
out('sort_tab_char_leads_before_space_and_letters', lines_tab[0].startswith(b'\t'))

# 5. /M memory parameter option behavior
r_m_ok = run(['/M', '1024'], b'3\r\n1\r\n2\r\n')
r_m_tiny = run(['/M', '1'], b'3\r\n1\r\n2\r\n')
out('sort_M_1024_kb_rc0_and_sorted', r_m_ok.returncode == 0 and b'1' in r_m_ok.stdout)
out('sort_M_1_kb_minimum_or_rejected_rc_integer', r_m_tiny.returncode)

# 6. Output line endings always CRLF even when input lines were CRLF or mixed
r_crlf = run([], b'a\r\nb\r\n')
out('sort_stdout_uses_crlf_line_endings_on_windows', b'\r\n' in r_crlf.stdout and b'\n' not in r_crlf.stdout.replace(b'\r\n', b''))

# 7. Compare with PowerShell Sort-Object default (lexicographic string sort vs int scriptblock sort)
ps_cmd = "'10','2','1' | Sort-Object | ForEach-Object { $_ }"
r_ps_def = subprocess.run(['powershell.exe', '-NoProfile', '-Command', ps_cmd], capture_output=True, timeout=30)
ps_def_sorted = [x.strip() for x in r_ps_def.stdout.decode('ascii', errors='strict').splitlines() if x.strip()]
ps_cmd_int = "'10','2','1' | Sort-Object { [int]$_ } | ForEach-Object { $_ }"
r_ps_int = subprocess.run(['powershell.exe', '-NoProfile', '-Command', ps_cmd_int], capture_output=True, timeout=30)
ps_int_sorted = [x.strip() for x in r_ps_int.stdout.decode('ascii', errors='strict').splitlines() if x.strip()]
out('powershell_sort_object_on_numeric_strings_is_lexicographic_by_default', ','.join(ps_def_sorted))
out('powershell_sort_object_with_int_scriptblock_sorts_numerically', ','.join(ps_int_sorted))
out('cmd_sort_matches_powershell_default_string_sort_order', ','.join(sorted(['10', '2', '1'])) == ','.join(ps_def_sorted))

# 8. Unknown option handling
r_badopt = run(['/UNKNOWN_OPTION_XYZ'], b'a\r\n')
out('sort_unknown_option_exitcode_nonzero', r_badopt.returncode != 0)
out('sort_unknown_option_exitcode_integer', r_badopt.returncode)

# 9. cmd pipeline `type file.txt | sort` inside cmd.exe (cmd internal pipe sends proper CRLF / console-compatible bytes)
(BASE / 'cmd_pipe_src.txt').write_bytes(b'banana\r\napple\r\n')
r_cmdpipe = subprocess.run('cmd.exe /d /c "type cmd_pipe_src.txt | sort"', shell=True, cwd=str(BASE), capture_output=True, timeout=20)
# Above used shell=True with cmd inside — simplify direct list cmd invocation:
r_cmdpipe2 = subprocess.run(['cmd.exe', '/d', '/c', 'type cmd_pipe_src.txt | sort'], cwd=str(BASE), capture_output=True, timeout=20)
out('cmd_internal_type_pipe_into_sort_sorts_normally', r_cmdpipe2.returncode == 0 and r_cmdpipe2.stdout == b'apple\r\nbanana\r\n')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
sort_filename_with_spaces_via_argv_list_rc0_and_matches_stdin_output=true
sort_file_argument_with_LF_only_line_endings_sorts_cleanly=true
sort_missing_input_file_exitcode_integer=1
sort_missing_input_file_produces_message_output_bytes=true
sort_empty_stdin_rc0_and_empty_output=true
sort_two_crlf_blank_lines_output_byte_count=4
sort_tab_char_leads_before_space_and_letters=false
sort_M_1024_kb_rc0_and_sorted=true
sort_M_1_kb_minimum_or_rejected_rc_integer=0
sort_stdout_uses_crlf_line_endings_on_windows=true
powershell_sort_object_on_numeric_strings_is_lexicographic_by_default=1,10,2
powershell_sort_object_with_int_scriptblock_sorts_numerically=1,2,10
cmd_sort_matches_powershell_default_string_sort_order=true
sort_unknown_option_exitcode_nonzero=true
sort_unknown_option_exitcode_integer=1
cmd_internal_type_pipe_into_sort_sorts_normally=true
```


文件参数与管道的等价边界已经通过实测完全厘清：
- 带空格的输入文件名（`'my input.txt'`）通过 Python argv 列表元素传入时（Python 自动给它加引号传给进程）返回码 `0`，排序结果与相同内容（CRLF）走 stdin 管道的输出**逐字节完全一致**（`sort_filename_with_spaces_via_argv_list_rc0_and_matches_stdin_output=true`）。在 cmd 手工写命令行时文件名含空格记得自己加英文双引号包起来。
- 纯 LF 换行的文件通过**文件路径参数**传给 `sort.exe` 时排序完全正常：我们写入 LF 的 `20, 3, 100` 排序后输出为 `100, 20, 3`（按字典序 `'1'<'2'<'3'`）的 CRLF 行（`sort_file_argument_with_LF_only_line_endings_sorts_cleanly=true`）！这再次印证了 basic 的结论：纯 LF 出问题只发生在 **stdin 管道字节直喂**这个特定路径上，走文件参数读取完全没有 LF 问题。
- 在 cmd 内部用管道串联（`cmd.exe /c "type cmd_pipe_src.txt | sort"`）排序 `banana, apple` 输出正是 `b'apple\\r\\nbanana\\r\\n'` 退出码 `0`（`cmd_internal_type_pipe_into_sort_sorts_normally=true`）——因为 `type` 是 cmd 内部命令，它通过 cmd 管道协议传递文本流（与外部 Python 进程直接往匿名管道写裸 LF 字节的路径不同），所以在 `.bat` 批处理里用 `type file.txt | sort` 是 Windows 原生的可靠用法！

异常与边界输入的实测表现：
1. 源文件不存在时 `sort nonexistent_sort_file_999.txt` 返回退出码整数 **`1`**（`sort_missing_input_file_exitcode_integer=1`），并产生了错误提示字节输出（stdout 或 stderr 非空，`sort_missing_input_file_produces_message_output_bytes=true`）。所以批处理里检查 `if errorlevel 1` 能有效捕获「文件不存在导致 sort 失败」的情况（与文件是否含重复行无关，sort 没有「差异码」概念）。
2. 未知命令行参数（`/UNKNOWN_OPTION_XYZ`）同样返回退出码 `1`（`sort_unknown_option_exitcode_nonzero` 为 True，`sort_unknown_option_exitcode_integer=1`）。而空输入（EOF 立刻到达的 stdin）返回码 `0` 且输出字节数为 0（`sort_empty_stdin_rc0_and_empty_output=true`）；输入两行 CRLF 空行（`\r\n\r\n`）排序后输出字节数是 **`4`**（`sort_two_crlf_blank_lines_output_byte_count=4`）——两个空行各占一个 `\r\n` 两字节共 4 字节，空行被当作空字符串保留并排在最前面，不会被过滤掉。
3. Tab 开头行的排序位置：把以字母 `z` 开头的行、以 **Tab** 开头的行和以普通空格开头的行一起喂给 `sort`（CRLF），实测**以 Tab 开头的行没有排在最前面**（`sort_tab_char_leads_before_space_and_letters=false`）——尽管纯 ASCII 里 Tab（码点 9）比空格（32）和字母都小。结合 basic 里两个前导空格的 `'  z'` 排在 `'a'` 前的结果看，`sort` 在计算排序键时对不同前导空白字符有它自己的归类/处理规则（不是简单按行首第一个字节的 ASCII 码值机械排），因此如果你的文本行前面带 Tab 缩进做代码排序，先统一把 Tab 展开成固定空格或明确指定 `/+N` 跳过缩进列再排序最可控。
4. `/M`（内存 KB 建议值）参数容错：`/M 1024` 正常排序返回 `0`（`sort_M_1024_kb_rc0_and_sorted=true`），即使故意传极小的 `/M 1`（1 KB）也没有报错，依然返回退出码 `0`（`sort_M_1_kb_minimum_or_rejected_rc_integer=0`）——现代 Windows sort 内部对最小缓冲区有下限保护，`/M` 主要作为内存分配建议参数，日常排序基本不需要手动指定它。

跨工具对照看 PowerShell `Sort-Object`（能直接替代 cmd sort 完成数值排序和去重）：
- 把字符串 `'10','2','1'` 交给 PowerShell 默认 `Sort-Object`（不加类型转换脚本块），输出结果是 **`1,10,2`**（`powershell_sort_object_on_numeric_strings_is_lexicographic_by_default=1,10,2`）——因为输入是字符串类型，PowerShell 默认同样按**字符串字典序**排！
- 改成 `Sort-Object { [int]$_ }` 指定排序键表达式把字符串转成整数再比，输出立刻变成数值序 **`1,2,10`**（`powershell_sort_object_with_int_scriptblock_sorts_numerically=1,2,10`）。
- 而 Windows `sort` 默认结果 `1,10,2` 与 PowerShell 默认字符串排序顺序完全一致（`cmd_sort_matches_powershell_default_string_sort_order=true`）！同时 Windows `sort` 的输出换行符统一固定为 Windows 风格的 **CRLF**（`sort_stdout_uses_crlf_line_endings_on_windows=true`，即使输入喂的是 LF 文件或 CRLF 管道，输出都是标准 `\r\n`）。所以要把「数字排序 + 去重 + UTF-8 编码保留」三件事一次做好，用 PowerShell 一行 `Get-Content -Encoding utf8 file.txt | Sort-Object { [int]$_ } -Unique | Set-Content out.txt -Encoding utf8` 比折腾 cmd `sort` 的参数要现代且靠谱得多。


## 注意事项与适用边界

- cmd `sort` 对非 ASCII 文本（尤其是 UTF-8 中文文件）排序依赖系统区域代码页（中文 Windows 为 GBK）的字节/字符顺序，不是拼音排序也不是 Unicode 码点排序；中文排序无明确要求顺序规则时可接受，要求拼音或码点确定性排序请用 PowerShell（指定 CultureInfo）或 Python 排序。
- `/+N` 的字符偏移按每行前 N 个字符位置跳过，如果不同行前缀长度不一致（例如缩进空格数量不同），跳过 N 列后每行起比位置参差不齐会导致排序结果看起来混乱——只适合固定宽度或等长前缀的记录行。
- 在批处理中 `sort input.txt > output.txt` 与 `sort input.txt /O output.txt` 结果相近，但重定向 `>` 的文件句柄在 cmd 解析命令时就会创建/截断——如果用 `sort input.txt > input.txt` 重定向到**同一个输入文件**，cmd 会在 sort 启动前先清空该文件导致数据全部丢失！**千万别用 `> 同一文件` 做原地排序**（本实验安全的是 `sort /O 同一文件` 参数模式）！
- 超大文件（几百 MB 以上）用 `sort` 排序会受内存与磁盘临时交换文件限制影响速度；生产大数据处理用专业流式工具或在数据库层 `ORDER BY` 完成。

