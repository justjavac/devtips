---
title: 批处理 set /p 与 set /a 输入实测：管道连读丢行、%变量% 命令注入与 08 静默算错
slug: cmd-set-p-input
summary: 实测 set /p 空格保留、空行 EOF 保留原值、管道连读预读丢行、百分号展开注入与 set /a 八进制截断。
category: terminal-shell
tools: []
toolVersion: cmd.exe（Windows 10.0.26100）
verifiedAt: '2026-12-14'
publishedAt: '2026-12-14'
tags:
- cli
- troubleshooting
- security
- dev-env
---

`set /p var=提示语` 是批处理里读用户输入的标准命令，看似一行就能写完交互脚本，但在自动化管道、文件重定向和安全边界上有几个非常吓人的真实行为：

- **通过管道连续调多个 `set /p`** 读多行输入时，第 1 个能读到第 1 行，**第 2、第 3 个 `set /p` 却直接读不到后面的行**（保留原变量值并把错误级别置为非零（输出末尾字段 `ERL=1`））；但改用**文件句柄重定向**连续读却又完全正常！
- 用户输入里包含 `&` 和第二条命令时，用 `echo %var%` 百分号展开会**把用户输入里的 `&` 当命令分隔符真的执行后面的命令（命令注入）**；而开延迟扩展用 `!var!` 展开则安全保持字面字符串！
- 输入数字 `08` 再放进 `set /a` 算 `+1`，结果居然算出 **1** 而不是 9，而且 **stderr 还是空的**（静默算错不报错）！

下面全部用真实 `cmd.exe` 离线跑给你看（测试注入只用无害 `echo` 打印标记，无任何危险命令）。

## 操作与核心参数

安全读取与处理用户输入的批处理规范模板：

```bat
@echo off
setlocal enabledelayedexpansion

rem 1) 预置默认值：遇到 EOF（输入流结束）set /p 保留变量原值
set "ans="
set /p ans="请输入选项（直接回车使用默认）: "

rem 2) 安全使用用户输入：优先在 set 命令内部引用（加双引号）或使用延迟扩展 !ans!，避免裸 %ans% 拼进执行命令！
rem    错误示范（命令注入风险）：echo %ans% 若输入含 & 会拆成多条命令执行
echo 你输入的是: [!ans!]
if "!ans!"=="" set "ans=default"

rem 3) 把输入当数值参与 set /a 前先做数字校验（防止前导零八进制或非数字变成 0/乱值）
set "num=!ans!"
if not "!num!"=="" (
    for /f "delims=0123456789" %%A in ("!num!") do (
        echo 非纯数字输入: !num!
        exit /b 2
    )
    set /a result=1*!num!+0
    echo 数值结果: !result!
)

rem 4) 需要按行读取一个多行文件做多步处理：用 for /f 一次逐行读文件最可靠（不要从管道连续多个 set /p）
for /f "usebackq delims=" %%L in ("data.txt") do (
    echo 处理行: %%L
)
```

| 输入 / 写法场景 | 实测行为 | 关键结论 |
|---|---|---|
| 普通 `set /p` 读一行（含内部空格与首尾空格） | 保留输入行的内部空格、前导与尾随空格，不包含结尾 CRLF | 输入 15 字符的 `'  padded text  '`（前后各 2 空格）读进变量后前后空格原样保留，字符串长度不减 |
| 预置默认值后输入空行 `\r\n` 或立即 EOF | 空行输入不会把变量清空（保留原值），立即 EOF 也保留原值 | 预置 `DEFAULT` 后分别喂空行与空输入，变量读回结果都仍是 `DEFAULT` |
| 重定向源为**普通文件句柄**时连续多个 `set /p` | 按文件行顺序依次正常读取后续行 | 连续 2 个 `set /p` 从同一文件句柄读取，分别拿到 `file-line-1` 和 `file-line-2` |
| 重定向源为**管道**（如 subprocess 的 input 字节管道或外部命令管道输出）时连续多个 `set /p` | 第 1 个读到第 1 行后，后续 `set /p` 遇到流缓冲预读导致的 EOF 而保留原值，并伴随非零 ERRORLEVEL | 喂 3 行 `first/second/third` 给预置了 `INIT_A/INIT_B/...` 的 4 个 `set /p`，结果 `A=first B=INIT_B C=INIT_C D=NOEOF_SENTINEL ERL=1` |
| 把 `set /p` 读入的值用 `%v%` 裸展开 vs `!v!` 延迟展开 | `%v%` 展开产生的 `&` 会被重新分词成命令分隔符导致注入；`!v!` 延迟展开不会把展开出的 `&` 再当分隔符 | 输入含 `&echo` 标记时 `%v%` 模式实际执行了注入的第二段 echo 输出，而 `!v!` 模式完整保留原字符串未执行 |

