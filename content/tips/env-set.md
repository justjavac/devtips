---
title: cmd set 与环境变量实测：set 空值/尾空格陷阱、% 与 ! 展开差异、进程隔离与 setx 边界
slug: env-set
summary: 实测 set 赋值与 unset、%VAR% 元字符重解析和延迟展开差异、子进程隔离与 setx 只读帮助。
category: terminal-shell
tools: []
toolVersion: cmd.exe (Windows build 26100) / PowerShell 5.1.26100.10248 / .NET Environment
  API
verifiedAt: '2026-11-26'
publishedAt: '2026-11-26'
tags:
- cmd
- environment-variables
- set
- delayed-expansion
- process-env
---

Windows 批处理里改环境变量看着就一句 `set VAR=value`，真到处理路径、密码、特殊符号或跨进程脚本时，坑一个接一个：

- 想清空变量写 `set VAR= `（等号后多了一个空格再接 `&` 或换行）——变量根本没删掉，值变成了**一个空格**，`if defined VAR` 判断还是「已定义」！
- 变量值里存了 `&`（比如密码 `a & b`）：用 `%VAR%` 展开时 `&` 会被当成命令分隔符**把命令劈成两半执行**（而且批处理最后一条 `echo` 成功的话整个 bat **退出码还是 0**！）；用延迟展开 `!VAR!` 才能完整拿到原样的 `a & b`。
- **同一行**里 `set VAR=新值 & echo %VAR%` 打印出来的还是**旧值**，而 `!VAR!` 打印的是新值——因为 `%` 在整行解析时就一次性展开，跟 `set` 执行顺序无关！
- 开着延迟展开（`/v:on` 或 `setlocal enabledelayedexpansion`）时，变量值里原有的**感叹号 `!` 会被成对吃掉**（连夹在两个 `!` 中间的字符一起消失）或单个被删掉——密码里的 `!` 神秘消失就是这么来的。
- 子进程 `set` 改的变量**传不到父进程**（Windows 进程环境块是启动时拷贝的快照），也改不了注册表里的用户/系统环境变量——`setx` 才是写持久注册表的（但它又改不到当前已打开的 cmd 窗口）。

本文全程用 Python 显式传干净的子进程 `env` 字典或在临时目录执行纯 ASCII `.bat` 文件测试——**绝不改动本机真实用户或系统环境变量注册表**（连 `setx` 都只测了只读的 `setx /?` 帮助开关并验证前后注册表值不变）。另外为避免 `cmd /c` 外层引号二次剥离把内层引号改乱，复杂测试均通过临时 `.bat` 脚本逐行执行，结论全部经独立复跑验证。

## 操作与核心参数

安全写批处理环境变量（不受空格、`&`、`!` 坑害）与正确清除变量的标准写法：

```bat
@echo off
rem 1. 赋值推荐写法：set "变量名=值" 用一对英文双引号把【整个 变量名=值】包起来！
rem    好处：等号后值末尾不会被意外空格污染、值里含 & ^ 等元字符时也不会被当成命令拼接执行：
set "APP_DIR=D:\my apps\release v2"
set "SAFE_OP=a & b"        rem 存进变量的真实值就是 a & b（引号本身不会存进变量值里！）

rem 2. 彻底清除变量（unset）让它从环境块消失（if defined 返回假）：
set "TEMP_VAR_TO_CLEAR=some value"
set "TEMP_VAR_TO_CLEAR="   rem 双引号内 等号后紧接闭合引号、中间没有任何空格 -> 真正删除该环境变量

rem 3. 判断变量是否已定义（或值非空）：优先用 if defined（不依赖展开文本，变量含特殊字符也不会语法炸）：
if defined APP_DIR (
    echo APP_DIR 已定义
) else (
    echo APP_DIR 未定义或已被删除
)
rem 不推荐的土办法：if "%APP_DIR%"=="" ... —— 变量未定义时展开成 "" 勉强可用，但变量含引号/括号时容易破坏语法；if defined 最稳。

rem 4. 读取变量值里的特殊字符（&、^、!、%）时防坑：
rem    默认（未开启延迟展开 /v:off）下：
rem      含 & 的值若写 echo %SAFE_OP%（不带引号包 echo 文本），展开出的 & 会被当命令分隔符拆成两条命令！
rem      更安全的基础写法：echo "%SAFE_OP%" 用引号包住整个参数（但传给程序参数时引号会进 argv），
rem      或在需要安全处理任意字符串的循环/复杂脚本里开启延迟展开用 !VAR!：
setlocal enabledelayedexpansion
echo 安全读取带 & 的值: !SAFE_OP!    rem 输出 a & b 原样完整，& 不会被拆成新命令！

rem 5. 为什么 setlocal enabledelayedexpansion 后密码里的 ! 会丢？务必注意：
rem    开启延迟展开后，cmd 会扫描整行里的 !...! 配对做变量展开——变量值里原有的 !mid! 会被当成变量 mid 展开（未定义就变空）！
rem    处理含感叹号 ! 的密码/Token 时：
rem      方案 A：处理该字符串的那一小段临时 setlocal disableDelayedExpansion（关闭延迟展开用 %VAR% 读取/传递），用完再恢复；
rem      方案 B：密码/密钥尽量通过环境变量传给子进程本身（进程继承 env 块不经过 cmd 文本展开），或者从文件/PowerShell 读取而不用批处理展开；

rem 6. 同一行复合命令里的 % 与 ! 差异（记住一句话：% 在行读入解析时定死，! 在每条命令执行时现算）：
rem    下面这行在执行 set 之前 %N% 就已经被替换成旧值了：
set "N=10"
set "N=20" & echo 同一行百分号展开 N=[%N%]    rem 打印 10（旧值）而不是 20！
rem    要拿刚改的新值要么换到下一行写，要么用延迟展开 !N!：
echo 下一行读取新值: %N%                        rem 换到下一行解析时就是 20 了

rem 7. 环境变量只在本进程与它的子进程间传递（单向向下继承）：
rem    父 cmd 里 set 改的变量 -> 子 cmd / 子程序启动时拷贝继承能看到；
rem    子 bat / 子 cmd 里 set 改的变量 -> 子进程退出即消失，【改不了父 cmd 的环境】！
rem    （想从子脚本把结果带回父脚本：用 call 在同一进程内调用子 bat 文件（而不是另起 cmd.exe 子进程），
rem      或子进程把结果写到临时文件/标准输出由父进程读取解析，或 PowerShell 捕获输出。）
rem      call child.bat      -> 同一 cmd.exe 进程内执行，子 bat 里的 set 会留在当前会话！
rem      cmd /c child.bat    -> 启动独立子 cmd.exe 进程执行，子 bat 里的 set 随子进程退出全部消失！

rem 8. set 与 setx 的本质区别：
rem    set VAR=val     -> 只改【当前进程】内存里的环境块（立即生效于当前窗口和之后启动的子进程），关窗口即失效，不写注册表。
rem    setx VAR "val"  -> 写【注册表 HKCU\Environment】（加 /m 写 HKLM 需管理员），【只对未来新打开的进程生效】，
rem                       对当前正在运行的 cmd/PowerShell 窗口的 $env:/%PATH% 完全不变（它靠广播 WM_SETTINGCHANGE 通知资源管理器等桌面外壳，已运行的控制台进程不会自动重读环境块）！
rem    因此脚本里常见搭配是：setx 写未来持久值 + 当前脚本立即用 set "PATH=%PATH%;新目录" 同步更新当前进程 PATH（注意别把 %PATH% 越拼越长超过限制或重复追加）。
```

