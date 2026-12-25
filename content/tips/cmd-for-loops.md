---
title: 批处理 for /f 与 set /a 循环避坑实测：eol 注释行、引号语义、延迟扩展与前导零八进制
slug: cmd-for-loops
summary: 实测批处理 for /f 默认吃分号行、双引号单引号区别、tokens 分配与 set /a 八进制陷阱。
category: terminal-shell
tools: []
toolVersion: cmd.exe（Windows 10.0.26100）
verifiedAt: '2026-12-16'
publishedAt: '2026-12-16'
tags:
- cli
- troubleshooting
- dev-env
---

批处理的 `for /f` 是文本处理主力，但它跟任何现代语言的循环都不一样：

- 默认参数下，文件里以英文分号 `;` 开头的行会**被静默跳过**（因为默认注释符 `eol=;`），而且默认分隔符只吃空格和 Tab，一整行话只给你第一个单词；
- `in ( ... )` 括号里的内容到底被当成文件名、字面字符串还是命令，完全取决于**加不加 `usebackq` 以及用什么引号**；
- 在 `for` 循环括号体里用 `%n%` 计数器，三次循环打印出来的全是 `0`；
- `set /a` 算术里写前导零数字（如 `010`、`08`）会按**八进制**解释，遇到 `08` 直接报非法数字！

本篇用真实 `cmd.exe` 跑 ASCII 测试脚本，把这些规则全部验证清楚。

## 操作与核心参数

批处理文件读取与计数的稳妥模板（注意 ASCII/编码与延迟扩展）：

```bat
@echo off
setlocal enabledelayedexpansion

rem 1) 完整保留每一行原文（含空格），并显式关闭分号注释符跳过行为（eol 设成文本里不会出现的字符如 | 时需转义）
for /f "usebackq delims= eol=" %%L in ("data.txt") do (
    echo 整行内容=[%%L]
)

rem 2) 提取逗号分隔第 1 段、第 2 段与剩余全部（tokens=1,2* 中的 * 会自动把余下部分交给下一个变量）
for /f "tokens=1,2* delims=," %%A in ("a,b,c") do (
    echo A=%%A B=%%B C=%%C
)

rem 3) 循环内累加计数：必须用 !count! 而不是 %count%；for 变量 %%i 不要写成 !i!
set count=0
for %%i in (1 2 3) do (
    set /a count+=1
    echo 第 %%i 项，累计 !count!
)

rem 4) 前导零编号算术（如 "08" 小时）：set /a 会当八进制解析，先去前导零再参与运算
```

| 语法 / 选项 | 默认或指定行为 | 实测要点 |
|---|---|---|
| 裸 `for /f %%L in (文件) do ...` | 默认分隔符为空格和 Tab；默认注释符 `eol=;` 跳过以分号开头的行；只取第一个 token | 4 行测试文件只循环 3 次；分号开头行消失；`second line with spaces` 只拿到 `second` |
| `"delims="`（空分隔符） | 把整行作为一个 token（保留行内所有空格），但**不会自动取消**默认的 eol 分号注释符 | 保留完整 `second line with spaces`，但分号注释行仍然被跳过只剩 3 行 |
| `eol=` 选项位置 | 在选项串里写 `eol=`（后面不指定字符）用于关闭默认分号注释 | 实测 `delims= eol=` 与 `eol= delims=` 两种顺序都成功读出全部 4 行（含分号行） |
| `in (...)` 引号与 `usebackq` | 不用 usebackq：双引号=字面字符串、单引号=要执行的命令、无引号=文件名列表；加 usebackq：双引号=文件名、反引号=命令 | `"alpha beta"` 循环 1 次输出原文；`'echo cmd-ok'` 执行命令输出 `cmd-ok`；无引号 `missing1 missing2` 被当两个缺失文件名读取循环 0 次 |
| `set /a` 数字字面量 | 十进制默认，但**前导 `0` 被当作八进制前缀**，`0x` 前缀按十六进制；`set /a` 结果回写变量为十进制文本 | `010` 算出 `8`；`08` 报八进制非法错误且原变量保持不变；`0x10+0x10` 算出 `32` |

## 基础实测：真实 cmd.exe 读取含分号注释行与多空格字段的测试文件

脚本准备含 `;comment header line`、带空格整行以及逗号三段字段的固定文本文件 `lines.txt`，生成多个独立的 ASCII `.bat` 脚本交给 `cmd.exe` 执行，分别测试默认 `for /f`、仅设 `delims=`、`eol=` 不同位置、四种 `in (...)` 引号/命令/文件形式以及 `tokens=1,2*` 的变量分配结果，并捕获所有输出断言预期结果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, pathlib

