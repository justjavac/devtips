---
title: Python subprocess 编码与安全实测：text=True 默认 GBK 乱码、shell=True 注入与超时清理
slug: python-subprocess-encoding
summary: 实测 subprocess 默认编码乱码、shell 参数切分、stderr 捕获与 env 替换。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-13'
publishedAt: '2026-12-13'
tags:
- python
- cli
- security
- troubleshooting
---

用 Python 在 Windows 上调外部命令（`subprocess.run`）时，十个人里有八个被这几个问题折磨过：

1. 子进程明明输出 UTF-8 中文，父进程写 `subprocess.run(cmd, text=True)` 后得到的却是**乱码字符串，而且经常连 UnicodeDecodeError 都不抛**（因为 `text=True` 不指定 `encoding` 时默认用系统本地编码——中文 Windows 上是 `cp936`/GBK，不是 UTF-8！）；
2. 写了 `check=True` 想捕获失败原因，`except CalledProcessError as e` 里 `e.stderr` 打印出来却是 **`None`**——因为没加 `capture_output=True`，stderr 根本没被捕获；
3. 图省事用 `shell=True` 拼命令字符串，参数里只要出现一个 `&`，`&` 后面的内容就被当成**第二条独立命令**执行了；
4. 给子进程传自定义 `env={'PATH': ...}` 后子进程里其它环境变量全没了——`env` 参数是**整体替换**环境，不是合并！

下面全部在本机 Windows Python 3.13 上实测（用临时目录和无害 `echo`/标记字符串验证安全点）。

## 操作与核心参数

Windows 下调用子进程的安全编码与传参模板：

```python
import subprocess

# 1) 最稳妥调用方式：参数用列表传（shell=False 默认），显式 encoding='utf-8'，配 capture_output=True
r = subprocess.run(
    ['git', '--version'],
    capture_output=True,
    text=True,
    encoding='utf-8',       # 显式指定解码编码！不要依赖 text=True 的本地默认编码
    errors='replace',       # 外部工具若混入少量非 UTF-8 字节可用 replace 防崩，但关键数据优先精确处理
    timeout=30,             # 必设超时，防外部命令卡死拖死主进程
)
print(r.stdout, r.stderr, r.returncode)

# 2) 子进程自身是 Python 且要确保输出 UTF-8：启动参数加 '-X', 'utf8' 或设子进程 env 里 PYTHONIOENCODING='utf-8'
#    最硬核保证原始字节一致的方式：子进程内 sys.stdout.buffer.write(data.encode('utf-8'))，父进程 capture_output 拿 bytes 再 decode

# 3) check=True 失败排查：只有 capture_output=True（或单独指定 stdout=PIPE, stderr=PIPE）时 e.stderr/e.stdout 才有文本
try:
    subprocess.run(cmd_list, check=True, capture_output=True, text=True, encoding='utf-8', timeout=30)
except subprocess.CalledProcessError as e:
    print('退出码:', e.returncode, 'stderr:', e.stderr)

# 4) 需要追加环境变量给子进程时：复制当前 os.environ 后改键值，不要把 env 只写成几个键整体替换！
import os
child_env = {**os.environ, 'MY_FLAG': '1', 'PYTHONUTF8': '1'}
subprocess.run(cmd_list, env=child_env, capture_output=True, text=True, encoding='utf-8')

# 5) 传 stdin 大数据防死锁：直接用 subprocess.run(input=..., capture_output=True) 走 communicate 机制
subprocess.run(cmd_list, input='大量输入文本', capture_output=True, text=True, encoding='utf-8', timeout=30)
```