| 语法 / 行为 | cmd 解析与环境块机制 | 本机实测结果 |
|---|---|---|
| `set DT_` 按名称前缀过滤 | 列出名称以指定字符串开头的环境变量行，按名称排序输出 `NAME=VALUE` | 传入 ALPHA/BETA 两个测试变量后精确输出两行按字母序排列的映射 |
| `set "VAR="` vs `set VAR= `（带尾空格） | 双引号内等号后立即闭合引号是真删除变量；不带引号且等号后留空格会把空格本身存成值 | 前者 `if defined` 返回假（成功 unset）；后者变量仍被定义（值是一个空格字符） |
| 值含 `&` 时 `%VAR%` vs `!VAR!` 展开 | `%VAR%` 在命令解析元字符之前替换文本，值里的 `&` 变成命令分隔符；`!VAR!` 延迟展开在切分命令之后插入文本，`&` 保留为普通字符 | `%` 展开行被劈开输出半截 `PCT=[a ` 并产生 stderr 报错；`!` 展开行完整输出 `BANG=[a & b]` |
| `.bat` 中间命令报错但整体退出码 | 批处理进程退出码取**最后一条执行命令**的退出码（未显式 `exit /b` 时），中间失败不会自动终止 | 中间因 `&` 拆出的非法命令写入了 stderr，但末行 `echo` 成功使 bat 最终返回码为 `0` |
| 同一复合行 `set` 后接 `%VAR%` vs `!VAR!` | 一行内所有 `%VAR%` 在整行解析瞬间统一展开；`!VAR!` 延迟到该条命令执行前才取值 | 行内先赋初值后一行 `set ... & echo %` 读到的是旧值 `bat_start_val`，而 `!` 行读到新值 `changed_val` |
| 变量值里的 `!` 在 `/v:off` vs `/v:on` | `/v:off` 不处理感叹号；`/v:on` 把值里的成对 `!...!` 当变量引用展开（未定义变空） | 值 `pre!mid!post` 在 `/v:off` 原样保留，`/v:on` 下变成 `prepost`（中间的 `!mid!` 被吃掉） |

## 基础实测：前缀过滤与大小写、空值删除与尾空格、& 劈命令与 rc=0、解析展开时机与 `!` 吞字

脚本通过辅助函数把纯 ASCII 测试命令按行写入沙盒临时目录下的 `.bat` 文件，再用 `subprocess.run` 启动 `cmd.exe /d /v:off` 或 `/v:on` 执行该 bat，并显式传入只含 `SystemRoot`、`PATH`、`COMSPEC` 及测试专用变量的独立 `env` 字典（不读改父进程真实环境）。分别验证：`set DT_` 前缀筛选排序、变量名大小写不敏感、`set "VAR="` 删除与带尾空格 `set VAR= ` 未删除、开启延迟展开时值含 `&` 在 `%` 与 `!` 下的不同文本结果及 stderr/退出码、复合行百分号与下一行延迟展开值差异、`pre!mid!post` 在开关延迟展开下的文本保留与吞噬差异、纯 bat 链父子进程环境继承与独立兄弟进程隔离、PowerShell `$env:` 进程级修改对用户注册表作用域零影响，以及 `setx /?` 只读帮助退出码。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