def write_bat(name, lines):
    p = pathlib.Path(name)
    p.write_bytes(('\r\n'.join(lines) + '\r\n').encode('ascii'))
    return p

# Test data file (ASCII, CRLF)
pathlib.Path('lines.txt').write_bytes(
    b';comment header line\r\nfirst item\r\nsecond line with spaces\r\nalpha,beta,gamma\r\n'
)

# Form 1: default for /f on filename (default delims space/tab, default eol=;)
write_bat('f_default.bat', [
    '@echo off',
    'for /f %%L in (lines.txt) do echo DEF=[%%L]',
])
r1 = subprocess.run(['cmd', '/c', str(pathlib.Path('f_default.bat').resolve())], capture_output=True)
out1 = [l for l in r1.stdout.decode('ascii', 'replace').replace('\r', '').splitlines() if l]
print('default_for_f_lines=' + str(len(out1)))
print('default_for_f_first_token_check=' + str(out1 == ['DEF=[first]', 'DEF=[second]', 'DEF=[alpha,beta,gamma]']))
assert r1.returncode == 0 and len(out1) == 3
assert not any('comment header' in l for l in out1)
assert 'DEF=[first]' in out1 and 'DEF=[alpha,beta,gamma]' in out1

# Form 2: "delims=" keeps whole line incl spaces, but default eol=; STILL skips semicolon lines
write_bat('f_delims_only.bat', [
    '@echo off',
    'for /f "delims=" %%L in (lines.txt) do echo DEL=[%%L]',
])
r2 = subprocess.run(['cmd', '/c', str(pathlib.Path('f_delims_only.bat').resolve())], capture_output=True)
out2 = [l for l in r2.stdout.decode('ascii', 'replace').replace('\r', '').splitlines() if l]
print('delims_only_lines=' + str(len(out2)))
print('delims_only_keeps_full_line=' + str('DEL=[second line with spaces]' in out2))
print('delims_only_still_skips_semicolon=' + str(len(out2) == 3 and not any('comment header' in l for l in out2)))
assert len(out2) == 3 and 'DEL=[second line with spaces]' in out2

# Form 3: eol= placement at END vs followed by space: "usebackq delims= eol=" vs "usebackq eol= delims="
write_bat('f_eol_end.bat', [
    '@echo off',
    'for /f "usebackq delims= eol=" %%L in ("lines.txt") do echo EO=[%%L]',
])
write_bat('f_eol_mid.bat', [
    '@echo off',
    'for /f "usebackq eol= delims=" %%L in ("lines.txt") do echo EM=[%%L]',
])
r_end = subprocess.run(['cmd', '/c', str(pathlib.Path('f_eol_end.bat').resolve())], capture_output=True)
r_mid = subprocess.run(['cmd', '/c', str(pathlib.Path('f_eol_mid.bat').resolve())], capture_output=True)
o_end = r_end.stdout.decode('ascii', 'replace').replace('\r', '')
o_mid = r_mid.stdout.decode('ascii', 'replace').replace('\r', '')
lines_end = [l for l in o_end.splitlines() if l.startswith('EO=')]
lines_mid = [l for l in o_mid.splitlines() if l.startswith('EM=')]
print('eol_end_option_count=' + str(len(lines_end)))
print('eol_end_option_keeps_semicolon=' + str(any('comment header' in l for l in lines_end)))
print('eol_mid_option_count=' + str(len(lines_mid)))
print('eol_mid_option_keeps_semicolon=' + str(any('comment header' in l for l in lines_mid)))