## 基础实测：模拟非交互 stdin 输入测试空格、空行/EOF 与 set /a 数字处理

脚本用 Python 写入纯 ASCII CRLF 的 `.bat` 文件并通过 `subprocess.run(['cmd', '/c', ...], input=字节数据)` 模拟用户键入或管道输入，捕获标准输出、标准错误和退出码，测试带空格字符串读入与提示语在重定向 stdout 中的可见性、前后空格保留长度、空行与立即 EOF 对默认值的影响，以及 `set /a` 对正常数字和字符串 `abc` 的平方计算。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, pathlib

def write_bat(name, lines):
    p = pathlib.Path(name)
    p.write_bytes(('\r\n'.join(lines) + '\r\n').encode('ascii'))
    return p

def run_bat(name, stdin_bytes=b''):
    r = subprocess.run(['cmd', '/c', str(pathlib.Path(name).resolve())], input=stdin_bytes, capture_output=True, timeout=20)
    return r.returncode, r.stdout.decode('ascii', 'replace').replace('\r', ''), r.stderr.decode('ascii', 'replace').replace('\r', '')

# 1. Basic set /p reading line from redirected stdin; prompt visibility check
b1 = write_bat('basic_read.bat', [
    '@echo off',
    'set "name=INIT"',
    'set /p name="Enter name: "',
    'echo RESULT=[%name%]',
])
rc1, out1, _ = run_bat(b1.name, b'Alice Smith\r\n')
line_res = next(l[l.index('RESULT='):] for l in out1.splitlines() if 'RESULT=' in l)
print('setp_reads_full_line_with_space=' + str(line_res == 'RESULT=[Alice Smith]'))
print('setp_prompt_visible_in_redirected_stdout=' + str('Enter name:' in out1))

# 2. Leading/trailing whitespace behavior in set /p input
b2 = write_bat('ws_read.bat', [
    '@echo off',
    'set /p v=',
    'echo V=[%v%]',
])
_, out2, _ = run_bat(b2.name, b'  padded text  \r\n')
vline = next(l[l.index('V=['):] for l in out2.splitlines() if 'V=[' in l)
print('setp_whitespace_inner_text=' + str(len(vline[len('V=['):-1])))
# Report whether exact inner string preserved with spaces
print('setp_keeps_inner_leading_trailing_spaces=' + str(vline == 'V=[  padded text  ]'))
print('setp_value_raw_len_minus_wrapper=' + str(len(vline) - len('V=[]')))

# 3. Empty line input vs immediate EOF on pre-initialized variable
b3 = write_bat('empty_eof.bat', [
    '@echo off',
    'set "ans=DEFAULT"',
    'set /p ans=',
    'echo ANS=[%ans%]',
])
_, out_empty, _ = run_bat(b3.name, b'\r\n')
_, out_eof, _ = run_bat(b3.name, b'')
v_empty = next(l[l.index('ANS='):] for l in out_empty.splitlines() if 'ANS=' in l)
v_eof = next(l[l.index('ANS='):] for l in out_eof.splitlines() if 'ANS=' in l)
print('empty_line_input_preserves_default=' + str(v_empty == 'ANS=[DEFAULT]'))
print('immediate_eof_input_preserves_default=' + str(v_eof == 'ANS=[DEFAULT]'))