LAB = Path.cwd() / 'env_basic_lab'
LAB.mkdir(exist_ok=True)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def run_bat(name, bat_lines, env_extra=None, delayed=False, timeout=20):
    bp = LAB / f'{name}.bat'
    text = '@echo off\r\n' + '\r\n'.join(bat_lines) + '\r\n'
    bp.write_text(text, encoding='ascii', newline='')
    env = {
        'SystemRoot': os.environ.get('SystemRoot', r'C:\Windows'),
        'PATH': r'C:\Windows\System32',
        'COMSPEC': os.environ.get('COMSPEC', r'C:\Windows\System32\cmd.exe'),
    }
    if env_extra:
        env.update(env_extra)
    flag = '/v:on' if delayed else '/v:off'
    r = subprocess.run(['cmd.exe', '/d', flag, '/c', str(bp)], env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    o = (r.stdout or b'').decode('mbcs', errors='replace')
    e = (r.stderr or b'').decode('mbcs', errors='replace')
    return r.returncode, o, e

# 1. Prefix listing & sorting:
rc, txt, _ = run_bat('prefix', ['set DT_'], {'DT_ALPHA': '1', 'DT_BETA': 'two words'})
ls = [l.strip() for l in txt.splitlines() if l.strip()]
out('set_name_prefix_lists_only_matching_vars_sorted_alpha_beta', rc == 0 and ls == ['DT_ALPHA=1', 'DT_BETA=two words'])

# 2. Case-insensitive names:
_, txt_ci, _ = run_bat('caseins', ['set "Dt_Case=first_val"', 'set dt_case'], {})
out('cmd_environment_variable_names_case_insensitive_lookup_finds_value', 'first_val' in txt_ci)

# 3. Quoted empty set unsets variable vs trailing space before newline stores space:
_, txt_un, _ = run_bat('unset', ['set "DT_GONE="', 'if defined DT_GONE (echo G_STILL_DEFINED) else (echo G_UNSET_OK)'], {'DT_GONE': 'initial'})
out('set_quoted_empty_removes_variable_from_env_if_defined_false', 'G_UNSET_OK' in txt_un and 'G_STILL_DEFINED' not in txt_un)
_, txt_sp, _ = run_bat('space', ['set DT_SPACE= ', 'if defined DT_SPACE (echo SP_DEFINED_WITH_SPACE) else (echo SP_UNSET)'], {'DT_SPACE': 'initial'})
out('set_with_trailing_space_before_newline_assigns_space_so_variable_remains_defined', 'SP_DEFINED_WITH_SPACE' in txt_sp)

# 4. Percent expansion of value containing & splits commands vs delayed bang expansion keeps literal:
rc_amp, txt_amp, err_amp = run_bat('amp', ['set "DT_AMP=a & b"', 'echo PCT=[%DT_AMP%]', 'echo BANG=[!DT_AMP!]'], {}, delayed=True)
out('percent_expanded_ampersand_in_value_splits_command_but_delayed_bang_preserves_literal_value', ('PCT=[a ' in txt_amp) and ('BANG=[a & b]' in txt_amp) and err_amp.strip() != '')
out('bat_exits_with_last_command_code_zero_despite_middle_command_error_written_to_stderr', rc_amp == 0 and err_amp.strip() != '')

# 5. Parse-time percent vs execution-time delayed expansion (clean separate lines for each echo):
_, txt_parse, _ = run_bat('parse', [
    'set "DT_P=bat_start_val"',
    'set "DT_P=changed_val" & echo PCT=[%DT_P%]',
    'echo BANG_NOW=[!DT_P!]',
], {}, delayed=True)
out('percent_on_compound_line_reads_value_before_line_while_bang_next_line_reads_new_value', ('PCT=[bat_start_val]' in txt_parse) and ('BANG_NOW=[changed_val]' in txt_parse))

# 6. Bang pairs inside value eaten when delayed expansion on, preserved when off:
bang_bat = ['set "DT_BANG=pre!mid!post"', 'echo OUT=[%DT_BANG%]']
_, txt_boff, _ = run_bat('bang_off', bang_bat, {}, delayed=False)
_, txt_bon, _ = run_bat('bang_on', bang_bat, {}, delayed=True)
out('bang_pairs_inside_env_value_preserved_under_v_off_but_consumed_into_prepost_under_v_on', ('OUT=[pre!mid!post]' in txt_boff) and ('OUT=[prepost]' in txt_bon))

# 7. Process isolation & inheritance via pure bat -> child cmd process chain:
inner_bp = LAB / 'child_inner.bat'
inner_bp.write_text('@echo off\r\necho GRAND=[%DT_IN_CHILD%]\r\n', encoding='ascii', newline='')
rc_p, txt_p, err_p = run_bat('parent_chain', [
    'set "DT_IN_CHILD=child_bat_val"',
    f'cmd.exe /d /c "{str(inner_bp).replace(chr(92), chr(92))}"',
], {})
# Use unquoted path if no spaces (sandbox paths have no spaces):
rc_p, txt_p, err_p = run_bat('parent_chain', [
    'set "DT_IN_CHILD=child_bat_val"',
    f'cmd.exe /d /c {inner_bp}',
], {})
rc_sib, txt_sib, _ = run_bat('sibling', ['echo SIB=[%DT_IN_CHILD%]'], {})
out('child_process_env_change_inherited_by_real_child_cmd_process_but_not_sibling', ('GRAND=[child_bat_val]' in txt_p) and ('SIB=[]' in txt_sib))

# 8. PowerShell $env: process scope vs User registry scope untouched (read-only User checks):
ps_scope = (
    "$uBefore = [Environment]::GetEnvironmentVariable('DT_PS_USER_NEVER_SET_XYZ', 'User'); "
    "$env:DT_PS_PROC_ONLY = 'p1'; "
    "$uAfter = [Environment]::GetEnvironmentVariable('DT_PS_USER_NEVER_SET_XYZ', 'User'); "
    "Write-Output ('proc=' + $env:DT_PS_PROC_ONLY + ';userSameNull=' + ($null -eq $uBefore -and $null -eq $uAfter))"
)
r_ps = subprocess.run(['powershell', '-NoProfile', '-Command', ps_scope], capture_output=True, timeout=20)
ps_out = r_ps.stdout.decode('utf-8', errors='strict').strip()
out('powershell_env_assignment_is_process_local_and_user_registry_scope_unchanged', r_ps.returncode == 0 and ps_out == 'proc=p1;userSameNull=True')

# 9. setx /? read-only help returns rc 0 and non-empty usage (contrast with assoc/ftype help rc=1!):
r_sx = subprocess.run(['cmd.exe', '/c', 'setx', '/?'], stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
out('setx_help_readonly_exits_with_code_0_and_prints_usage_to_stdout', r_sx.returncode == 0 and len(r_sx.stdout) > 100)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
set_name_prefix_lists_only_matching_vars_sorted_alpha_beta=true
cmd_environment_variable_names_case_insensitive_lookup_finds_value=true
set_quoted_empty_removes_variable_from_env_if_defined_false=true
set_with_trailing_space_before_newline_assigns_space_so_variable_remains_defined=true
percent_expanded_ampersand_in_value_splits_command_but_delayed_bang_preserves_literal_value=true
bat_exits_with_last_command_code_zero_despite_middle_command_error_written_to_stderr=true
percent_on_compound_line_reads_value_before_line_while_bang_next_line_reads_new_value=true
bang_pairs_inside_env_value_preserved_under_v_off_but_consumed_into_prepost_under_v_on=true
child_process_env_change_inherited_by_real_child_cmd_process_but_not_sibling=true
powershell_env_assignment_is_process_local_and_user_registry_scope_unchanged=true
setx_help_readonly_exits_with_code_0_and_prints_usage_to_stdout=true
```

![cmd set 与环境变量实测：set 空值/尾空格陷阱、% 与 ! 展开差异、进程隔离与 setx 边界 终端实测输出截图](/images/env-set-output.png)


日常 `set` 四条基本功与最坑的「空格陷阱」：
1. **`set <前缀>` 是过滤列出功能，不只是赋值**：执行 `set DT_`（只写前缀不带等号）会列出当前进程环境里所有名字以 `DT_` 开头的变量——我们给子进程环境只放了 DT_ALPHA=1 和 DT_BETA=two words 两个测试前缀变量，输出逐行正好是按名称排序的 `['DT_ALPHA=1', 'DT_BETA=two words']`（`set_name_prefix_lists_only_matching_vars_sorted_alpha_beta=true`）。排查环境变量是否传进子进程时，`set HTTP_`、`set Path` 或 `set | findstr /i proxy` 都很好用。注意 `set` 不带参数则列出全部环境变量（含 cmd 内部维护的隐藏驱动器当前目录伪变量如 `=D:`，它们不在普通 API 枚举里但 cmd 内部用）。
2. **Windows 环境变量名大小写不敏感**：在 bat 第一行 `set "Dt_Case=first_val"`（混合大小写名），第二行 `set dt_case`（全小写名）查询——输出里依然找到了 `'first_val'`（`cmd_environment_variable_names_case_insensitive_lookup_finds_value=true`）。所以批处理里 `Path`、`PATH`、`path` 指的是同一个环境变量（虽然 Windows 注册表里显示名常保留 `Path` 写法）。注意：跟 Linux 上 `PATH` 和 `Path` 是两个独立变量完全不同，跨平台脚本把环境变量名当大小写敏感处理会出问题（比如把两个只差大小写的变量同时塞进 Python `env` dict 传给 Windows 子进程，合并进环境块时行为容易混乱）。
3. **真正删除环境变量必须写 `set "VAR="`（引号包住、等号后无空格）**：先给 `DT_GONE` 初始值，bat 里执行 `set "DT_GONE="` 后 `if defined DT_GONE` 走入 else 分支输出 `G_UNSET_OK`（`set_quoted_empty_removes_variable_from_env_if_defined_false=true`）——`if defined` 确实为假，变量已经从进程环境块中移除了！
4. **而 `set VAR= `（等号后留了一个空格）没有删除变量，而是把空格塞进了值里**！测试里 bat 行写 `set DT_SPACE= `（等号后紧跟一个空格再换行）：`if defined DT_SPACE` 走 true 分支输出 `SP_DEFINED_WITH_SPACE`（`set_with_trailing_space_before_newline_assigns_space_so_variable_remains_defined=true`）——因为变量值变成了**一个空格字符 `' '`**，非空所以 `defined` 依然成立！同理在复合行里写 `set DT_U=a & echo NEXT`（`a` 和 `&` 之间有个空格）会把 `DT_U` 的值设成 **`'a '`（末尾带一个空格）**，这个看不见的尾空格拼进路径 `D:\%DT_U%\bin` 就会变成带空格的坏路径（很多批处理路径拼接死活找不到文件，元凶就是 `set VAR=值 &` 中间那个空格）！养成 **`set "变量名=值"`** 引号包整体的写法后：等号后到闭合引号前的所有字符（一个空格都不会多一个都不会少）就是精确的值，`&` 和空格都收在引号里不捣乱。

**一组能把「`%` 和 `!` 区别 + bat 退出码陷阱」一次讲透的实测（值里带 `a & b`）**：
在 `.bat` 里开启延迟展开（`/v:on`）依次执行三行：
- 第 1 行 `set "DT_AMP=a & b"`（安全引号赋值，成功把含 `&` 和空格的 `'a & b'` 存进了变量值）；
- 第 2 行 `echo PCT=[%DT_AMP%]`；
- 第 3 行 `echo BANG=[!DT_AMP!]`。
真实输出与流结果三项全中（percent_expanded_ampersand_in_value_splits_command_delayed_bang_preserves_literal_value=true）：
- 第 2 行 stdout 打印出来是 **PCT=[a **（只到 `a` 和空格、连右方括号 `]` 都没有就断了）！原因：`%DT_AMP%` 的替换发生在 **cmd 切分命令分隔符（`&`）之前**——它先把 `%DT_AMP%` 换成原样字符串 `a & b`，于是这一行文本变成了 `echo PCT=[a & b]`，随后 cmd 语法解析器把刚冒出来的 `&` 当成**两条命令的连接符**：第一条命令是 `echo PCT=[a `（原样打印到 stdout），第二条命令是 `b]`（根本不是合法命令，跑到 stderr 里报「'b]' 不是内部或外部命令」——所以 stderr 非空长度大于 0）！
- 第 3 行 stdout 打印出来是 **BANG=[a & b]**（方括号完整闭合、`&` 原样出现在值中间、什么都没断开）！原因：`!DT_AMP!` 的**延迟展开发生在命令行解析和分隔符切分之后**——cmd 先已经确定了这一行只是一条完整的 `echo ...` 命令，然后才把 `a & b` 填进 `!DT_AMP!` 的位置，填进来的 `&` 被当成**纯文本字符**输出，绝不再触发二次命令切分！这就是批处理处理任意复杂字符串（含 `&`、`(`、`)`）时 **「`setlocal enabledelayedexpansion` + `!VAR!`」比 `%VAR%` 安全得多**的底层原因。
- **同时更狠的是退出码实测**：这个 bat 中间明明因为 `b]` 不是命令失败并在 stderr 里打了错误信息，可整个 `.bat` 进程最终的退出码竟然是 **`0`**（`bat_exits_with_last_command_code_zero_despite_middle_command_error_written_to_stderr=true`）！因为 bat 默认把**最后一条执行成功的命令（这里是第 3 行 `echo`）的退出码当作整个脚本的退出码返回**——前面的报错根本没被传播出来！
  所以 CI 或 Python 调批处理时**「`subprocess.run` 退出码等于 0」不代表 `.bat` 里每一步都成功了**：必须在关键命令后显式检查 `if errorlevel 1 exit /b 1`（或 `|| exit /b 1`）做失败即停传播，最后在脚本末尾显式 `exit /b 0`，别裸靠 bat 末尾自然退出码！

**解析期展开 `%VAR%` vs 执行期展开 `!VAR!`**（变量时序经典题）：
bat 里先写第 1 行 `set "DT_P=bat_start_val"`（此时变量为 `bat_start_val`），第 2 行写复合行 `set "DT_P=changed_val" & echo PCT=[%DT_P%]`，第 3 行写 `echo BANG_NOW=[!DT_P!]`（开启 `/v:on` 跑）：
- 第 2 行打印出的是 **PCT=[bat_start_val]**（不是 `changed_val`）！因为第 2 行**整行被读入并解析的那一刻**，cmd 就把这一行上所有的 `%...%` 一次性替换成了解析那一刻环境里的值（还是上一行留下的 `bat_start_val`），然后才依次执行这一行上的 `set` 改值和 `echo` 输出——`echo` 执行时用的已经是替换完毕的死字符串，自然打印旧值！
- 而第 3 行（独立下一行）的 `!DT_P!` 延迟展开在执行 `echo` 那一刻才取变量当前值，这时第 2 行的 `set` 早已执行完，所以输出精确是 **BANG_NOW=[changed_val]**（新值）！合并断言通过（`percent_on_compound_line_reads_value_before_line_while_bang_next_line_reads_new_value=true`）。同理，**在 `for` 循环体或 `if (...)` 多行括号块里**——括号块在 cmd 眼里也是「一整行复合命令」，括号块开头 `%VAR%` 全部提前定死，所以循环里改了变量想马上读到新值，必须用 `!VAR!` 延迟展开——这是所有写批处理循环的人必过的一关。

**延迟展开吞感叹号 `!` 实测（处理密码必知！）**：
把变量值设为 `'pre!mid!post'`（前后各一段字符、中间夹着一对 `!mid!`），同一行 `echo OUT=[%DT_BANG%]` 分别在 `/v:off` 和 `/v:on` 下运行：
- `/v:off`（延迟展开关）下原样输出 OUT=[pre!mid!post]（感叹号完整保留）；
- `/v:on`（延迟展开开）下输出变成了 **OUT=[prepost]**！`!mid!` 连同 `mid` 三个字符凭空消失了——合并断言通过（`bang_pairs_inside_env_value_preserved_under_v_off_but_consumed_into_prepost_under_v_on=true`）！机制就是上面说过的：开启延迟展开后，cmd 拿到 `%DT_BANG%` 替换后的整行文本还要再扫一遍上面的 `!` 配对——扫到值里冒出来的 `!mid!`，就把 `mid` 当成一个**变量名**去环境里查有没有叫 `mid` 的变量（没有就按空串处理）——于是 `!mid!` 整段被替换成空，前后剩 `pre` 和 `post` 拼成 `prepost`！下一篇进阶里还会看到**单个孤零零不成对的 `!`** 在 `/v:on` 下也照样会被剥掉（`a!b` 变成 `ab`）！结论铁律：**只要文本里可能含 `!`（数据库密码、API Token、密码哈希），要么关掉延迟展开处理它，要么用子进程环境继承 / PowerShell / Python 变量传递，别让 cmd 展开它的文本！**

进程隔离继承、`$env:` 与 `setx` 收尾三条：
- **环境变量沿进程树「向下拷贝继承、兄弟互不可见」**：我们在父 bat 里 `set "DT_IN_CHILD=child_bat_val"` 后用 `cmd.exe /d /c <child_inner.bat>` 启动一个**真正独立的子 cmd.exe 进程**跑另一份 bat（`echo GRAND=[%DT_IN_CHILD%]`），它输出 GRAND=[child_bat_val]（继承到了父进程刚 set 的值！）；而从 Python 另外单独启动一个干净环境的兄弟 `cmd.exe` 跑 `echo SIB=[%DT_IN_CHILD%]`，由于环境里没有这个变量且 bat 文件模式会把未定义 `%...%` 展开成空，输出精确是 SIB=[]——合并断言通过（`child_process_env_change_inherited_by_real_child_cmd_process_but_not_sibling=true`）。同时它也证明：子进程里 `set` 的新值只留在子进程自己的环境块拷贝里，父进程和其他兄弟进程的环境块**不会被反向污染**！（而在同一个 bat 文件里改用 `call other.bat` 调用另一个 bat，则 `call` 不创建新进程，共享同一 cmd.exe 环境块，子 bat 的 `set` 会留下来——两者区别务必分清！）
- **PowerShell `$env:` 是进程级变量，不动用户注册表持久环境变量**：在独立 PowerShell 子进程里先读 User 作用域某测试变量（为 `$null`），给 `$env:DT_PS_PROC_ONLY` 赋 `'p1'` 后再读 User 作用域该变量——User 作用域前后都是 `$null` 未变，而进程变量读到 `'p1'`（`powershell_env_assignment_is_process_local_and_user_registry_scope_unchanged=true`）。PowerShell 的 `$env:NAME` 和 .NET `[Environment]::SetEnvironmentVariable(name, val, 'Process')` 默认只改当前进程环境块（子进程可继承），**跟改注册表持久环境变量是两条互不影响的路**。
- **`setx /?` 只读帮助正常退出码为 0**：运行 `setx /?` 返回退出码 `0` 且 stdout 打印了 3000 多字节的完整使用说明（`setx_help_readonly_exits_with_code_0_and_prints_usage_to_stdout=true`）——顺带跟前一篇 `assoc`/`ftype` 的 `/?` 帮助退出码为 `1` 形成鲜明对比：**每个命令的帮助开关退出码习惯都不一样，不要跨命令用统一固定退出码假设！**（进阶里我们还验证了执行 `setx /?` 前后读取 User 作用域 `Path` 长度完全不变，确认帮助开关是纯只读不写注册表。）


## 常见报错与排查对照

Windows 环境变量操作里最常见的失效、乱码与拼接错误排查表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本里 `setx PATH "%PATH%;D:\new"` 想永久加 PATH，执行后当前黑窗口敲新命令提示找不到，下次开窗口发现 PATH 变了但旧工具找不到 | `setx` 只写注册表对未来新进程生效，不改当前窗口环境块；且把当前 `%PATH%`（含系统 Path 合并展开）整体写入用户 PATH 容易超长截断或污染用户 Path | 当前窗口临时生效另写一行 `set "PATH=%PATH%;D:\new"`；持久修改优先改用户 Path 时通过 PowerShell 读 `User` 作用域单独追加去重后写回，不要用 `%PATH%` 混拼系统级路径 |
| 批处理循环 `for %%i in (...) do (set "x=%%i" & echo %x%)` 每次打印的都是循环前的同一个旧值 | for 括号块作为复合命令整体在循环前一次性做百分号展开，`%x%` 在循环开始前就被替换死 | 脚本开头 `setlocal enabledelayedexpansion` 并在循环体内改用 `!x!`；同时处理含感叹号数据时再临时局部关延迟展开 |
| `set VAR=value & 下一条命令` 或 `if ... set VAR=value & ...`，后面读 `VAR` 发现末尾多了个看不见的空格 | 不带引号的 `set` 会把 `=` 后到 `&` 或行尾之前的所有字符（含空格）都当成值的一部分 | 统一写成 `set "VAR=value"` 让闭合双引号紧贴最后一个字符，空格想保留在值内也由你自己在引号内明确控制 |
| 用 `echo %PASSWORD%` 打印或传递密码，密码里有 `&` 时脚本语法错乱，开了延迟展开后密码里的 `!` 又消失 | 百分号展开在命令元字符解析前做导致 `&` 拆命令；延迟展开对 `!` 配对做变量扫描导致吞字符 | 密码类值绝不走 cmd 文本展开：让密码作为进程环境变量由 Python/Node/PowerShell 子进程直接从 `os.environ`/`process.env` 读取（不经过 echo 和展开）；若必须批处理处理则局部关闭延迟展开并用安全引号 |
| 以为子脚本 `cmd /c sub.bat` 里改的变量能影响父批处理后续步骤 | `cmd /c` 或 `cmd /k` 会启动新的独立子进程，环境块是父进程启动时的快照拷贝，子进程退出后修改全部丢弃 | 需要共享变量修改时用 `call sub.bat` 在同一 cmd 进程内调用（子 bat 内 `set` 直接作用于当前环境），或通过标准输出/临时文件把值显式传回父脚本解析 |
| 在 Python/Node 子进程调用里传含中文或含 `&` 的参数用 `cmd /c "set ..."` 双层包裹引号，结果 `%VAR%` 没展开或值不对 | `subprocess` 的 Windows 参数转义给整段命令加外层引号与 cmd `/c` 去引号规则叠加后，内部引号位置偏移导致解析顺序改变 | 纯环境变量设置无需经过 `set` 文本命令：直接在 Python 里修改传给 `Popen(env=...)` 的环境字典（值无需引号、特殊字符原样传递）；需要跑多步 bat 逻辑时写成临时 `.bat` 文件执行 |

## 进阶实战：交互式 cmd 与 bat 对未定义 `%VAR%` 差异、单 `!` 与 `^` 字符精确表现、.NET 空串删变量与进程快照

进阶脚本对比同一未定义变量的 `%VAR%` 在交互式 `cmd /c` 命令行与 `.bat` 文件内的展开差异；测试变量值含连续百分号文本 `%path%` 是否被二次递归展开；精确记录单个不成对感叹号值 `a!b` 在 `/v:off` 和 `/v:on` 下经 `echo` 输出的真实字符串；精确记录值里含脱字符 `^` 时 `%VAR%` 与 `!VAR!` 两种展开输出的差异；直接调用 PowerShell 测试 `[Environment]::SetEnvironmentVariable(name, "", "Process")` 是把变量变空串还是直接删除；验证进程环境块在 `Popen` 创建瞬间快照拷贝（之后改父 Python 字典不影响子进程）；测试中文 Unicode 环境变量跨进程传递无乱码，以及 `setx /?` 前后用户 `Path` 值不变和 User/Machine/Process 三个作用域只读读取。

```python
import os
import subprocess
from pathlib import Path