# Form 4: literal string vs command vs filename in for /f (with and without usebackq)
write_bat('f_forms.bat', [
    '@echo off',
    'for /f "delims=" %%X in ("alpha beta") do echo LIT=[%%X]',
    'for /f "delims=" %%X in (\'echo cmd-ok\') do echo CMD=[%%X]',
    'for /f "usebackq delims=" %%X in (`echo backtick-cmd`) do echo BT=[%%X]',
    'for /f "delims=" %%X in (missing1 missing2) do echo BARE=[%%X]',
])
r4 = subprocess.run(['cmd', '/c', str(pathlib.Path('f_forms.bat').resolve())], capture_output=True)
o4 = r4.stdout.decode('ascii', 'replace').replace('\r', '').splitlines()
lit = [l for l in o4 if l.startswith('LIT=')]
cmdl = [l for l in o4 if l.startswith('CMD=')]
btl = [l for l in o4 if l.startswith('BT=')]
bare = [l for l in o4 if l.startswith('BARE=')]
print('double_quote_literal_string_result=' + lit[0] if lit else 'LIT_MISSING')
print('single_quote_command_output=' + cmdl[0] if cmdl else 'CMD_MISSING')
print('backtick_usebackq_command_output=' + btl[0] if btl else 'BT_MISSING')
print('unquoted_two_words_treated_as_missing_files_zero_iters=' + str(len(bare) == 0))
assert len(lit) == 1 and lit[0] == 'LIT=[alpha beta]'
assert cmdl == ['CMD=[cmd-ok]'] and btl == ['BT=[backtick-cmd]'] and len(bare) == 0