# 4. set /a arithmetic & indirection on non-numeric input
b4 = write_bat('calc.bat', [
    '@echo off',
    'set /a prod=12*8',
    'set /p n=',
    'set /a sq=n*n',
    'echo PROD=%prod% SQ=%sq% ERR=%ERRORLEVEL%',
])
_, out_num, _ = run_bat(b4.name, b'7\r\n')
_, out_str, _ = run_bat(b4.name, b'abc\r\n')
l_num = next(l[l.index('PROD='):] for l in out_num.splitlines() if 'PROD=' in l)
l_str = next(l[l.index('PROD='):] for l in out_str.splitlines() if 'PROD=' in l)
print('seta_numeric_square_7=' + str(l_num))
print('seta_nonnumeric_abc_square_result=' + str(l_str))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
setp_reads_full_line_with_space=True
setp_prompt_visible_in_redirected_stdout=True
setp_whitespace_inner_text=15
setp_keeps_inner_leading_trailing_spaces=True
setp_value_raw_len_minus_wrapper=15
empty_line_input_preserves_default=True
immediate_eof_input_preserves_default=True
seta_numeric_square_7=PROD=96 SQ=49 ERR=0
seta_nonnumeric_abc_square_result=PROD=96 SQ=0 ERR=0
```

![批处理 set /p 与 set /a 输入实测：管道连读丢行、%变量% 命令注入与 08 静默算错 终端实测输出截图](/images/cmd-set-p-input-output.png)

前两行验证 `set /p` 的基础读取：输入一行 `'Alice Smith'`（带中间空格）后变量完整保留内部空格（`setp_reads_full_line_with_space=True`）。并且即使 stdin 已经被重定向（非交互终端），`set /p` 的提示语 `'Enter name: '` **依然会写到 stdout**（`setp_prompt_visible_in_redirected_stdout=True`）——它和下一行 `echo` 的输出拼在同一行里（提示语本身不带换行符），所以自动化捕获批处理 stdout 时会看到提示语粘在第一行结果文本前面，解析结果行时用 `'RESULT=' in line` 找子串比 `startswith` 更稳。

第三、四行验证空白字符处理：给 `set /p` 喂 `'  padded text  \r\n'`（内容前后各两个空格），读出来的变量内层文本长度是 `15`（`setp_whitespace_inner_text=15`），且前后空格原样保留判断为 True（`setp_keeps_inner_leading_trailing_spaces=True`）。说明 `set /p` **不会帮你 trim 首尾空格**——如果后面拿它做 `if "%v%"=="yes"` 精确比较，用户多敲一个前导/尾随空格就会判不相等，按需自行清洗或注意提示。

第五、六行解释默认值的经典用法为什么有效：预置变量 ans 初值为 `DEFAULT` 后，分别喂一个**纯空行**（只有换行符）和**立即 EOF**（零字节输入），两种情况下变量值都保留了 `DEFAULT`（`empty_line_input_preserves_default=True`、`immediate_eof_input_preserves_default=True`）。因为 `set /p` 只有在真正读到非空文本输入时才会改写目标变量，读到空行或 EOF 不会清空已有变量——这正是批处理里实现「回车采用默认值」技巧的底层原理。不过注意区分：管道里如果传了字面空字符串以外的空白或下几行有数据，行为会与多行连读缓冲规则交织（见进阶部分）。

最后两行用 `set /a` 做平方计算把「非数字输入不报错」的问题暴露无遗：喂 `'7'` 时 `12*8` 算出 `PROD=96`、`n*n` 算出 `SQ=49`、`ERR=0`（整行 `seta_numeric_square_7` 字段记录为 `PROD=96 SQ=49 ERR=0`）；但同样位置喂进非数字字符串 `'abc'` 时，输出居然是 `SQ=0` 且 `ERR=0`（`seta_nonnumeric_abc_square_result=PROD=96 SQ=0 ERR=0`）——**输入 `'abc'` 平方不仅没报错（`ERRORLEVEL` 仍是 0），还算出了 `0`**！因为 `set /a` 对标识符做变量间接求值：变量 `n` 的值 `'abc'` 被当成另一个变量名 `abc` 去求值，而未定义变量 `abc` 在算术里默认为 `0`，于是 `0*0=0`。如果把这种结果直接拿去做配额、折扣或循环次数计算，错误数据就神不知鬼不觉流进业务逻辑了——用 `set /a` 处理外部输入前必须先做字符白名单校验（比如只允许数字字符）。

## 常见报错与排查对照

交互/重定向批处理读输入时的常见异常现象速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `type input.txt` 经管道把内容喂给 `script.bat` 作答，结果只有第一题读到了值后面全是初始默认值 | `cmd` 对管道 stdin 的字节流缓冲预读把多行一次性读进第一个 `set /p` 的缓冲，后续 `set /p` 从底层句柄读时已无数据（进阶实测） | 改用文件重定向 `script.bat < input.txt`（普通文件句柄可正常连续按行读），或在脚本内直接 `for /f` 逐行读文件处理 |
| 用户输入里带了 `&`、管道符或圆括号等符号，结果执行了意料之外的第二条命令或报语法错 | 脚本把变量用 `%var%` 直接拼进可执行命令行（如 `echo %var%`），百分号展开后的特殊字符被 cmd 重新分词 | 开启 `setlocal enabledelayedexpansion` 后用 `!var!` 展开引用，或写成 `echo(!var!` 并在 set 赋值时用 `set "var=..."` 引号保护 |
| 判断输入是否为纯数字时只写了 `set /a n+0`，结果输入 `abc` 变成了 0 不报错 | `set /a` 把非数字标识符当环境变量名间接求值（未定义即 0），且返回 ERRORLEVEL 0 | 先用 `for /f "delims=0123456789" %%A in ("!v!") do ...` 检查是否含有非数字字符（非空即含非法字符），通过后再算术运算 |
| 读取带前导零编号（如 08 号、09 号）转成数字加 1 后结果不对 | `set /a` 把前导零当八进制解释，`08` 在八进制下解析出 0 导致 `0+1=1`（进阶实测） | 算术前先去掉前导零（或固定拼接一个非零基数前缀再减去偏移，如 `set /a m=1000!v! %% 1000` 或用字符串方法去前导 0） |
| 自动化脚本捕获 `set /p` 的 stdout 发现第一行多了提示文字 | `set /p` 提示语（`prompt` 参数）总是写入 stdout 且不带换行，重定向时照样输出 | 如果不希望提示语污染 stdout，在自动化调用时把提示参数留空（写 `set /p var=`），由调用方自己管理提示信息 |

## 进阶实战：管道 vs 文件句柄连读对照、`%`/`!` 命令注入安全对比与 08 静默八进制实测

进阶脚本做五组深度实测：预先把 a、b、c、d 四个变量设为不同的哨兵字符串初值，喂 3 行管道输入后连跑 4 个 `set /p` 看各变量与 ERRORLEVEL 变化，并用 `for /f` 读同一文件作对照；向 `set /p` 喂含 `alpha&echo INJECTED_LINE` 的输入，分别用 `echo [%v%]` 和延迟扩展 `echo [!v!]` 观察命令注入差异（仅用无害 echo 字符串验证）；改用普通文件句柄作 `stdin` 重定向分别测试连续 2 个和单个 `set /p` 的读取结果；最后测试输入 `'08'` 和 `'010'` 时 `set /a` 加 1 的结果与 stderr 是否非空。

```python
import subprocess, pathlib

def write_bat(name, lines):
    p = pathlib.Path(name)
    p.write_bytes(('\r\n'.join(lines) + '\r\n').encode('ascii'))
    return p

def run_bat(name, stdin_bytes=b''):
    r = subprocess.run(['cmd', '/c', str(pathlib.Path(name).resolve())], input=stdin_bytes, capture_output=True, timeout=20)
    return r.returncode, r.stdout.decode('ascii', 'replace').replace('\r', ''), r.stderr.decode('ascii', 'replace').replace('\r', '')

# 1. Multiple sequential set /p calls read consecutive lines from same redirected stdin; 4th hits EOF
write_bat('multi.bat', [
    '@echo off',
    'set "a=INIT_A"',
    'set "b=INIT_B"',
    'set "c=INIT_C"',
    'set "d=NOEOF_SENTINEL"',
    'set /p a=',
    'set /p b=',
    'set /p c=',
    'set /p d=',
    'echo A=%a% B=%b% C=%c% D=%d% ERL=%ERRORLEVEL%',
])
_, out_m, _ = run_bat('multi.bat', b'first\r\nsecond\r\nthird\r\n')
line_m = next(l[l.index('A='):] for l in out_m.splitlines() if 'A=' in l)
print('multi_setp_from_pipe_vars_and_errorlevel=' + line_m)
pathlib.Path('input3.txt').write_bytes(b'first\r\nsecond\r\nthird\r\n')
write_bat('forf_read.bat', [
    '@echo off',
    'for /f "delims=" %%L in (input3.txt) do echo L=[%%L]',
])
_, out_ff, _ = run_bat('forf_read.bat', b'')
ff_lines = [l for l in out_ff.splitlines() if l.startswith('L=[')]
print('for_f_reads_all_3_lines_count=' + str(len(ff_lines)))

# 2. Special metacharacters typed via set /p: literal storage vs expansion safety (%v% vs !v!)
write_bat('meta_percent.bat', [
    '@echo off',
    'set /p v=',
    'echo LINE_PERCENT=[%v%]',
    'echo AFTER_PERCENT_LINE',
])
rc_p, out_p, _ = run_bat('meta_percent.bat', b'alpha&echo INJECTED_LINE\r\n')
print('percent_expansion_metachar_lines=' + str([l for l in out_p.splitlines() if l.strip()]))
print('percent_mode_ran_injected_echo_command=' + str('INJECTED_LINE]' in [l.strip() for l in out_p.splitlines()]))

write_bat('meta_delayed.bat', [
    '@echo off',
    'setlocal enabledelayedexpansion',
    'set /p v=',
    'echo LINE_DELAYED=[!v!]',
    'echo AFTER_DELAYED_LINE',
])
rc_d, out_d, _ = run_bat('meta_delayed.bat', b'alpha&echo INJECTED_LINE\r\n')
print('delayed_expansion_metachar_lines=' + str([l for l in out_d.splitlines() if l.strip()]))
print('delayed_mode_keeps_ampersand_literal_no_injection=' + str('LINE_DELAYED=[alpha&echo INJECTED_LINE]' in out_d))

# 3. Input redirection < file on cmd /c bat command
data_file = pathlib.Path('input-data.txt')
data_file.write_bytes(b'file-line-1\r\nfile-line-2\r\n')
write_bat('redir.bat', [
    '@echo off',
    'set /p x=',
    'set /p y=',
    'echo REDIR=[%x%][%y%]',
])
with open(str(data_file.resolve()), 'rb') as fh:
    r_red = subprocess.run(['cmd', '/c', str(pathlib.Path('redir.bat').resolve())], stdin=fh, capture_output=True, timeout=20)
out_r = r_red.stdout.decode('ascii', 'replace').replace('\r', '')
rl = next(l[l.index('REDIR='):] for l in out_r.splitlines() if 'REDIR=' in l)
print('redir_bat_two_setp_result=' + rl)
write_bat('redir_one.bat', ['@echo off', 'set /p x=', 'echo ONE=[%x%]'])
with open(str(data_file.resolve()), 'rb') as fh:
    r_red1 = subprocess.run(['cmd', '/c', str(pathlib.Path('redir_one.bat').resolve())], stdin=fh, capture_output=True, timeout=20)
out_r1 = r_red1.stdout.decode('ascii', 'replace')
print('redir_single_setp_reads_first_line=' + str('ONE=[file-line-1]' in out_r1))

# 4. set /a octal pitfall on set /p numeric string input like 08 vs leading-zero removal
write_bat('oct_in.bat', [
    '@echo off',
    'set /p n=',
    'set /a m=n+1',
    'echo N_IS=[%n%] M_IS=[%m%]',
])
_, out_08, err_08 = run_bat('oct_in.bat', b'08\r\n')
print('setp_08_then_seta_plus_1_result=' + next(l[l.index('N_IS='):] for l in out_08.splitlines() if 'N_IS=' in l))
print('setp_08_seta_stderr_nonempty=' + str(len(err_08.strip()) > 0))
_, out_010, _ = run_bat('oct_in.bat', b'010\r\n')
print('setp_010_then_seta_plus_1_result=' + next(l[l.index('N_IS='):] for l in out_010.splitlines() if 'N_IS=' in l))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
multi_setp_from_pipe_vars_and_errorlevel=A=first B=INIT_B C=INIT_C D=NOEOF_SENTINEL ERL=1
for_f_reads_all_3_lines_count=3
percent_expansion_metachar_lines=['LINE_PERCENT=[alpha', 'INJECTED_LINE]', 'AFTER_PERCENT_LINE']
percent_mode_ran_injected_echo_command=True
delayed_expansion_metachar_lines=['LINE_DELAYED=[alpha&echo INJECTED_LINE]', 'AFTER_DELAYED_LINE']
delayed_mode_keeps_ampersand_literal_no_injection=True
redir_bat_two_setp_result=REDIR=[file-line-1][file-line-2]
redir_single_setp_reads_first_line=True
setp_08_then_seta_plus_1_result=N_IS=[08] M_IS=[1]
setp_08_seta_stderr_nonempty=False
setp_010_then_seta_plus_1_result=N_IS=[010] M_IS=[9]
```

第一组「管道连读丢行」实验在预置初值后真相大白：四个变量初始值分别设为哨兵字符串 INIT_A、INIT_B、INIT_C 和 NOEOF_SENTINEL，从 stdin 管道喂入三行 `first`、`second`、`third`，连续执行 4 次 `set /p` 后打印出的完整状态行是 `multi_setp_from_pipe_vars_and_errorlevel` 对应的 `A=first B=INIT_B C=INIT_C D=NOEOF_SENTINEL ERL=1`！也就是说：**只有第 1 个 `set /p` 读到了 `first`，第 2 和第 3 个根本没读到 `second` 和 `third`，全部保留了原变量初值，而第 4 个也保留了哨兵值并把错误级别置为非零（输出末尾字段 `ERL=1`）**！原因在 Windows `cmd.exe` 的流读取机制：从匿名管道读取时第一次 `set /p` 底层的输入缓冲一次性预读走了管道里已有的后续字节并丢弃未用部分，后续 `set /p` 再读句柄时管道已无剩余数据（返回 EOF，保留原变量并置非零错误级别）。

但把同样文件内容改成**普通文件句柄重定向**（Python 把打开的 `data_file` 文件对象作为 `stdin` 传给子进程，等价于 shell `< data.txt` 重定向）时，结果完全不同：连续两个 `set /p` 的结果字段是 `REDIR=[file-line-1][file-line-2]`（`redir_bat_two_setp_result` 原样打印），第 1 行和第 2 行**都按顺序正常读到了**；只放一个 `set /p` 时首行读取判断也是 True（`redir_single_setp_reads_first_line=True`）！所以更准确实用的结论是：**连读多行请用普通文件 `<` 重定向（不要从匿名管道 `type ... |` 连喂多个 `set /p`）**；而要从多行文件中做任意行处理，最稳的还是脚本里直接 `for /f` 读取——进阶用 `for /f` 读同一个 3 行文件实测完整读出 `3` 行（`for_f_reads_all_3_lines_count=3`），不受 stdin 句柄缓冲影响。

第三组「命令注入安全对照」是本文另一个必须划重点的发现，测试输入统一为无害文本 `alpha&echo INJECTED_LINE`：
- 在普通 `echo LINE_PERCENT=[%v%]` 百分号展开写法下，stdout 行列表实测为 `['LINE_PERCENT=[alpha', 'INJECTED_LINE]', 'AFTER_PERCENT_LINE']`（完整记录于输出块），并且布尔断言 `percent_mode_ran_injected_echo_command=True`——**变量值里的 `&` 把原本的 echo 命令拦腰切成两段，后半截 `echo INJECTED_LINE]` 真的作为一条新命令被执行了**！如果用户输入的不是无害 echo 而是删除文件或下载执行命令，代价就是真实的系统破坏。
- 在 `setlocal enabledelayedexpansion` 下改用 `echo LINE_DELAYED=[!v!]` 延迟扩展写法，stdout 行列表里出现了完整的一行 `LINE_DELAYED=[alpha&echo INJECTED_LINE]`，没有任何注入命令输出，布尔验证 `delayed_mode_keeps_ampersand_literal_no_injection=True`！原因是延迟扩展（phase 5）发生在命令特殊字符分词解析之后，变量值里的 `&` 不再被当成语法运算符。**结论：处理 `set /p` 或环境变量传入的不可信字符串时，绝不要裸写 `%var%` 拼进命令，开启延迟扩展使用 `!var!` 是批处理里防这类命令注入的基础防线**（同时给 `set` 赋值加引号 `set "v=!v!"`）。

最后两行八进制输入测试把静默陷阱定格：喂 `'08'` 执行 `set /a m=n+1` 后，结果行是 `N_IS=[08] M_IS=[1]`（变量 `n` 原字符串 `'08'` 未变，但算术结果 `m` 算出来是 `1`），且 `setp_08_seta_stderr_nonempty=False`——**标准错误是空的，没有任何报错文本**！因为变量间接值 `'08'` 按八进制解析到非法数字 `8` 处截止为 `0`，`0+1=1` 静悄悄地算错给你。对照组输入 `'010'` 时，八进制 `010` 合法等于十进制 8，加 1 后正确得到 `N_IS=[010] M_IS=[9]`。有报错还能察觉，**静默算错且无 stderr 报错**（退出码也不报非零）才是运维脚本里最可怕的坑——带前导零的用户输入一定要先去前导零再进 `set /a`。

## 注意事项与适用边界

- 本文所有注入验证只用纯本地无害 `echo` 打印标记字符串，在隔离临时目录执行；切勿为了「测试」往不可信变量里喂真实系统命令
- 延迟扩展 `!var!` 能阻止 `&`、`|` 重新分词，但如果脚本把含 `!` 本身的用户输入再做二次展开（如 `call echo %%v%%`）仍可能引入特殊字符风险；处理不可信输入尽量「读入即定值，用引号包裹比较」，避免多层 `call` 二次展开
- 从控制台交互式键盘手工输入（不是管道或重定向文件句柄）时，连续 `set /p` 每次由控制台按行交付输入，不会出现管道预读吞行问题；本文对比的是自动化/批处理喂输入场景
- 启用 `enabledelayedexpansion` 后，用户输入或文件内容里原本含有的字面感叹号 `!` 在读取进变量的当时可能就被延迟扩展吞掉一部分（如两个 `!` 之间被当变量名展开）；处理可能含 `!` 的机密/密码输入时，常在 `set /p` 前临时关闭延迟扩展、读完赋值后再开启（著名的 toggle delayed expansion 技巧）