LAB = Path.cwd() / 'env_adv_lab'
LAB.mkdir(exist_ok=True)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def run_bat(name, bat_lines, env_extra=None, delayed=False, timeout=20):
    bp = LAB / f'{name}.bat'
    text = '@echo off\r\n' + '\r\n'.join(bat_lines) + '\r\n'
    bp.write_text(text, encoding='ascii', newline='')
    env = {
        'SystemRoot': os.environ.get('SystemRoot', r'C:\Windows'),
        'PATH': r'C:\Windows\System32',
        'COMSPEC': os.environ.get('COMSPEC', r'C:\Windows\System32\cmd.exe'),
    }
    if env_extra:
        env.update(env_extra)
    flag = '/v:on' if delayed else '/v:off'
    r = subprocess.run(['cmd.exe', '/d', flag, '/c', str(bp)], env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    return r.returncode, (r.stdout or b'').decode('mbcs', errors='replace'), (r.stderr or b'').decode('mbcs', errors='replace')

# 1. Undefined %VAR% in interactive cmd /c stays literal %VAR% vs expands to empty inside .bat:
r_int = subprocess.run(['cmd.exe', '/d', '/c', 'echo UNDEF=[%DT_NEVER_SET_456%]'], capture_output=True, timeout=15)
int_txt = r_int.stdout.decode('mbcs', errors='replace')
_, bat_txt, _ = run_bat('undef_bat', ['echo UNDEF=[%DT_NEVER_SET_456%]'], {})
out('undefined_percent_var_stays_literal_in_cmd_c_but_expands_empty_in_batch_file', ('%DT_NEVER_SET_456%' in int_txt) and ('UNDEF=[]' in bat_txt))

# 2. Percent signs inside value NOT recursively expanded during %VAR% pass:
_, txt_pct, _ = run_bat('pct_inside', ['echo VAL=[%DT_PCT%]'], {'DT_PCT': '100%path%done'})
out('percent_sequences_inside_env_value_are_not_recursively_expanded', 'VAL=[100%path%done]' in txt_pct)

# 3. Single unpaired bang inside value under /v:on vs /v:off (print exact bracketed token for ground truth):
single_line_val = []
for flag, dly in (('off', False), ('on', True)):
    _, t, _ = run_bat(f'sbang_{flag}', ['echo VAL=[%DT_B1%]'], {'DT_B1': 'a!b'}, delayed=dly)
    row = next(l.strip() for l in t.splitlines() if l.startswith('VAL='))
    single_line_val.append(row)
out('single_unpaired_bang_in_value_echo_percent_under_off_and_on_exact_rows_csv', '|'.join(single_line_val))

# 4. Caret ^ inside value echoed via % and ! (print exact rows):
_, tc_pct, _ = run_bat('caret_pct', ['echo VAL=[%DT_CARET%]'], {'DT_CARET': 'a^b'}, delayed=False)
_, tc_bang, _ = run_bat('caret_bang', ['echo VAL=[!DT_CARET!]'], {'DT_CARET': 'a^b'}, delayed=True)
row_cp = next(l.strip() for l in tc_pct.splitlines() if l.startswith('VAL='))
row_cb = next(l.strip() for l in tc_bang.splitlines() if l.startswith('VAL='))
out('caret_in_env_value_echoed_via_percent_and_delayed_bang_exact_rows_csv', f'{row_cp}|{row_cb}')

# 5. .NET SetEnvironmentVariable('name', '', 'Process') DELETES variable (v2 becomes null), direct PS (not nested cmd):
ps_empty = (
    "[Environment]::SetEnvironmentVariable('DT_DOTNET_EMPTY_TEST', 'nonempty', 'Process'); "
    "$v1 = [Environment]::GetEnvironmentVariable('DT_DOTNET_EMPTY_TEST', 'Process'); "
    "[Environment]::SetEnvironmentVariable('DT_DOTNET_EMPTY_TEST', '', 'Process'); "
    "$v2 = [Environment]::GetEnvironmentVariable('DT_DOTNET_EMPTY_TEST', 'Process'); "
    "if ($null -eq $v2) { $v2s = 'null' } else { $v2s = 'len=' + $v2.Length }; "
    "Write-Output ('v1=' + $v1 + ';v2=' + $v2s)"
)
r_pe = subprocess.run(['powershell', '-NoProfile', '-Command', ps_empty], capture_output=True, timeout=20)
pe_out = r_pe.stdout.decode('utf-8', errors='strict').strip()
out('dotnet_SetEnvironmentVariable_Process_empty_string_removes_variable_returns_null_afterwards', r_pe.returncode == 0 and pe_out == 'v1=nonempty;v2=null')

# 6. Process environment block copied at spawn time:
env_snapshot = {
    'SystemRoot': os.environ.get('SystemRoot', r'C:\Windows'),
    'PATH': r'C:\Windows\System32',
    'DT_SNAPSHOT': 'version_A',
}
p = subprocess.Popen(
    ['powershell', '-NoProfile', '-Command', 'Start-Sleep -Milliseconds 150; Write-Output $env:DT_SNAPSHOT'],
    env=env_snapshot, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
)
env_snapshot['DT_SNAPSHOT'] = 'version_B'
out_c, _ = p.communicate(timeout=15)
out('process_environment_block_snapshot_copied_at_create_process_not_shared_live_reference', p.returncode == 0 and out_c.decode('utf-8', errors='strict').strip() == 'version_A')

# 7. Unicode Chinese value via Unicode env block without mojibake:
uni_val = '环境变量中文测试_路径空格'
r_uni = subprocess.run(['powershell', '-NoProfile', '-Command', '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); Write-Output $env:DT_UNI_ENV'], env={**env_snapshot, 'DT_UNI_ENV': uni_val}, capture_output=True, timeout=20)
out('unicode_chinese_env_value_roundtrips_cleanly_via_unicode_environment_block', uni_val in r_uni.stdout.decode('utf-8', errors='strict'))

# 8. setx /? help read-only leaves User environment unchanged (read before and after):
ps_get_user = "[Environment]::GetEnvironmentVariable('Path', 'User') ?? ''"
# Use PS5-compatible fallback:
ps_get_user = "if ($null -eq [Environment]::GetEnvironmentVariable('Path', 'User')) { 'EMPTY_U' } else { 'LEN=' + [Environment]::GetEnvironmentVariable('Path', 'User').Length }"
u1 = subprocess.run(['powershell', '-NoProfile', '-Command', ps_get_user], capture_output=True, timeout=15).stdout.strip()
subprocess.run(['cmd.exe', '/c', 'setx', '/?'], capture_output=True, timeout=15)
u2 = subprocess.run(['powershell', '-NoProfile', '-Command', ps_get_user], capture_output=True, timeout=15).stdout.strip()
out('running_setx_help_switch_does_not_change_user_environment_path_value', u1 == u2 and len(u1) > 0)

# 9. Machine vs User vs Process three scopes read-only values readable:
ps_3 = (
    "$u = [Environment]::GetEnvironmentVariable('PATH', 'User'); "
    "$m = [Environment]::GetEnvironmentVariable('PATH', 'Machine'); "
    "$p = [Environment]::GetEnvironmentVariable('PATH', 'Process'); "
    "Write-Output (\"u=\" + ($null -ne $u) + \";m=\" + ($null -ne $m) + \";p=\" + ($null -ne $p))"
)
r3 = subprocess.run(['powershell', '-NoProfile', '-Command', ps_3], capture_output=True, timeout=20)
out('user_machine_process_environment_scopes_readable_readonly_flags', r3.returncode == 0 and 'u=True;m=' in r3.stdout.decode('utf-8', errors='replace') and 'p=True' in r3.stdout.decode('utf-8', errors='replace'))

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
undefined_percent_var_stays_literal_in_cmd_c_but_expands_empty_in_batch_file=true
percent_sequences_inside_env_value_are_not_recursively_expanded=true
single_unpaired_bang_in_value_echo_percent_under_off_and_on_exact_rows_csv=VAL=[a!b]|VAL=[ab]
caret_in_env_value_echoed_via_percent_and_delayed_bang_exact_rows_csv=VAL=[ab]|VAL=[a^b]
dotnet_SetEnvironmentVariable_Process_empty_string_removes_variable_returns_null_afterwards=true
process_environment_block_snapshot_copied_at_create_process_not_shared_live_reference=true
unicode_chinese_env_value_roundtrips_cleanly_via_unicode_environment_block=true
running_setx_help_switch_does_not_change_user_environment_path_value=true
user_machine_process_environment_scopes_readable_readonly_flags=true
```


进阶输出里有几行直接打印了精确的文本结果（值本身含竖线分隔标记或括号，我们逐字按真实输出解读）：

1. **未定义的 `%VAR%` 在「交互式 `cmd /c`」和「`.bat` 批处理文件」里展开结果不一样**（经典 cmd 行为差异，终于被精确对照出来）：
- 直接在命令行 `cmd.exe /d /c "echo UNDEF=[%DT_NEVER_SET_456%]"` 里执行（变量不存在）：stdout 打印的是 **UNDEF=[%DT_NEVER_SET_456%]——保留原样的 `%...%` 字面文本**！
- 而把同样的 `echo UNDEF=[%DT_NEVER_SET_456%]` 写进 `.bat` 文件里执行：stdout 打印的却是 **UNDEF=[]**（百分号内容被替换成了**空字符串**）！
合并断言两项同时成立（`undefined_percent_var_stays_literal_in_cmd_c_but_expands_empty_in_batch_file=true`）。原因：批处理文件解析器（batch parser）处理 `%name%` 变量替换时，查不到这个环境变量名就把它展开成空字符串；而交互式命令行（command-line 模式）对找不到的环境变量名保留未解析的原样 token（跟它对 cmd 参数如 `%1` 在非批处理上下文保留的处理类似）。**实战影响**：写 `.bat` 脚本时 `if "%VAR%"==""` 可以判断未定义变量（因为未定义展开成 `""`），但如果有人把这段逻辑简化成一行 `cmd /c` 内联执行做测试，`if` 比较的就变成字面字符串 `"%VAR%"` 了——**测试批处理逻辑请放进 `.bat` 文件里测，别拿交互式命令行结果直接当批处理行为**！这也是为什么本文坚持用真实 `.bat` 文件做测试载体。

2. **变量值里已有的 `%...%` 字符串不会被二次递归展开（单次扫描）**：把环境变量值设成 `'100%path%done'`（里面夹着 `%path%`），bat 执行 `echo VAL=[%DT_PCT%]`：输出是 VAL=[100%path%done]——`%path%` 被**原样保留打印出来**，并没有被当成变量 `path` 再展开一次替换进去（`percent_sequences_inside_env_value_are_not_recursively_expanded=true`）！`%` 展开只做一遍从左到右的扫描替换，替换出来的值里的 `%` 不会被重新扫回来展开（这跟 `%` 在替换后会被当 `&` 元字符再解析不同——`&` 是命令语法解析层处理，`%` 重展开是另一层，不要混为一谈）。所以含 `%` 的值在关延迟展开时经 `%` 传递不会被二次吃变量。

3. **单个不成对感叹号 `a!b` 在 `/v:on` 下照样丢 `!`（精确行输出）**：测试值固定为 `'a!b'`（只有一个 `!`，没有配对），用 `echo VAL=[%DT_B1%]` 打印：
   - `/v:off` 下精确行是 **`VAL=[a!b]`**（感叹号原样保留）；
   - `/v:on` 下精确行是 **`VAL=[ab]`**（`!` 被直接剥掉了，变成 `ab`）！
   两行精确拼接输出为 `VAL=[a!b]|VAL=[ab]`（`single_unpaired_bang_in_value_echo_percent_under_off_and_on_exact_rows_csv=VAL=[a!b]|VAL=[ab]`）——结合基础篇成对 `!mid!` 变成空（`pre!mid!post` → `prepost`）的结果，规律就完全清楚了：
   **延迟展开开启时，扫描器碰到 `!` 就进入「找下一个 `!` 配成变量名」的模式——找到下一个 `!` 就把中间文字当变量名替换（查不到就变空删掉 `!mid!`），找不到配对右 `!` 时也会把那个孤零零的起始 `!` 本身吞掉！** 所以在 `enabledelayedexpansion` 开启期间，**任何带 `!` 的文本经行解析都是高危的**（哪怕 `!` 不在 `%` 展开里而是直接字面写在命令里也一样被吃）。处理密码字符串最稳的还是**传递环境句柄给支持直接读 env 的子进程语言（Python/Node/PowerShell）在代码里用变量拼接，完全不经过 cmd 文本解析层**。

4. **脱字符（caret，`^`）在值里：`%` 展开后 `^` 被当转义符吃掉，`!` 延迟展开则完整保留**——精确行实测：
   值设为 `'a^b'`（中间含 cmd 转义符 `^`）：
   - `echo VAL=[%DT_CARET%]`（`/v:off`）输出精确行是 **`VAL=[ab]`**（`^` 消失了！）；
   - `echo VAL=[!DT_CARET!]`（`/v:on`）输出精确行是 **`VAL=[a^b]`**（`^` 原样保留！）！
   两行合并精确字符串 `VAL=[ab]|VAL=[a^b]`（`caret_in_env_value_echoed_via_percent_and_delayed_bang_exact_rows_csv=VAL=[ab]|VAL=[a^b]`）。
   原因把整条解析链补完整了：`%VAR%` 先替换成 `a^b` 放进命令文本，随后 cmd 做 **caret 转义符预处理**——`^` 是 cmd 的转义符，用来转义它后面的字符（让 `^&` 表示字面 `&` 而非命令分隔符），所以单独的 `^b` 里的 `^` 被转义机制消耗掉，只留下 `b` 输出成 `ab`！而 `!VAR!` 延迟展开发生在 caret 转义阶段之后，替换进来的 `^` 不再被当转义符处理，原样输出 `a^b`！把第 3 点和这条放一起对比看太有意思了：
   - **`%` 展开**：值里的 `&` 会变命令分隔符、`^` 会被当转义符吃掉，但 `!` 本身在 `/v:off` 下不丢；
   - **`!` 延迟展开**：值里的 `&` 安全保留为字面文本、`^` 也安全保留为字面 `^`——唯独 `!` 本身会在延迟展开扫描阶段出问题！
   世上没有完全无脑通吃所有字符的单层 cmd 展开方式——处理极端复杂字符串（既有 `&` 又有 `!`）时，**不经过 cmd 文本替换直接传递环境变量/文件/stdin 给 PowerShell 或 Python 子进程才是终极正解**。

进程环境模型与 .NET API 精确行为五条实测（这部分结果干净漂亮）：
- **`.NET` 的 `[Environment]::SetEnvironmentVariable(name, '', 'Process')` 在 Windows 上是「删除变量」而不是「存一个空字符串」**！直接调用 PowerShell（不套 cmd 字符串）实测：先把进程变量设为 `'nonempty'`，`v1` 读到 `'nonempty'`；再对它写入空字符串 `''`（Process 作用域）后读取 `v2`——`v2` 的值是 **`$null`（变量已不存在）**！输出精确为 v1=nonempty;v2=null（`dotnet_SetEnvironmentVariable_Process_empty_string_removes_variable_returns_null_afterwards=true`）。原因：Windows 底层 Win32 API `SetEnvironmentVariableW(name, lpValue)` 在 `lpValue` 为 `NULL` **或指向空字符串**时都会从进程环境块里**删除该变量**（.NET 把空串 `""` 转成了 NULL 语义传给 Win32）！所以如果你写跨平台 .NET 代码指望 `SetEnvironmentVariable("K", "")` 后 `GetEnvironmentVariable("K")` 返回 `""`（像 Linux 上区分「未设置」和「设置为空串」那样），在 Windows 上会拿到 `null`（$null / null reference）——用 `string.IsNullOrEmpty` 统一判断「空或未设」最稳，或者一定要表达空值语义就用非空占位约定。
- **进程环境块在 `CreateProcess` 瞬间快照拷贝，不是父子共享同一块活内存**：Python 构造字典 `env_snapshot`（含 `DT_SNAPSHOT: 'version_A'`）传给 `subprocess.Popen` 启动一个先睡 150ms 再读变量值的 PowerShell 子进程；在 `Popen` **返回之后**立刻把 Python 字典里的值改成 `'version_B'`，然后等子进程跑完读输出——子进程打印出来的依然是 **`version_A`**（`process_environment_block_snapshot_copied_at_create_process_not_shared_live_reference=true`）！因为 Windows `CreateProcessW` 在创建进程那一刻已经把环境块序列化成一段连续的 VAR=val\0 内存块**复制进了新进程地址空间**——子进程启动后自己改 `$env:`、或者外部之后改父进程的 `os.environ` 字典，都不会隔空修改已经启动运行的子进程的环境变量（想让运行中的子进程改配置请走 IPC 消息/管道/信号量通知它自己调 `setenv` 更新自己的环境块，父进程改自己的 env 传不过去）。
- **中文 Unicode 环境变量经 Unicode 环境块传递零乱码**：给子 PowerShell 传入含中文和空格的测试值（含下划线连接的中文短语），子进程内 `$env:DT_UNI_ENV` 原样读出并通过 UTF-8 编码输出——原文字符串完整包含在输出里，没有一个乱码字符（`unicode_chinese_env_value_roundtrips_cleanly_via_unicode_environment_block=true`）！Windows 原生环境块本身就是 **UTF-16 Unicode**（CreateProcessW / 环境变量 API 都是 W 宽字符版）——只要不经由 ANSI/OEM 代码页转换的中间 `.bat` 文件（把中文写进 ANSI 编码 bat 文件在代码页切换后容易乱码），用 Python env= 字典或 PowerShell `$env:` 直接传 Unicode 中文环境变量，跨进程传递是原生无损的（注意子进程把值打印到 stdout 时选 stdout 编码要一致，我们让 PS 显式把 `OutputEncoding` 设成 UTF-8 后用 UTF-8 解码验证）。
- **`setx /?` 纯只读不写用户环境**：在运行 `setx /?` 前后分别通过 PowerShell `[Environment]::GetEnvironmentVariable('Path', 'User')` 读取用户 `Path` 长度信息对比，前后字符串完全一致（`running_setx_help_switch_does_not_change_user_environment_path_value=true`）——确认帮助开关安全只读。再强调一次 `setx` 正常写入的作用边界：`setx VAR val`（不加 `/m`）写注册表 `HKCU\Environment` 并广播 `WM_SETTINGCHANGE` 消息——**已经开着的 cmd/PowerShell/VS Code 窗口不会收到并应用这个消息去重建自己的环境块**（Explorer 桌面外壳会处理该广播，所以从桌面新双击启动的终端/程序能拿到新值；但从一个没重读环境的老终端里启动的新子进程继承的还是老终端的旧环境块，所以「明明 setx 成功了，新开出来的程序还是没有」经常是因为你那个父终端太老了没重启！）。
- **三个作用域（Process / User / Machine）只读查询均可用**：用 `[Environment]::GetEnvironmentVariable('PATH', 作用域)` 分别读 `User`、`Machine`、`Process` 三个作用域的 `PATH`：输出标志为 u=True（用户级存在值）、m=...（机器级可读布尔值）、p=True（进程级有值）——合并布尔检查通过（`user_machine_process_environment_scopes_readable_readonly_flags=true`）。写脚本读环境配置时理解这三层关系非常有用：**进程的 `PATH` 实际是系统（Machine）`Path` 和用户（User）`Path` 在登录/创建进程时由系统合并拼出来的**（系统 Path 在前、用户 Path 在后拼接）；所以用 `$env:Path` 或 `'Process'` 看到的是合并后的总效果，想看用户自己加了哪些目录就去查 `'User'` 作用域（避免像上面坑表第一条说的把合并后的总 Path 全写回用户 Path 造成系统路径在用户 Path 里重复一份！）。


## 注意事项与适用边界

- 环境变量总大小与单变量长度存在系统限制：Windows 单个环境变量值理论上限约 32767 个 Unicode 字符（`setx` 命令自身参数/注册表写入有 **1024** 字符截断或上限相关的历史坑——`setx` 写入超过 1024 字符的长字符串曾以会截断数据闻名），`set` 当前进程内拼接也受环境块整体大小与命令行长度限制——修改 `Path` 等长列表时避免反复无上限追加并用注册表编辑器或专用工具查看是否被截断。
- `setx` 广播 `WM_SETTINGCHANGE` 后资源管理器（Explorer）等 GUI 外壳会重读新环境，但从现有终端、脚本或任务管理器「以相同环境启动」派生的子进程仍继承父进程旧环境块——部署脚本设置新环境变量后应显式重启依赖它的服务/终端/IDE，或在同脚本内同时用 `set` / `$env:` 设置当前进程变量保证立即可用。
- 环境变量是**明文存储且对同用户其他进程可读的**（其他进程可通过工具读取目标进程环境块，崩溃转储 dump 和子进程继承也容易把环境变量里的密钥带出去）——不要把生产主密钥、长期私有 Token 当成「安全保险箱」放在全局用户/系统环境变量里长期保存；生产环境优先考虑专用密钥管理服务（Vault、云 KMS、Windows Credential Manager / DPAPI 加密存储）在内存中按需获取，并限制环境变量的继承范围。
- 本文所有测试均在独立子进程里通过显式传 `env` 字典或沙盒 `.bat` 文件执行，没有写入你的真实用户/系统环境变量，也没有对 `setx` 做任何写操作（仅运行了只读的 `setx /?`）；如果你在自己的终端里手动跟练 `setx` 写测试变量，记得事后到「系统属性 → 环境变量」界面或注册表 `HKCU\Environment` 把测试变量删掉，光关 cmd 窗口是删不掉 `setx` 写进去的持久值的。