# Form 5: tokens=1,2* delims=,
write_bat('f_tokens.bat', [
    '@echo off',
    'for /f "tokens=1,2* delims=," %%A in (lines.txt) do echo T=%%A _ %%B _ %%C',
])
rt = subprocess.run(['cmd', '/c', str(pathlib.Path('f_tokens.bat').resolve())], capture_output=True)
ot = [l for l in rt.stdout.decode('ascii', 'replace').replace('\r', '').splitlines() if l.startswith('T=')]
star_line = next((l for l in ot if l.startswith('T=alpha')), '')
print('tokens_star_sample=' + star_line)
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_for_f_lines=3
default_for_f_first_token_check=True
delims_only_lines=3
delims_only_keeps_full_line=True
delims_only_still_skips_semicolon=True
eol_end_option_count=4
eol_end_option_keeps_semicolon=True
eol_mid_option_count=4
eol_mid_option_keeps_semicolon=True
double_quote_literal_string_result=LIT=[alpha beta]
single_quote_command_output=CMD=[cmd-ok]
backtick_usebackq_command_output=BT=[backtick-cmd]
unquoted_two_words_treated_as_missing_files_zero_iters=True
tokens_star_sample=T=alpha _ beta _ gamma
```

![批处理 for /f 与 set /a 循环避坑实测：eol 注释行、引号语义、延迟扩展与前导零八进制 终端实测输出截图](/images/cmd-for-loops-output.png)

前四行演示默认 for /f 的「沉默丢数据」：文件里明明写了 4 行，默认循环只跑了 `default_for_f_lines=3` 次，跳过的正是开头 `;comment header line` 那一行（因为默认注释符 eol 是分号）。同时输出检查 `default_for_f_first_token_check=True` 证明每行只拿到了第一个空格前的词——first item 只剩第一个单词，second line with spaces 只剩第二个单词的首词；而 alpha,beta,gamma 没被拆开，因为逗号根本不是默认分隔符，默认分隔符只有空格和 Tab。

第二组只把分隔符参数置空（空分隔符选项）：空格保住了，second line with spaces 整行完整输出（`delims_only_keeps_full_line=True`），但行数依然是 `delims_only_lines=3`——因为只改分隔符没有关掉默认的 eol 注释符，分号开头的行照样被跳过（`delims_only_still_skips_semicolon=True`）。如果你读的是一个带注释头的 ini 或清单文件，只把分隔符置空就会悄悄漏掉分号开头的行。

第三组测试把注释符参数 eol 显式置空来关闭注释过滤：实测 eol 写在选项串末尾（跟在分隔符参数后面）和 eol 放在前面再接分隔符参数两种顺序，循环都拿到了 4 行，且分号注释行都被完整保留（`eol_end_option_count=4`、`eol_end_option_keeps_semicolon=True`、`eol_mid_option_count=4`、`eol_mid_option_keeps_semicolon=True`）。所以在 Windows cmd.exe 实测中，只要写空的 eol 赋值项就能可靠禁用默认分号注释——重点是别忘了写它。

接下来几行把括号内三种引号规则演示清楚：不加 usebackq 时，双引号包住的 alpha beta 代表字面字符串本身，循环 1 次输出（`double_quote_literal_string_result` 字段记录了完整行内容）；单引号包住 echo 命令代表要执行的命令，cmd.exe 先执行这条命令再把它的 stdout 当输入喂给循环，所以拿到命令输出（`single_quote_command_output=CMD=[cmd-ok]`）。不带引号写两个单词 missing1 missing2 时，它们被当成两个要打开的文件名——因为当前目录不存在这两个文件，循环体一次都没执行（`unquoted_two_words_treated_as_missing_files_zero_iters=True`）。新手常以为圆括号里写两个词是遍历单词列表，结果当这些词恰好是磁盘上真实存在的文件名时就被当成文件读取了——纯字面列表请用不带 /f 的普通 for 循环！

而加了 usebackq 开关后规则重新洗牌：双引号变成文件名（用于路径带空格的文件），键盘数字 1 左侧的**反引号字符（backtick）**才代表命令——脚本里用反引号包住命令实测拿到了输出（`backtick_usebackq_command_output=BT=[backtick-cmd]` 字段行可见完整结果）。

最后一条输出展示了 `tokens` 参数设为 1,2* 时的变量分配约定：输出行 `tokens_star_sample=T=alpha _ beta _ gamma` 表示第 1 段 alpha 给起点变量 A，第 2 段 beta 给下一个字母变量 B，星号星号参数（星号）代表剩余全部内容交给再下一个字母变量 C——如果后面还有更多逗号分隔字段，C 里会保留整段剩余文本而不只是第 3 段。

## 常见报错与排查对照

写 `for /f` 脚本时最常见的失效现象排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 遍历 `.ini` / 配置清单文件时发现带 `;` 的行或注释下面紧跟的项莫名其妙消失了 | `for /f` 默认的 eol 分号注释符 会跳过以分号开头的行 | 在选项字符串里显式加空的 `eol=` 禁用分号注释（并配合 `delims=` 按需要保留整行） |
| 想遍历空格分隔的一组名字 `for /f %%i in (apple banana) do ...` 结果一个都没输出 | `for /f` 括号里无引号内容被当成文件名列表，它试图打开名为 apple 和 banana 的文件失败 | 遍历一组已知字符串去掉 `/f` 用普通 `for %%i in (apple banana) do ...`；或给列表加双引号当单字符串再用分隔符切 |
| 想遍历目录下匹配的文件名却拿到了整行别的文本，或命令执行结果没被读取 | 混淆了普通 `for` 与 `for /f` 对括号集合的解释规则 | 遍历文件用普通 `for %%F in (*.txt)`；遍历**另一条命令的输出**才用 `for /f "delims=" %%L in ('命令') do ...`（单引号包命令） |
| 循环里用 `set /a n+=1` 计数，循环结束后拿到正确总数，循环内 echo 却一直是 0 | 括号块内 `%n%` 在解析阶段被替换为初始值，后续累加改变的是变量但 `%n%` 文本已固定 | 开启 `setlocal enabledelayedexpansion` 并在循环块内写 `!n!`；注意循环变量本身是 `%%i` 不是 `!i!` |
| `set /a` 计算小时分钟（如 08 点减 1 小时）报错「Invalid number」或结果莫名其妙变成 8 进制的数 | `set /a` 把以 `0` 开头的数字常量解释为八进制（08/09 不是合法八进制数字） | 计算前把前导零去掉（例如补一位前缀数字再减去该位数值，或用子串去零），避免裸写带前导零的字符串进 `set /a` |

## 进阶实战：延迟扩展精确值、set /a 进制细节与三种文件遍历 for 的范围差异

进阶脚本用精确断言对比括号循环里 `%n%` 与 `!n!` 的输出序列；测试 `set /a` 对八进制 `010`、非法八进制 `08`（预设变量为哨兵值验证是否被覆盖）与十六进制 `0x10+0x10` 的处理；在构造好的多层目录树里对比 `for /d`、`for /r` 与普通 `for` 各自能捞到哪些文件或目录，并验证变量后缀修饰符 `~x`、`~n`、`~nx`（配合 cmd 的 `^|` 竖线转义）的提取结果。

```python
import subprocess, pathlib

def write_bat(name, lines):
    p = pathlib.Path(name)
    p.write_bytes(('\r\n'.join(lines) + '\r\n').encode('ascii'))
    return p

def run_bat(name):
    r = subprocess.run(['cmd', '/c', str(pathlib.Path(name).resolve())], capture_output=True)
    return r.returncode, r.stdout.decode('ascii', 'replace').replace('\r', ''), r.stderr.decode('ascii', 'replace').replace('\r', '')