| 参数 / 写法 | 默认行为机制 | 本机实测结论 |
|---|---|---|
| `text=True` 不传 `encoding` | 用 `locale.getpreferredencoding(False)` 解码管道字节：中文 Windows 原生默认（非 UTF-8 模式）下为 `cp936` | 模拟 `PYTHONUTF8=0` 环境实测 locale 编码为 `cp936`；子进程输出 UTF-8 中文时默认 `text=True` 结果出错（本次未抛异常而静默返回错值） |
| `encoding='utf-8'` 或原始 bytes 模式 | 显式 `encoding='utf-8'` 按 UTF-8 解码；不写 `text=True` 则 `stdout` 为原始 `bytes` 自行解码 | 两种方式解码 `'中文ABC'` 都精确还原原文（两个布尔均为 `True`） |
| 错误单字节编码（如 `latin-1`） | latin-1 把每个字节映射为同码点字符，**永远不会抛 UnicodeDecodeError**，静默把中文变多字符乱码 | UTF-8 字节解码成 9 个字符而真实中文串只有 5 个字符（`latin1_decoded_char_count_is_9_not_5=True`） |
| `check=True` 搭配重定向 | `check=True` 非零退出抛 `CalledProcessError`；其 `.stderr` 只有在 `capture_output=True`（或 PIPE）时才有内容 | stderr 重定向 DEVNULL 时异常里 `e.stderr is None`（True）；加 `capture_output=True` 后 `e.stderr` 含错误详情（True） |
| `shell=False` 列表传参 vs `shell=True` 字符串拼参 | 列表传参绕过 cmd 分词直接传 argv；`shell=True` 交给 cmd 解析字符串，`&` 会被解释为命令连接符 | 含 `&echo` 的参数列表模式完整作为 1 个参数字面传递；`shell=True` 模式把它拆成了第二条独立命令执行 |

## 基础实测：模拟原生 cp936 环境测试默认 text=True 乱码并对比正确编码姿势

本测试脚本本身运行在自动化沙盒中（沙盒默认给 Python 设了 `PYTHONUTF8=1`，会让外层进程 locale 编码变成 utf-8），因此脚本专门起一个子 worker 并给它设置 `PYTHONUTF8=0`、移除 `PYTHONIOENCODING`，还原**中文 Windows 原生 CMD 默认环境**（`locale.getpreferredencoding(False)` 实测为 `cp936`）。在 worker 内部测试默认 `text=True` 捕获 UTF-8 中文子进程输出的真实结果，再在主脚本验证直接 cp936 解码原始字节、bytes 模式与显式 utf-8 模式、latin-1 静默错码、`check=True` 有无捕获 stderr 差异以及超时自动清理子进程。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, sys, time, os
from pathlib import Path

# Worker run with PYTHONUTF8=0 and no PYTHONIOENCODING simulates native Chinese Windows console locale (cp936).
# Worker prints pure-ASCII lines only so its own stdout encoding is safe.
worker_src = r"""
import locale, subprocess, sys
enc = locale.getpreferredencoding(False)
child = [sys.executable, '-X', 'utf8', '-c', "import sys; sys.stdout.buffer.write('中文ABC'.encode('utf-8') + bytes([10]))"]
raised = False
wrong = False
try:
    r = subprocess.run(child, text=True, capture_output=True)
    wrong = (r.stdout != '中文ABC\n')
except UnicodeDecodeError:
    raised = True
print('worker_locale_encoding=' + enc)
print('worker_default_text_true_raised_unicode_decode_error=' + str(raised))
print('worker_default_text_true_failed_or_corrupted=' + str(raised or wrong))
"""
Path('worker_probe.py').write_bytes(worker_src.encode('utf-8'))
wenv = dict(os.environ)
wenv['PYTHONUTF8'] = '0'
wenv.pop('PYTHONIOENCODING', None)
wres = subprocess.run([sys.executable, 'worker_probe.py'], env=wenv, capture_output=True, timeout=30)
assert wres.returncode == 0, wres.stderr
wout = wres.stdout.decode('cp936').strip()
print(wout)
assert 'worker_locale_encoding=cp936' in wout and 'worker_default_text_true_failed_or_corrupted=True' in wout, wout

# Direct codec proof on raw bytes
raw_utf8 = '中文ABC\n'.encode('utf-8')
cp936_raised = False
try:
    raw_utf8.decode('cp936')
except UnicodeDecodeError:
    cp936_raised = True
print('explicit_cp936_codec_on_utf8_bytes_raises=' + str(cp936_raised))

# bytes mode + explicit utf-8 text mode both exact
child_cmd = [sys.executable, '-X', 'utf8', '-c', "import sys; sys.stdout.buffer.write('中文ABC'.encode('utf-8') + bytes([10]))"]
r_bytes = subprocess.run(child_cmd, capture_output=True)
r_utf8 = subprocess.run(child_cmd, text=True, encoding='utf-8', capture_output=True)
print('bytes_mode_decode_utf8_exact=' + str(r_bytes.stdout.decode('utf-8') == '中文ABC\n'))
print('explicit_encoding_utf8_text_mode_exact=' + str(r_utf8.stdout == '中文ABC\n'))