# 1. Percent expansion vs delayed expansion inside FOR loop body
write_bat('loop_percent.bat', [
    '@echo off',
    'setlocal',
    'set n=0',
    'for %%i in (1 2 3) do (',
    '  set /a n+=1 >nul',
    '  echo P=%%i:%n%',
    ')',
])
_, op, _ = run_bat('loop_percent.bat')
pvals = [l.split('P=')[1] for l in op.splitlines() if l.startswith('P=')]
print('percent_loop_values=' + ','.join(pvals))

write_bat('loop_delayed.bat', [
    '@echo off',
    'setlocal enabledelayedexpansion',
    'set n=0',
    'for %%i in (1 2 3) do (',
    '  set /a n+=1 >nul',
    '  echo D=%%i:!n!',
    ')',
])
_, od, _ = run_bat('loop_delayed.bat')
dvals = [l.split('D=')[1] for l in od.splitlines() if l.startswith('D=')]
print('delayed_loop_values=' + ','.join(dvals))
assert pvals == ['1:0', '2:0', '3:0'], pvals
assert dvals == ['1:1', '2:2', '3:3'], dvals

# 2. set /a octal and hex literal parsing trap!
write_bat('seta_num.bat', [
    '@echo off',
    'set /a oct010=010 >nul',
    'set "y=UNCHANGED"',
    'set /a y=08 >nul',
    'set /a hexsum=0x10+0x10 >nul',
    'echo oct010=%oct010%',
    'echo y_after_invalid_08=%y%',
    'echo hexsum=%hexsum%',
    'exit /b 0',
])
rc_a, oa, ea = run_bat('seta_num.bat')
for l in oa.splitlines():
    if '=' in l and ('oct010' in l or 'y_after' in l or 'hexsum' in l):
        print('seta_' + l.strip())
print('invalid_octal_08_prints_stderr_error=' + str('octal' in ea.lower() or 'Invalid' in ea or len(ea.strip()) > 0))

# 3. for /d directories only vs for /r recursive files vs plain for wildcard
tree = pathlib.Path('lab-tree')
(tree / 'subA' / 'deep').mkdir(parents=True, exist_ok=True)
(tree / 'subB').mkdir(parents=True, exist_ok=True)
(tree / 'root.txt').write_text('r', encoding='ascii')
(tree / 'subA' / 'inner.txt').write_text('i', encoding='ascii')
(tree / 'subA' / 'deep' / 'deep.txt').write_text('d', encoding='ascii')
(tree / 'subA' / 'note.log').write_text('n', encoding='ascii')

write_bat('loops_tree.bat', [
    '@echo off',
    'cd lab-tree',
    'for /d %%D in (sub*) do echo DIR=%%~nxD',
    'for /r . %%F in (*.txt) do echo RF=%%~nxF',
    'for %%F in (*.txt) do echo TOP=%%~nxF',
])
_, ot2, _ = run_bat('loops_tree.bat')
dirs = sorted(l[4:] for l in ot2.splitlines() if l.startswith('DIR='))
rfiles = sorted(l[3:] for l in ot2.splitlines() if l.startswith('RF='))
topfiles = sorted(l[4:] for l in ot2.splitlines() if l.startswith('TOP='))
print('for_d_dirs=' + ','.join(dirs))
print('for_r_recursive_txt_basenames=' + ','.join(rfiles))
print('plain_for_top_level_only=' + ','.join(topfiles))
assert dirs == ['subA', 'subB'] and rfiles == ['deep.txt', 'inner.txt', 'root.txt'] and topfiles == ['root.txt']

# 4. Variable suffix modifiers ~f ~nx ~dp ~x on %%F
write_bat('loops_mods.bat', [
    '@echo off',
    'cd lab-tree',
    'for %%F in (root.txt) do echo MODS=%%~xF^|%%~nF^|%%~nxF',
])
_, om, _ = run_bat('loops_mods.bat')
modline = next(l.strip() for l in om.splitlines() if l.startswith('MODS='))
print('var_suffix_modifiers_ext_basename_full_ok=' + str(modline.split('=')[1].split(chr(124)) == ['.txt', 'root', 'root.txt']))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
percent_loop_values=1:0,2:0,3:0
delayed_loop_values=1:1,2:2,3:3
seta_oct010=8
seta_y_after_invalid_08=UNCHANGED
seta_hexsum=32
invalid_octal_08_prints_stderr_error=True
for_d_dirs=subA,subB
for_r_recursive_txt_basenames=deep.txt,inner.txt,root.txt
plain_for_top_level_only=root.txt
var_suffix_modifiers_ext_basename_full_ok=True
```

延迟扩展实验给出最直观的数值证据：同样 `set n=0` 后在 `for` 循环里累加 3 次，用 `%n%` 打印的序列是 `percent_loop_values=1:0,2:0,3:0`——每一次打印的 n 值都是 `0`！因为整个 `for %%i in (1 2 3) do (...)` 括号块在第一次执行前就被 `cmd` 把 `%n%` 替换成了字面 `0`。开启 `enabledelayedexpansion` 并改写为 `!n!` 后，输出序列精确变成 `delayed_loop_values=1:1,2:2,3:3`。顺带强调一个脚本里极易犯的变量引用错误：`for` 循环变量 `%%i` 属于批处理参数替换体系，要写成 `%%i`；延迟扩展 `!...!` 只对 `set` 定义的环境变量生效——如果把循环变量写成 `!i!`，展开出来会是空字符串（我们在调试本脚本时就实测踩到了 `!i!` 展开为空只打印 `:1` 的真实现象），两者千万别混。

`set /a` 进制测试数据精准：`oct010` 赋值为 `010`，打印 `seta_oct010=8`——八进制 `10` 转成十进制确实是 `8`。先把 `y` 设为字符串 `UNCHANGED`，再执行 `set /a y=08`：结果打印 `seta_y_after_invalid_08=UNCHANGED`，同时 stderr 里确实输出了错误信息（`invalid_octal_08_prints_stderr_error=True`）！这说明非法八进制 `08` 不仅报错，**赋值根本没执行**，原变量值侥幸保住——但如果原变量本来是上次循环留下的旧数字，静默沿用一个错误的旧值做后续计算更危险。十六进制方面 `0x10 + 0x10` 正确算出十进制 `32`（`seta_hexsum=32`）。

目录遍历三种 `for` 对比清晰：在包含 `subA`（含 `deep` 子目录）、`subB` 子目录和根文件 `root.txt` 的树里执行 `for /d` 只拿到两个一层子目录 `subA,subB`（`for_d_dirs=subA,subB`，`subA` 里的深层目录不会被 `for /d` 递归进去）；`for /r . %%F in (*.txt)` 递归整棵目录树，把三个目录下的 `.txt` 文件全捞出来，排序后文件名为 `deep.txt,inner.txt,root.txt`（`for_r_recursive_txt_basenames` 行），不含非 `.txt` 的 `note.log`；而不带 `/d` 或 `/r` 的普通 `for %%F in (*.txt)` 只在当前目录非递归匹配，结果只有 `root.txt`（`plain_for_top_level_only=root.txt`）。

变量修饰符测试用 `%%~xF`（纯扩展名 `.txt`）、`%%~nF`（去扩展名文件名 `root`）和 `%%~nxF`（带扩展名完整文件名 `root.txt`）三个修饰符依次提取，Python 侧按竖线拆开后精确等于 `['.txt', 'root', 'root.txt']`（`var_suffix_modifiers_ext_basename_full_ok=True`）。这里顺带演示了一个真实的 cmd 语法细节：在 `.bat` 里写 `echo A|B` 如果不加 `^` 转义，cmd 会直接把竖线当**管道命令分隔符**切去执行（我们初版脚本没写 `^|` 时整行被管道拆碎、一个输出都没拿到）；写成 `%%~xF^|%%~nF^|%%~nxF` 才把字面竖线正常打印出来。

## 注意事项与适用边界

- 本文所有测试 `.bat` 均为纯 ASCII 且 CRLF 换行；批处理含非 ASCII 字符时，`cmd.exe` 按系统 OEM 代码页（简体中文版 Windows 通常是 CP936/GBK）逐字节解析文件，UTF-8（尤其带 BOM 的 UTF-8）中文批处理容易出现标签乱码或命令解析异常，跨编码环境脚本建议改用 PowerShell
- `for /f` 逐行读取时默认也会跳过完全空白的空行（空行产生 0 个 token），如果空行在你的数据里有意义（如固定行号协议），需要先专门预处理或用其他方式读取
- `for /f` 命令执行形式（单引号或 usebackq 反引号）内部会启动一个子 `cmd.exe /c` 来跑命令；如果命令里本身含双引号（如带路径的程序名加参数），往往需要加 `usebackq` 调整引号结构或在子命令外层再套一层转义，否则路径空格会把命令切断
- 大量循环累加时 `set /a` 是 32 位有符号整数运算（超出 `2147483647` 会溢出回绕，不支持浮点）；涉及大整数或小数统计请用 PowerShell 或 Node/Python 代替批处理算术