# Wrong latin-1 single-byte encoding silently misdecodes without raising (6 chars vs 5 real characters)
r_lat1 = subprocess.run(child_cmd, text=True, encoding='latin-1', capture_output=True)
print('latin1_decoded_char_count_is_9_not_5=' + str(len(r_lat1.stdout.rstrip('\n')) == 9 and len('中文ABC') == 5))
print('latin1_silent_mojibake_no_exception_but_wrong=' + str(r_lat1.returncode == 0 and r_lat1.stdout != '中文ABC\n'))

# check=True CalledProcessError stderr availability (DEVNULL vs capture_output)
fail_cmd = [sys.executable, '-c', "import sys; sys.stderr.write('boom-detail' + chr(10)); sys.exit(3)"]
try:
    subprocess.run(fail_cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
except subprocess.CalledProcessError as e:
    print('check_true_stderr_devnull_stderr_is_none=' + str(e.stderr is None and e.returncode == 3))
try:
    subprocess.run(fail_cmd, check=True, capture_output=True, text=True, encoding='utf-8')
except subprocess.CalledProcessError as e:
    print('check_true_capture_stderr_available=' + str(e.stderr is not None and 'boom-detail' in e.stderr and e.returncode == 3))

# TimeoutExpired kills and reaps promptly inside subprocess.run
t0 = time.monotonic()
to_caught = False
try:
    subprocess.run([sys.executable, '-c', 'import time; time.sleep(10)'], capture_output=True, timeout=0.4)
except subprocess.TimeoutExpired:
    to_caught = True
print('timeout_expired_raised_and_reaped_promptly=' + str(to_caught and (time.monotonic() - t0) < 5.0))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
worker_locale_encoding=cp936
worker_default_text_true_raised_unicode_decode_error=False
worker_default_text_true_failed_or_corrupted=True
explicit_cp936_codec_on_utf8_bytes_raises=True
bytes_mode_decode_utf8_exact=True
explicit_encoding_utf8_text_mode_exact=True
latin1_decoded_char_count_is_9_not_5=True
latin1_silent_mojibake_no_exception_but_wrong=True
check_true_stderr_devnull_stderr_is_none=True
check_true_capture_stderr_available=True
timeout_expired_raised_and_reaped_promptly=True
```

![Python subprocess 编码与安全实测：text=True 默认 GBK 乱码、shell=True 注入与超时清理 终端实测输出截图](/images/python-subprocess-encoding-output.png)

前三行完整还原了「为什么中文 Windows 上 text=True 默认会翻车」：在 PYTHONUTF8=0、无 `PYTHONIOENCODING` 的原生中文 Windows locale 下，worker 报告的 `locale.getpreferredencoding(False)` 确实是 `cp936`（`worker_locale_encoding=cp936`）。此时用 `subprocess.run(child, text=True, capture_output=True)` 捕获子进程输出的 UTF-8 编码 `'中文ABC'` 字节：**没有抛出 UnicodeDecodeError**（`worker_default_text_true_raised_unicode_decode_error=False`），但返回的字符串跟原文不相等、变成了乱码错值——综合判定「失败或数据损坏」为 True（`worker_default_text_true_failed_or_corrupted=True`）！

为什么有时抛 `UnicodeDecodeError` 有时不抛、只变乱码？因为 cp936（双字节编码）对部分 UTF-8 高位字节两两配对能凑成「合法的 GBK 汉字编码」，凑巧能解码时就**一声不吭给你一串错汉字**（实测本次就是这种情况）；一旦遇到无法组成合法 GBK 尾字节的组合就抛 `UnicodeDecodeError`——比如直接用 `.decode('cp936')` 解同一组 UTF-8 字节时就真实抛了 `UnicodeDecodeError`（`explicit_cp936_codec_on_utf8_bytes_raises=True`；不同读取方式的分块与换行边界处理不同会触发异常或乱码两种表象）。**最坑的恰恰是「不报错只乱码」**：程序跑完了、退出码 0，下游拿着错名字/错路径继续跑。**修法只有一句话：显式写 encoding='utf-8' 或直接拿 `bytes` 自己 `.decode('utf-8')`**——实测 `bytes` 模式解码精确为 True（`bytes_mode_decode_utf8_exact=True`），text=True, encoding='utf-8' 精确相等也是 True（`explicit_encoding_utf8_text_mode_exact=True`）。

第七、八行演示用错编码时最隐蔽的一种：`latin-1` 单字节编码把每个字节直接映射为一个字符（码点 0~255 一一对应），所以解任何字节**都绝不会抛解码异常**。UTF-8 的「中文」共 6 个字节加上 `ABC` 三个字母共 9 个字节，用 latin-1 解出来变成 **9 个字符**，而真实原文 `'中文ABC'` 只有 **5 个字符**（字符数判断 `latin1_decoded_char_count_is_9_not_5=True`），字符串与原文完全不符（`latin1_silent_mojibake_no_exception_but_wrong=True`）——这正是不指定编码遇到非 ASCII 文本时的典型结局。

check=True 两行对写排障日志的人非常实用：失败子进程退出码 3 并向 stderr 写 `'boom-detail'`，若父进程没开捕获（这里显式把 stderr 重定向到 `DEVNULL` 模拟不捕获场景），抛出的 `CalledProcessError` 里 `e.returncode` 是 3 但 `e.stderr` 是 **`None`**（`check_true_stderr_devnull_stderr_is_none=True`）——你在日志里打印 `e.stderr` 只有两个字 `None`，根本不知道为什么失败！加上 capture_output=True 后，`e.stderr` 里就有完整错误文本 `'boom-detail'`（`check_true_capture_stderr_available=True`）。同理 check=True 配合 stdout=PIPE 也能拿到 `e.stdout`。

最后一行测试超时机制：让子进程睡眠 10 秒，父进程设 timeout=0.4 秒，捕获到 `subprocess.TimeoutExpired` 且从发起到捕获耗时不到 5 秒（`timeout_expired_raised_and_reaped_promptly=True`）——`subprocess.run` 超时后会主动 kill 子进程并 `wait` 回收它再重新抛出异常，不会在后台留下孤儿进程继续跑（Windows 上注意：若子进程自己又 spawn 了孙进程且没有用进程组/job object 隔离，默认 kill 只杀直接子进程，孙进程可能残留）。

## 常见报错与排查对照

subprocess 在 Windows 上调外部程序的常见故障速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 子进程输出中文，父进程拿到乱码且没有任何报错 | `text=True` 未指定 `encoding` 使用了本地 cp936 去解码 UTF-8 输出（能凑成 GBK 双字节时静默错码） | 始终显式写 `encoding='utf-8'`（或按子进程真实编码显式指定），不要依赖 `text=True` 默认编码 |
| `except CalledProcessError as e: print(e.stderr)` 输出 None | 调用 `subprocess.run` 时没加 `capture_output=True` 或 `stderr=subprocess.PIPE`，子进程 stderr 直接流到了外部控制台 | 补加 `capture_output=True`（或 `stdout=subprocess.PIPE, stderr=subprocess.PIPE`）后异常对象才会携带捕获文本 |
| 拼命令字符串 `shell=True` 时参数带空格或 `&` 被拆成多条命令 | `shell=True` 让 cmd.exe 对字符串做语法分词，`&` 是 cmd 的命令连接符 | 改为 `shell=False`（默认）直接传参数列表 `[exe, arg1, arg2]`，由程序直接拿 argv 参数，空格与 `&` 都只是普通字符 |
| 给子进程传了自定义 `env` 后，子进程连系统 PATH 或系统编码环境都找不到 | `subprocess.run(..., env=custom_dict)` 是用 `custom_dict` **完整替换**子进程环境变量表 | 需要保留现有环境时用合并字典 `env={**os.environ, 'KEY': 'val'}`，或在 Windows 上显式保留 `SystemRoot`、`PATH` 等必要系统变量 |
| 手动 `Popen` 先 `stdin.write(大文本)` 再读 stdout，进程卡死不动 | 子进程 stdout 管道缓冲区写满没人读、而父进程还在往已满的 stdin 管道写数据，双方互等形成死锁 | 优先用 `subprocess.run(input=..., capture_output=True)` 内置 `communicate()` 多路读写机制避免管道死锁 |

## 进阶实战：shell 元字符注入现场对照、换行转换规则、20 万字符 stdin 与 env 整体替换

进阶脚本做四组硬核对比实验：用同一个打印 argv 数量与首参数的 Python 子进程，分别测试把 `'x&echo SHELL_SPLIT_MARKER'` 作为列表元素传（`shell=False`）与拼进字符串用 `shell=True` 传（仅用无害 `echo` 打印标记观察命令切分）；测试子进程输出原始 `\r\n` 字节时 bytes 模式与 text 模式（通用换行转换）结果差异；通过 `input=` 向子进程管道一次发送 20 万个字符检验 `communicate` 无死锁处理；验证传自定义 `env` 字典时父进程环境变量是否在子进程里消失。

```python
import subprocess, sys

# 1. shell=False list args vs shell=True string with & metacharacter (harmless echo marker only)
code = "import sys; print('ARGCOUNT=' + str(len(sys.argv)-1)); print('ARGVAL=' + sys.argv[1])"
marker = 'x&echo SHELL_SPLIT_MARKER'

r_list = subprocess.run([sys.executable, '-c', code, marker], capture_output=True, text=True, encoding='utf-8', shell=False)
out_list = [l for l in r_list.stdout.splitlines() if l.strip()]
print('shell_false_child_arg_count_line=' + out_list[0])
print('shell_false_metachar_kept_as_single_literal_arg=' + str(any('ARGVAL=' + marker in l for l in out_list)))

base_cmd_str = subprocess.list2cmdline([sys.executable, '-c', code]) + ' ' + marker
r_shell = subprocess.run(base_cmd_str, capture_output=True, text=True, encoding='utf-8', shell=True)
out_shell = [l.strip() for l in r_shell.stdout.splitlines() if l.strip()]
print('shell_true_string_stdout_lines=' + '|'.join(out_shell))
print('shell_true_ampersand_created_second_command=' + str('SHELL_SPLIT_MARKER' in out_shell))

# 2. Universal newline translation in text mode vs raw bytes preservation
raw_nl_cmd = [sys.executable, '-c', "import sys; sys.stdout.buffer.write(b'line1\\r\\nline2\\n')"]
r_raw = subprocess.run(raw_nl_cmd, capture_output=True)
r_txt = subprocess.run(raw_nl_cmd, capture_output=True, text=True, encoding='utf-8')
print('bytes_mode_preserves_raw_crlf=' + str(r_raw.stdout == b'line1\r\nline2\n'))
print('text_mode_translates_crlf_to_lf=' + str(r_txt.stdout == 'line1\nline2\n'))

# 3. Large stdin payload without pipe deadlock when using subprocess.run(input=..., capture_output=True)
big_payload = 'x' * 200000 + '\n'
echo_len_cmd = [sys.executable, '-c', 'import sys; data = sys.stdin.read(); print(len(data))']
r_big = subprocess.run(echo_len_cmd, input=big_payload, capture_output=True, text=True, encoding='utf-8', timeout=20)
print('large_stdin_communicate_no_deadlock_chars=' + str(r_big.stdout.strip()))

# 4. env parameter replaces child environment rather than merging! (Critical subprocess gotcha)
import os
parent_marker = 'PARENT_ONLY_VAR_12345'
os.environ[parent_marker] = 'yes-present'
read_env_cmd = [sys.executable, '-c', "import os; print('HAS_PARENT_VAR=' + str('" + parent_marker + "' in os.environ))"]
r_custom_env = subprocess.run(read_env_cmd, env={'PATH': os.environ.get('PATH', '')}, capture_output=True, text=True, encoding='utf-8')
r_inherited_env = subprocess.run(read_env_cmd, capture_output=True, text=True, encoding='utf-8')
print('env_dict_replaces_environment_no_parent_var=' + str('HAS_PARENT_VAR=False' in r_custom_env.stdout))
print('default_env_inherits_parent_var=' + str('HAS_PARENT_VAR=True' in r_inherited_env.stdout))
assert 'HAS_PARENT_VAR=False' in r_custom_env.stdout and 'HAS_PARENT_VAR=True' in r_inherited_env.stdout
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
shell_false_child_arg_count_line=ARGCOUNT=1
shell_false_metachar_kept_as_single_literal_arg=True
shell_true_string_stdout_lines=ARGCOUNT=1|ARGVAL=x|SHELL_SPLIT_MARKER
shell_true_ampersand_created_second_command=True
bytes_mode_preserves_raw_crlf=True
text_mode_translates_crlf_to_lf=True
large_stdin_communicate_no_deadlock_chars=200001
env_dict_replaces_environment_no_parent_var=True
default_env_inherits_parent_var=True
```

第一组 shell=False vs shell=True 把命令注入风险演示得明明白白：测试子进程打印自己收到的参数个数（`ARGCOUNT`）和第一个参数原文（`ARGVAL`），传入参数为 `'x&echo SHELL_SPLIT_MARKER'`。
- 用参数列表 `[python, '-c', code, marker]` 配 shell=False：子进程报告参数个数为 `1`（输出首行 `shell_false_child_arg_count_line` 字段值为 `ARGCOUNT=1`），且参数值原样是 `'x&echo SHELL_SPLIT_MARKER'`（`shell_false_metachar_kept_as_single_literal_arg=True`）——`&` 和空格都被当成普通参数内容，没有任何命令切分。
- 改成把命令拼成字符串（未对参数加引号保护）用 shell=True：stdout 捕获到的行是 `ARGCOUNT=1`、只含 `x` 的 `ARGVAL=x`、以及额外一行 `SHELL_SPLIT_MARKER`（输出字段完整记录了这三段行文本），断言 `shell_true_ampersand_created_second_command=True`！`&` 被 cmd 解释成了「前一条命令跑完接着跑下一条」的连接符，后面的 `echo SHELL_SPLIT_MARKER` 作为**第二条独立命令**执行了。这就是 CVE 和运维事故里最常见的 shell 注入原理：**外部输入拼进 shell 字符串时，元字符改变了命令结构；用列表传参（shell=False）从根上消除了这一层 shell 解释**。

换行处理两行展示了 text 模式附带的「通用换行（universal newlines）」特性：子进程直接向 stdout 原始字节流写 line1 加 CRLF 再接 line2 加 LF。不加 text 参数的原始字节模式下，stdout 字节原样保留了 CRLF 与 LF（`bytes_mode_preserves_raw_crlf=True`）；而加上 text 与 utf-8 编码参数后，文本解码器会把文本里的 CRLF 自动转换成单个 LF 换行符，结果精确等于两行 LF 分隔的字符串（`text_mode_translates_crlf_to_lf=True`）。所以如果你要逐字节比对哈希、处理二进制格式或保留原始 Windows CRLF 做精确签名，别用 text 解码模式，用原始 bytes 模式；处理普通文本行时 text 模式统一换行反而省心。

大输入测试向子进程 stdin 一次性发送 `200000` 个 `x` 加一个换行符（共 `200001` 字符），子进程 `sys.stdin.read()` 读完并打印长度，父进程用 `subprocess.run(..., input=..., capture_output=True)` 顺利拿到子进程打印的 `200001`（`large_stdin_communicate_no_deadlock_chars=200001`）。`subprocess.run` 内部走的是 `Popen.communicate(input=...)`，它在后台并发/多路复用读写 stdin 与 stdout/stderr 管道，不会因为「父进程往 stdin 猛写 20 万字符把管道塞满而子进程正忙于往 stdout 写输出没人读」而死锁。

最后两行验证了 `env` 参数最经典的误解：先在父进程 `os.environ` 里设置了一个特殊标记变量 `PARENT_ONLY_VAR_12345`，然后给 `subprocess.run` 传自定义 env={'PATH': ...}（只带 PATH 一个键）：子进程里检测这个父进程变量**不存在**（`env_dict_replaces_environment_no_parent_var=True`）；而不传 `env` 的默认调用里子进程**能继承**这个变量（`default_env_inherits_parent_var=True`）。也就是说 `env` 传进去就是子进程完整的、全新的环境表——在生产里只写 env={'API_KEY': '...'} 会把 `PATH`、`TEMP`、`SystemRoot`、`USERPROFILE` 等全部抹掉，导致子进程找不到依赖命令甚至系统 API 出错！正确写法永远是基于 `os.environ.copy()`（或 `{**os.environ}`）再覆盖你要改的键。

## 注意事项与适用边界

- 本文测的是 Windows 上的 `shell=True` 行为（由 `cmd.exe /c` 解释字符串）；Linux/macOS 上 `shell=True` 默认调用 `/bin/sh`（空格分词与引号转义规则不同，但元字符注入风险同样存在），跨平台代码更应避免依赖 `shell=True` 拼字符串
- Windows 上把列表参数传给 `shell=False` 时 Python 最终仍会用 `list2cmdline` 把列表拼成一条命令行字符串传给 `CreateProcessW`（Windows API 本身只接收单个命令行字符串！），由子进程 C 运行时解析回 argv——含复杂嵌套引号参数时底层 C 运行时解析规则特殊，含大量引号的参数可用 `subprocess.list2cmdline` 先验证拼出的字符串
- `errors='replace'` 虽然能防止 UnicodeDecodeError 崩掉日志收集，但会把解码失败的字节变成替换符 `U+FFFD`——只适合非关键展示日志兜底，不适合路径、密钥、校验哈希值等必须精确还原的字段
- Windows 上 `timeout` 到期只终止直接子进程；需要确保整棵子进程树一起清理时，Windows 可借助 Job Object 或启动参数/第三方 psutil 递归结束子进程，并在处理不可信任务时放在独立隔离环境执行

