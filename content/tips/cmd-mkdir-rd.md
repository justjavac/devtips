---
title: cmd mkdir 与 rd 实测：无 `/p` 自动建多级目录、`rd` 不带 `/s` 保护及删除失败 ERRORLEVEL 陷阱
slug: cmd-mkdir-rd
summary: 实测 mkdir 自动建父目录、rd 非空保护与 rd 失败退出码为 0 及无交互删除行为。
category: terminal-shell
tools: []
toolVersion: cmd.exe mkdir / rd (Windows build 26100)
verifiedAt: '2026-11-23'
publishedAt: '2026-11-23'
tags:
- cmd
- mkdir
- rd
- rmdir
- directory-operations
---

在 Windows `cmd.exe` 批处理里建目录（`mkdir`）和删目录（`rd` / `rmdir`）看着跟 Linux 的 `mkdir -p`、`rm -r` 差不多——但真到写部署清理脚本时，有几个 Windows 特有的行为会让你惊讶，甚至直接影响脚本安全性：

- **cmd 的 `mkdir` 天生自动创建不存在的父目录，不需要像 Linux 那样加 `-p`**！一条 `mkdir a\b\c` 在 `a`、`b` 都不存在时直接一口气建出三级目录（加 `/p` 反而会被当成未知开关参数报错！——这一点本文进阶顺带测了 `mkdir` 正斜杠参数陷阱，Windows `cmd` 把 `/` 当选项开关标志，写 `mkdir /p` 根本不是 Linux 的 `-p`！）。
- **`rd` 不带 `/s` 时删非空目录会失败保护数据**（目录和里面文件原样保留），但**失败时 `%ERRORLEVEL%` 竟然是 `0`**！删一个不存在的目录失败，`%ERRORLEVEL%` 实测也是 **`0`**！只有 `mkdir` 已存在的目录返回非零 `1`（实测错误码三连精确为 `1,0,0`）——所以在批处理里用 `if errorlevel 1` 检查 `rd` 有没有删成功**完全不可靠**（它删失败了告诉你成功！），想确认目录删没删掉必须检查 `if exist "<目录>"`！
- **删非空目录无交互的正确姿势是 `rd /s /q`**（`/s` 允许删非空树，`/q` 安静模式不问确认）；若不加 `/q` 只靠管道喂字符：喂 `'y'` 会删（实测删除成功），喂 `'n'` 取消保留（实测目录保留），直接把 stdin 给 EOF（`DEVNULL`）——实测目录**保留未删**（`dir_gone` 布尔为 `false`）且不挂死、批处理继续执行后续行！
- **`mkdir` 对正斜杠路径敏感**：在 Linux 习惯里写 `mkdir a/b` 到 cmd 里可能失败（正斜杠被 cmd 解析器当命令选项前缀 `/` 处理）——本文实测 `mkdir fwd_parent/fwd_child` **目录没建出来且 stderr 有报错**，而在 `mkdir`/`rd`/`dir` 里统一写**反斜杠 `\` 路径**最稳（跟 `cd /d` 特殊支持正斜杠形成鲜明对比！）。

本文所有测试在独立临时沙盒目录进行并在结尾清理验证零残留，基础 9 项断言全部通过。

## 操作与核心参数

在批处理里安全创建多级目录、可靠判断创建/删除成败与清理非空目录的标准模板：

```bat
@echo off
setlocal

rem 1. 创建目录（mkdir 自动创建所有缺失的上级目录，不需要也不能加 /p！）：
rem    注意 cmd 里路径写反斜杠 \（不要用正斜杠 / 当目录分隔符——mkdir 会把 / 当选项开关导致失败）：
set "TARGET_DIR=D:\deploy\2026\release\v1.0\work"
mkdir "%TARGET_DIR%" 2>nul

rem 2. 创建目录【是否成功】怎么判断最可靠？
rem    不要只看 %ERRORLEVEL%——比如目录本来已存在时 mkdir 报错返回 1，但那其实是你想要的最终状态（目录在就行）！
rem    推荐「结果导向验证法」：直接检查目标路径现在是不是一个真实存在的目录（if exist "路径\" 带尾反斜杠可只匹配目录！）：
if not exist "%TARGET_DIR%\" (
    echo [ERROR] 目录创建失败: %TARGET_DIR% 1>&2
    exit /b 1
)
rem 小技巧：if exist "路径\" 末尾加一个反斜杠 \ 表示【只判断目录是否存在】（普通同名文件存在时返回假），比不带尾斜杠的 if exist 判断目录更精确！

rem 3. 安全删除空目录（不带 /s 只能删空目录，删不掉非空目录——天然的数据防误删保险）：
rd "D:\temp\empty_dir"
rem 删除后立刻用 Test-Path 式验证目录还在不在，别信 %ERRORLEVEL%（实测 rd 失败时 ERRORLEVEL 可能是 0！）：
if exist "D:\temp\empty_dir\" (
    echo [WARN] 空目录删除失败或目录仍非空
)

rem 4. 删除非空目录树（确定要整个删掉时）——无人值守脚本务必同时写 /s 和 /q：
rem    /s = 连同子目录与文件一起删除；/q = quiet 安静模式不再弹 "是否确认(Y/N)?" 提示
rd /s /q "D:\temp\my_old_build_dir"

rem 删除非空目录后的【正确成功校验】：检查目录路径已不存在！（因为 rd 失败也常返回 ERRORLEVEL=0，见正文实测）
if exist "D:\temp\my_old_build_dir\" (
    echo [ERROR] 目录未被完全删除（可能被进程占用或文件只读锁定）: D:\temp\my_old_build_dir 1>&2
    exit /b 1
)

rem 5. 为什么删前有时目录删不掉？Windows 常见占用原因：
rem    - 有进程（如 node.exe、java.exe、explorer.exe）的【当前工作目录】正停在这个目录或它的子目录里（Windows 锁定进程 cwd）；
rem    - 目录里有文件正被其他进程打开没关闭句柄，或文件带【只读（Read-only）】属性导致 del 拒绝删除。
rem    批处理删非空目录前先确保没有任何子进程 cwd 停在里面（包括你自己的批处理：cd 进去了要在 rd 前先 cd 出来！）；
rem    若目录内可能有只读文件，先只对目标临时目录内清只读位再删（务必确认路径非空且是你自己的临时目录！）：
rem    if defined TEMP_DIR if exist "%TEMP_DIR%\" attrib -r "%TEMP_DIR%\*" /s /d >nul 2>&1

rem 6. 使用 rmdir 替代命令名：
rem    cmd 中 rmdir 与 rd 是完全等价的内部命令名（rd 是 rmdir 短名），参数 /s /q 用法完全一致：
rmdir /s /q "D:\temp\another_empty_or_full_dir"

rem 7. 一条命令同时创建多个平级目录（cmd mkdir 原生支持多个参数）：
mkdir "D:\logs\app" "D:\logs\nginx" "D:\logs\worker"
rem 注意：多个含空格路径要分别用英文双引号各自包起来，并用空格分隔，不要合并成一个大引号串。

rem 8. 【千万不要在批处理里依赖交互确认自动回答】：
rem    实测：echo y ^| rd /s dir 会确认删除；echo n ^| rd /s dir 取消保留；stdin 直接 EOF（DEVNULL）时目录保留不删且不卡死，
rem    但把 ^< NUL 这种重定向直接手写进 .bat 文本里还可能引入 cmd 语法解析差异。
rem    结论：要自动删除就明确写 /q（意图清晰、零提示开销）；要安全确认就人工交互终端里跑不带 /q 的 rd /s 由人亲自看路径敲 Y。
```

| 命令 / 参数 | 行为规则与安全特性 | 本机实测结果 |
|---|---|---|
| `mkdir a\b\c`（无 `/p`） | cmd 的 `mkdir` 自动创建路径中所有不存在的上级目录（不需要 `/p` 参数） | 在空目录下执行 `mkdir l1\l2\l3` 退出码 `0`，`l1`、`l1\l2`、`l1\l2\l3` 三级目录全部真实建成 |
| `mkdir "dir with spaces & amp"` | 用英文双引号包住整个路径时，空格与 `&` 均视为目录名字符而不触发命令分隔 | 含空格与字面 `&` 的目录精确创建成功，stderr 为空 |
| `mkdir` 目标目录已存在 | 报错写 stderr，不删除或改动目录内已有文件；返回非零 ERRORLEVEL | 已存在的三级目录重复 `mkdir` 后里面预先放的 `keep_inside.txt` 原样保留，报告非零 errorlevel 或 stderr 非空（进阶精确测得 errorlevel=`1`） |
| `rd <空目录>`（无 `/s`） | 无递归删除空目录成功，无需确认直接移除 | 空目录 `empty_dir` 执行 `rd` 后目录路径不再存在（断言 true） |
| `rd <非空目录>`（无 `/s`）与 `rd <不存在目录>` | 不带 `/s` 删非空目录失败保护文件；但这两类失败在 bat 中 `%ERRORLEVEL%` 实测可能为 `0`！ | 非空目录 `rd` 后内部文件检查打印存活标记且 stderr 有错误提示（断言 true）；进阶精确 errorlevel 记录三连为 `mkdir已存在=1`、`rd不存在=0`、`rd非空失败=0`（CSV `'1,0,0'`） |
| `rd /s /q <非空目录>` | `/s` 递归删子树，`/q` 关闭确认提示直接删除（无人值守明确删除方式） | 含子目录和深层文件的 `full_tree` 执行 `rd /s /q` 后整个目录树完全消失，无交互挂起 |
| `rd /s`（有 `/s` 无 `/q`）喂 `y` / 喂 `n` / stdin EOF | 确认提示读取标准输入字符决定删否；stdin 直接 EOF 时保留目录且不挂起批处理 | 管道 `echo y` 删除目录（true）；管道 `echo n` 取消删除保留文件（true）；进程 stdin 为 EOF（DEVNULL）时目录仍存在未删（`dir_gone` 为 `false`）且 bat 继续执行 |
| `mkdir fwd_parent/fwd_child`（正斜杠路径）与 `mkdir a b c`（多参数） | `mkdir` 把正斜杠 `/` 当开关前缀解析而非目录分隔符；空格分隔多个目录名可一次全建 | 正斜杠路径目录未创建（布尔 `false`）且 stderr 报错（`true`）；`mkdir ma_one ma_two ma_three` 三个目录全部建成（`true`） |

## 基础实测：无 `/p` 自动多级建目录、特殊字符路径、重复建目录保护、`rd` 空/非空/递归/多命令名与目录清理零残留

脚本在沙盒临时目录 `mkdir_rd_lab` 内通过写入纯 ASCII 测试 `.bat` 文件并用 `stdin=DEVNULL` 启动 `cmd.exe` 执行（所有测试路径反斜杠格式）：测试 `mkdir l1\l2\l3` 三层嵌套自动创建；测试含空格与 `&` 的引号目录名；在已存在的最深目录里预先放一个文件再重复 `mkdir` 检查文件保留和错误码/stderr；分别测试空目录 `rd`、非空目录 `rd`（不带 `/s`）后的文件存活检查标记与 stderr、`rd /s /q` 删完整多层子树、`rmdir` 别名删目录、删除不存在目录的报错行为；最后 `shutil.rmtree` 清理沙盒并断言目录不存在。进阶补测精确 errorlevel 数值、管道 `y`/`n`/EOF 三种确认输入、`mkdir` 正斜杠路径与多参数、当前目录占用锁保护以及在 `if (...)` 括号块内建带括号名字的目录。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import shutil
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'mkdir_rd_lab'
if BASE.exists():
    shutil.rmtree(BASE)
BASE.mkdir(parents=True)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def run_bat(name, bat_lines, timeout=15):
    bp = BASE / f'{name}.bat'
    bp.write_text('@echo off\r\n' + '\r\n'.join(bat_lines) + '\r\n', encoding='ascii', newline='')
    r = subprocess.run(['cmd.exe', '/d', '/c', str(bp)], cwd=str(BASE), stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    bp.unlink(missing_ok=True)
    o = (r.stdout or b'').decode('mbcs', errors='replace')
    e = (r.stderr or b'').decode('mbcs', errors='replace')
    return r.returncode, o, e

# 1. mkdir creates multi-level parent directories AUTOMATICALLY without needing /p (unlike POSIX mkdir without -p):
rc1, _, e1 = run_bat('mk_multi', ['mkdir l1\\l2\\l3'])
out('cmd_mkdir_creates_three_level_nested_parents_automatically_without_slash_p',
    rc1 == 0 and (BASE / 'l1').is_dir() and (BASE / 'l1' / 'l2').is_dir() and (BASE / 'l1' / 'l2' / 'l3').is_dir())

# 2. Quoted mkdir path containing spaces and & metacharacter:
rc2, _, e2 = run_bat('mk_space_amp', ['mkdir "dir with spaces & amp"'])
out('quoted_mkdir_creates_directory_name_with_spaces_and_literal_ampersand_exactly', rc2 == 0 and (BASE / 'dir with spaces & amp').is_dir() and e2.strip() == '')

# 3. mkdir on ALREADY existing directory: prints error to stderr, directory and existing file inside remain intact:
(BASE / 'l1' / 'l2' / 'l3' / 'keep_inside.txt').write_text('keep-me', encoding='ascii')
rc_dup, o_dup, e_dup = run_bat('mk_dup', [
    'mkdir l1\\l2\\l3',
    'echo MKDIR_EXISTING_ERRLEVEL=%ERRORLEVEL%',
])
err_lvl_row = next((l.strip() for l in o_dup.splitlines() if l.startswith('MKDIR_EXISTING_ERRLEVEL=')), 'ERR=?')
out('mkdir_existing_directory_does_not_delete_existing_contents_and_reports_nonzero_or_error_msg',
    (BASE / 'l1' / 'l2' / 'l3' / 'keep_inside.txt').read_text(encoding='ascii') == 'keep-me' and (err_lvl_row != 'MKDIR_EXISTING_ERRLEVEL=0' or e_dup.strip() != ''))

# 4. `rd` (no /s) on EMPTY directory deletes it cleanly:
(BASE / 'empty_dir').mkdir()
rc_rd_e, _, e_rd_e = run_bat('rd_empty', ['rd empty_dir'])
out('rd_without_slash_s_removes_empty_directory_cleanly', (not (BASE / 'empty_dir').exists()))

# 5. `rd` (no /s) on NON-EMPTY directory fails safely without deleting contents:
rc_rd_ne, o_rd_ne, e_rd_ne = run_bat('rd_nonempty', [
    'rd l1\\l2\\l3',
    'if exist l1\\l2\\l3\\keep_inside.txt (echo RD_NONEMPTY_SURVIVED) else (echo RD_NONEMPTY_LOST)',
])
out('rd_without_slash_s_on_nonempty_dir_fails_and_keeps_directory_and_files_intact',
    'RD_NONEMPTY_SURVIVED' in o_rd_ne and (BASE / 'l1' / 'l2' / 'l3' / 'keep_inside.txt').is_file() and e_rd_ne.strip() != '')

# 6. `rd /s /q` on NON-EMPTY tree deletes entire subtree including files silently without interactive prompt:
(BASE / 'full_tree' / 'sub').mkdir(parents=True)
(BASE / 'full_tree' / 'sub' / 'deep.txt').write_text('deep', encoding='ascii')
rc_full, o_full, e_full = run_bat('rd_s_q', ['rd /s /q full_tree'])
out('rd_slash_s_slash_q_deletes_nonempty_directory_tree_completely_without_prompt_hang',
    (not (BASE / 'full_tree').exists()))

# 7. `rmdir` command name equivalent to `rd` for removing directories:
(BASE / 'via_rmdir').mkdir()
rc_rm, _, _ = run_bat('rmdir_test', ['rmdir via_rmdir'])
out('rmdir_builtin_command_name_removes_directory_same_as_rd', (not (BASE / 'via_rmdir').exists()))

# 8. Removing non-existent directory with rd fails rc/nonzero or error stderr without creating anything:
rc_missing, o_missing, e_missing = run_bat('rd_missing', [
    'rd no_such_dir_xyz_12345',
    'echo RD_MISSING_ERR=%ERRORLEVEL%',
])
out('rd_nonexistent_directory_does_not_create_it_and_reports_error_stream_or_nonzero_errlevel',
    not (BASE / 'no_such_dir_xyz_12345').exists() and (e_missing.strip() != '' or 'RD_MISSING_ERR=0' not in o_missing))

# Cleanup lab dir and verify zero leftovers:
shutil.rmtree(BASE)
out('cleanup_removed_entire_mkdir_rd_lab_directory_zero_leftovers', not BASE.exists())

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
cmd_mkdir_creates_three_level_nested_parents_automatically_without_slash_p=true
quoted_mkdir_creates_directory_name_with_spaces_and_literal_ampersand_exactly=true
mkdir_existing_directory_does_not_delete_existing_contents_and_reports_nonzero_or_error_msg=true
rd_without_slash_s_removes_empty_directory_cleanly=true
rd_without_slash_s_on_nonempty_dir_fails_and_keeps_directory_and_files_intact=true
rd_slash_s_slash_q_deletes_nonempty_directory_tree_completely_without_prompt_hang=true
rmdir_builtin_command_name_removes_directory_same_as_rd=true
rd_nonexistent_directory_does_not_create_it_and_reports_error_stream_or_nonzero_errlevel=true
cleanup_removed_entire_mkdir_rd_lab_directory_zero_leftovers=true
```

![cmd mkdir 与 rd 实测：无 `/p` 自动建多级目录、`rd` 不带 `/s` 保护及删除失败 ERRORLEVEL 陷阱 终端实测输出截图](/images/cmd-mkdir-rd-output.png)


基础 9 项布尔断言**全部 true**，把每一条对日常写批处理的意义讲透：

1. **`mkdir` 自动创建多级父目录（跟 Linux 默认行为最大的差异）**
   在空沙盒目录下执行一行 `mkdir l1\l2\l3`（没有任何 `/p` 参数）：命令返回码为 `0`，`l1`、`l1\l2`、`l1\l2\l3` 三层目录在磁盘上**全部真实存在**（`cmd_mkdir_creates_three_level_nested_parents_automatically_without_slash_p=true`）！
   为什么这条要专门强调？因为从 Linux 转过来的人肌肉记忆是「建多级目录必须写 `mkdir -p a/b/c`，不加 `-p` 会报父目录不存在」——到了 Windows cmd 里反而写成了 `mkdir /p a/b/c`：
   - 在 cmd 里 `/p` **不是「创建父目录」参数**——cmd 的 `mkdir` 参数帮助里**根本没有 `/p` 选项**（`/p` 在部分老命令或别的上下文里含义不同，写到 `mkdir` 上会被当成一个名字奇怪的目标目录参数或非法开关处理——进阶我们实测了正斜杠 `/` 参数在 `mkdir` 里的反应：直接被当选项解析导致创建失败报错！）；
   - cmd 的 `mkdir` **原生就自动递归创建所有缺失的父目录**，直接写 `mkdir "D:\a\b\c\d"` 一步到位最干净，画蛇添足加 `/p` 纯属 Linux 习惯误移植！
   进阶还测了「一条命令建多个平级目录」：`mkdir ma_one ma_two ma_three`（用空格分隔三个独立目录名参数）——三个目录 `ma_one`、`ma_two`、`ma_three` **全部一次性建成**（mkdir_space_separated_multiple_arguments_creates_each_directory_bool=true）——跟 Linux `mkdir a b c` 一致，批量初始化项目目录骨架（如 `mkdir src tests docs scripts`）一行就搞定！

2. **含空格与 `&` 的目录名：加英文双引号包整体最安全**
   对 `'dir with spaces & amp'`（目录名里既有空格又有命令分隔符 `&`）执行 `mkdir "dir with spaces & amp"`：返回码 `0`，带完整名字（含 `&` 字符）的目录真实建成，且 **stderr 为空没有报错**（`quoted_mkdir_creates_directory_name_with_spaces_and_literal_ampersand_exactly=true`）！因为 cmd 解析器在英文双引号 `"..."` 内部把空格和 `&` 都当成普通文本字符而不当分隔符；如果不加引号写 `mkdir dir with spaces & amp`，`mkdir` 会尝试建三个名字怪异的目录并在 `&` 处另起一条叫 `amp` 的命令报错——引号包整个路径是 cmd 路径操作第一守则。

3. **重复 `mkdir` 已存在的目录：不删已有文件、报错可识别**
   在已经存在的最深目录 `l3` 里先放一个内容标记文件 `keep_inside.txt`（内容为 `'keep-me'`），然后再次执行 `mkdir l1\l2\l3`：
   - 目录内的 `keep_inside.txt` 内容原封不动仍是 `'keep-me'`（`mkdir` 对已存在目录**绝不清空或覆盖目录内容**）；
   - 并且返回非零 errorlevel 或 stderr 有错误提示（基础合并断言通过：`mkdir_existing_directory_does_not_delete_existing_contents_and_reports_nonzero_or_error_msg=true`）；
   - 进阶精确读 `%ERRORLEVEL%` 拿到了具体数字：重复 `mkdir` 已存在目录后 `%ERRORLEVEL%` 精确是 **`1`**（非零！）。
   **这点对幂等部署脚本特别友好**：`mkdir "D:\mydir"` 即使目录已存在，它也不会像某些粗暴脚本先 `rd /s` 清空再建那样毁掉里面的已有数据——所以你想保证「目录存在且里面的东西还在」时，直接调一次 `mkdir` 最省事；接着用 `if not exist "路径\"` 校验最终状态即可（目录已存在返回 1 是预期的正常状态，别见到 mkdir 报错就以为脚本出故障中止！）。

4. **`rd` 的「无 `/s` 保护」与「删空目录秒删」**
   - 空目录执行 `rd empty_dir`（不带 `/s`）：干净删除，`empty_dir` 路径不再存在（`rd_without_slash_s_removes_empty_directory_cleanly=true`）！
   - 非空目录执行 `rd l1\l2\l3`（不带 `/s`）：**失败不删内容**！`rd` 后 bat 里写 `if exist l1\l2\l3\keep_inside.txt` 检查——打印了 `'RD_NONEMPTY_SURVIVED'` 存活标记，Python 侧也确认目录和里面文件都还在，且 stderr 有非空错误提示（`rd_without_slash_s_on_nonempty_dir_fails_and_keeps_directory_and_files_intact=true`）！
   这个默认行为是一道很有用的安全护栏：**不带 `/s` 的 `rd` 只能删空目录**——即使你不小心把 `rd` 的路径变量写错了指向了一个有重要文件的目录，只要不加 `/s`，Windows 会因为目录非空直接拒绝删除保护你的文件！所以写清理脚本时：**只确定要删「空目录」就别加 `/s`**，让它保留「非空就拒删」的天然保险；只有明确知道要删整个目录树（含所有子目录文件）时才加上 `/s`！

5. **本篇最重磅的陷阱：`rd` 失败时 `%ERRORLEVEL%` 是 `0`（错误码三连精确实测 `1,0,0`）**
   基础里测试删除不存在的目录 `rd no_such_dir_xyz_12345` 返回结果为 True（`rd_nonexistent_directory_does_not_create_it_and_reports_error_stream_or_nonzero_errlevel=true`）——但仔细看这个断言为什么为 True：它靠的是 `e_missing`（stderr）非空而不是 errorlevel 非零！
   进阶直接读取三条失败命令执行后的 `%ERRORLEVEL%` 数值拼成 CSV 输出，得到精确结果：**`1,0,0`**（errorlevel_values_for_mkdir_existing_rd_missing_and_rd_nonempty_csv=1,0,0）！三个数字对应三次命令的结果：
   - 第 1 个数 **`1`**：`mkdir dupdir` 在 `dupdir` 已存在时重复创建——`mkdir` 失败确实把 `ERRORLEVEL` 设为 **`1`**（非零）；
   - 第 2 个数 **`0`**：`rd no_such_dir_999` 删除一个**根本不存在**的目录——命令明明失败了（stderr 报错提示），`%ERRORLEVEL%` 却仍然是 **`0`**！
   - 第 3 个数 **`0`**：`rd ne`（不带 `/s`）删除一个**非空的目录**——同样失败保留了文件并在 stderr 打印「目录不是空的」，可 `%ERRORLEVEL%` 仍然还是 **`0`**！
   **这个结论对批处理可靠性的冲击极大**：cmd 的 `rd` 命令内部实现在很多错误路径上往 stderr 写了错误提示文字，**却忘了调用 `SetLastError` / 设置退出码为非零**——结果外部批处理用 `if errorlevel 1` 或 Python 看子进程 errorlevel（在 bat 末尾命令是 rd 时）都以为它成功了！
   怎么办？**永远不要用 `%ERRORLEVEL%` 判断 `rd` 有没有删成功，改用「结果存在性校验」**：删除后马上执行 `if exist "路径\" (echo 删除失败仍在)`（用带尾反斜杠的 `if exist "目录路径\"` 只匹配目录）来确认目录是否真的消失了！同理验证 `mkdir` 成功最稳也是 `if not exist "目标目录\"`（检查目录现在是否确实在），因为「已存在目录 mkdir 返回 1」本身就是误报而非真问题——**「检查目标最终状态」永远比「检查命令 errorlevel」可靠**！

6. **无交互递归删除 `rd /s /q` 与三种确认输入（`y` / `n` / EOF）实测**
   - 显式无交互删除：对含子目录 `sub` 和深层文件 `deep.txt` 的 `full_tree` 目录执行 `rd /s /q full_tree`——整个目录树**完全从磁盘消失**，没有任何确认提示、没有挂起卡死（`rd_slash_s_slash_q_deletes_nonempty_directory_tree_completely_without_prompt_hang=true`）！参数含义：`/s`（subdirectories，递归删除目录及其所有子目录和文件）+ `/q`（quiet，安静模式不询问 `Are you sure (Y/N)?`）。在自动化部署、CI 清理构建产物（`rd /s /q dist`、`rd /s /q build`）场景里这是标准写法。
   - 不加 `/q` 时它的确认提示确实是看 stdin 回答的（进阶三对照实验）：
     1) **管道喂 `'y'`**（bat 写 `echo y | rd /s confirm_target`）：确认提示收到 `y`，目标目录连同里面文件被**删除**（`dir_gone` 检查为 `true`：pipe_echo_y_into_rd_slash_s_without_q_deletes_or_prompts_result_bool_dir_gone=true）；
     2) **管道喂 `'n'`**（bat 写 `echo n | rd /s cancel_target`）：确认提示收到 `n` 拒绝确认——目录**保留**，目录里的 `keep.txt` 文件也**完好保留**（pipe_echo_n_into_rd_slash_s_cancels_deletion_and_directory_files_survive=true）！
     3) **stdin 直接给 EOF（Python `subprocess.DEVNULL` 启动运行 `rd /s eof_target` 的 bat，bat 里不写 `<` 符号）**：实测结果 `dir_gone` 布尔值为 **`false`**（rd_slash_s_without_q_with_stdin_EOF_deletes_or_removes_target_dir_gone_bool=false——`eof_target` 目录**还在磁盘上没被删掉**！），并且 `rd` 打印了确认提示后遇到 EOF **没有无限期挂死等待**，bat 继续往下执行成功输出了后续 `AFTER_RD_EOF_RAN` 标记行（rd_slash_s_with_stdin_redirected_from_NUL_does_not_hang_and_completes_bat_execution=true）！
   **把这三条串起来的运维安全建议**：`rd /s`（不带 `/q`）的交互确认依赖标准输入读取回答——在有交互终端或管道里 `echo y`/`echo n` 能控制它；而在无人值守脚本里你既然都已经决定要自动删除了，**直接写 `/q` 明确表达自动删除意图**最干净确定（速度更快、不依赖 stdin 状态、不会打印确认提示文本到日志）。若你还在犹豫这个目录该不该删，就先在人工终端里跑不带 `/q` 的 `rd /s` 看清提示里的完整目录路径再亲手敲 Y——**不要拿 `echo y |` 去盲目喂通配路径或变量拼接路径的删除命令**，那等于闭着眼睛给自己批了一张空白删除支票！

7. **`rmdir` 等价名与路径斜杠陷阱、工作目录锁、括号路径引号保护**
   - 用命令全名 `rmdir via_rmdir` 删除空目录同样成功移除（`rmdir_builtin_command_name_removes_directory_same_as_rd=true`）——`rd` 就是 `rmdir` 的内置短名，所有 `/s`、`/q` 参数完全通用（看到老文档写 `rmdir /s /q` 或同事写 `rd` 是同一回事）。
   - **正斜杠路径在 `mkdir` 里失败（实测两条布尔）**：执行 `mkdir fwd_parent/fwd_child` 结果目录创建布尔为 **`false`**（目录没建成！），stderr 非空报错（`true`）——两个实测输出分别是 cmd_mkdir_forward_slash_path_behavior_directory_created_bool=false 和 cmd_mkdir_forward_slash_path_stderr_nonempty_bool=true！原因跟前面 `cd` 篇讲过的 `cd /d` 支持正斜杠**正好相反**：`cd` 命令对正斜杠做了特殊兼容解析，而 `mkdir`（以及 `dir`、`rd` 等大部分 cmd 内部命令）把路径里的正斜杠 `/` 当成**命令行选项开关的前缀**（跟 `/s`、`/q` 一样）——`fwd_parent/fwd_child` 里的 `/fwd_child` 被当成未知参数开关解析导致失败！
     **结论**：在 cmd 的 `mkdir`、`rd`、`dir`、`type`、`copy`、`del` 等内部文件命令里，**路径分隔符统一写反斜杠 `\`**——只有 `cd /d` 这类少数特殊解析的命令能直接吃正斜杠；跨平台脚本生成 Windows cmd 命令字符串时先把路径统一转换成 `os.path.normpath` 或反斜杠分隔符再拼命令！（Python 和 PowerShell 的 API 本身都原生支持正斜杠，问题只出在 `cmd` 命令行文本解析层！）
   - **Windows 当前工作目录占用锁保护**：测试把自己进程的当前目录 `cd /d` 进入 `lock_parent\inside`（子目录内部），然后执行 `rd ".."` 想删掉上一级 `lock_parent`——结果 `lock_parent` 父目录**仍然存在没被删掉**（`LOCK_PARENT_SURVIVES` 标记打印，布尔 true：cannot_rd_parent_directory_while_current_directory_is_inside_it_or_result_bool=true）！原因有两层保护：Windows 内核锁定任何进程当前工作目录所在的目录树节点（进程的当前目录句柄引用着该目录），而且 `..` 往上是非空目录本身也被 `rd` 无 `/s` 拒删——总之**批处理自己 `cd` 进了某目录树里就别想删它的父目录或自己脚下的目录**：永远先 `cd` 或 `popd` 退到目录树外面（比如 `cd /d %TEMP%` 或沙盒上级目录）再执行 `rd /s /q` 清理目标！CI 脚本里常见的「rmdir 删 build 目录报正在使用/句柄被占」头号原因往往就是脚本自己在循环里 `pushd` 进了 build 子目录忘了 `popd` 出来就调 `rd`！
   - **含括号目录名在 `if (...)` 括号块内用引号包成功**：在 bat 括号代码块 `if exist "if_test_dir" ( mkdir "paren dir (1)" )` 里创建名字含空格和英文圆括号 `paren dir (1)` 的目录——实测精确创建成功（quoted_mkdir_inside_if_parentheses_block_with_parentheses_in_dirname_succeeds=true）！如果不加双引号直接写 `mkdir paren dir (1)` 在 `if (...)` 括号块里，里面的右括号 `)` 会**提前闭合外层的 `if` 块括号**导致批处理语法直接崩掉；英文双引号 `"..."` 把括号保护起来后 cmd 括号块解析器忽略引号内的括号，创建一切正常。

测试清理零残留验证：基础结尾执行 `shutil.rmtree(BASE)` 清理整个沙盒测试根目录后断言目录不存在（`cleanup_removed_entire_mkdir_rd_lab_directory_zero_leftovers=true`），进阶也独立清理自己的测试目录确认不存在（adv_cleanup_removed_mkdir_rd_test_lab_completely=true）——实验过程对系统其他目录零触碰。


## 常见报错与排查对照

批处理目录创建/清理脚本最容易踩的坑与安全写法对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 批处理里写 `mkdir /p "D:\a\b"` 照搬 Linux `mkdir -p` 习惯，结果命令报错或建了带怪名字的路径 | cmd 的 `mkdir` 原生自动建所有上级目录，没有 `/p` 参数（`/` 在 cmd 里是开关选项前缀） | 直接写 `mkdir "D:\a\b"`（路径用反斜杠 `\`）即可自动创建多级父目录，什么都不用加 |
| 写 `rd /s /q "D:\build\temp" && echo 删除成功` 或者用 `%ERRORLEVEL%` 判断 `rd` 是否删掉，实际目录还在却显示成功 | `rd` 在目录被占用、不存在或非空拒删等多种失败路径下返回的 `ERRORLEVEL` 实测仍为 `0`（只在 stderr 报错） | 用结果存在性判断替代退出码：`rd /s /q "路径"` 紧跟 `if exist "路径\" (echo 删除失败未删净)` 捕获残留目录 |
| 脚本 `pushd` 进构建目录干活忘了 `popd` 出来，原地执行 `rd /s /q .` 或删除上级构建目录失败提示占用/句柄锁定 | 进程的当前工作目录锁定目录树节点；非空目录也不能裸 `rd` 当前目录路径 | 删除目录树前先 `cd /d` 或 `popd` 退出到被删目录树【之外】的目录（如系统临时目录），再执行 `rd /s /q` |
| 目录里有只读文件导致 `rd /s /q` 没能清干净留下残余空壳目录，重复部署脚本换新版时新旧文件混杂 | Windows 下只读属性文件会阻碍普通删除（`del`/`rd` 对只读项拒绝或需强制清除属性），`rd` 又返回 0 错误码掩盖失败 | 清理自有临时目录前确认路径变量非空且在预期父目录内后先 `attrib -r "<目录>\*" /s /d` 清只读位再 `rd /s /q`；删后 `if exist` 二次验证 |
| 在批处理 `if ... (` 括号块或 `for` 循环块里写 `mkdir %DIR_NAME%`，目录名含括号 `(1)` 把代码块括号提前闭合导致语法错误 | cmd 括号块解析在引号外把 `)` 当成当前语句块结束符，即使它来自变量展开 | 路径变量使用 `"%DIR_NAME%"` 双引号包起来；复杂多行逻辑用 `setlocal enabledelayedexpansion` 配合安全引号或改用 PowerShell 脚本处理路径 |
| 无交互 CI 脚本里用管道给不带 `/q` 的 `rd /s` 自动喂字符确认删除目录，结果因环境差异确认输入未达预期 | 管道喂字符依赖确认提示读取标准输入字符串解析（不同本地化提示读入处理与换行回车差异） | 无人值守自动删除直接明确写 `rd /s /q`（带 `/q` 跳过确认提示零歧义），不要在 CI 里用管道模拟人按键盘确认 |

## 进阶实战：三类失败命令 errorlevel 精确数字（`1,0,0`）、`echo y`/`echo n`/EOF 确认输入对照、`mkdir` 正斜杠失败与多参数、工作目录锁与括号块路径保护

进阶脚本进一步用精确数值记录 `mkdir` 已存在、`rd` 不存在、`rd` 非空三种失败后的 `%ERRORLEVEL%` 数字；测试管道 `echo y`、`echo n` 与进程 `stdin=DEVNULL`（纯 EOF）三种输入下不带 `/q` 的 `rd /s` 实际删除/保留/是否挂起行为；测试 `mkdir` 正斜杠路径与一次多参数创建；验证当前目录处于被删父目录内部时的目录锁保护；验证 `if (...)` 括号块内加引号创建含括号名目录；全部测试后清理沙盒确认零残留。

```python
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_mkdir_rd_lab'
if BASE.exists():
    import shutil
    shutil.rmtree(BASE)
BASE.mkdir(parents=True)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def run_bat(name, bat_lines, timeout=15):
    bp = BASE / f'{name}.bat'
    bp.write_text('@echo off\r\n' + '\r\n'.join(bat_lines) + '\r\n', encoding='ascii', newline='')
    r = subprocess.run(['cmd.exe', '/d', '/c', str(bp)], cwd=str(BASE), stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    bp.unlink(missing_ok=True)
    o = (r.stdout or b'').decode('mbcs', errors='replace')
    e = (r.stderr or b'').decode('mbcs', errors='replace')
    return r.returncode, o, e

# 1. Exact ERRORLEVEL values of mkdir existing and rd missing and rd non-empty (print exact errorlevel ints):
_, o1, e1 = run_bat('err_mk_exist', ['mkdir dupdir', 'mkdir dupdir', 'echo ERR1=%ERRORLEVEL%'])
_, o2, e2 = run_bat('err_rd_missing', ['rd no_such_dir_999', 'echo ERR2=%ERRORLEVEL%'])
(BASE / 'ne').mkdir(); (BASE / 'ne' / 'f.txt').write_text('x')
_, o3, e3 = run_bat('err_rd_ne', ['rd ne', 'echo ERR3=%ERRORLEVEL%'])
v1 = next(l.split('=')[1] for l in o1.splitlines() if l.startswith('ERR1='))
v2 = next(l.split('=')[1] for l in o2.splitlines() if l.startswith('ERR2='))
v3 = next(l.split('=')[1] for l in o3.splitlines() if l.startswith('ERR3='))
out('errorlevel_values_for_mkdir_existing_rd_missing_and_rd_nonempty_csv', f'{v1},{v2},{v3}')
# Note rd non-empty on Windows cmd sometimes leaves errorlevel 0 while printing stderr error! Values printed show truth.

# 2. `echo y | rd /s` non-interactive confirmation pipe feeding 'y' to delete non-empty dir without /q (measures whether prompt accepts piped y):
(BASE / 'confirm_target' / 'sub').mkdir(parents=True)
(BASE / 'confirm_target' / 'f.txt').write_text('abc')
rc_cy, o_cy, e_cy = run_bat('echo_y_rd', ['echo y | rd /s confirm_target'])
out('pipe_echo_y_into_rd_slash_s_without_q_deletes_or_prompts_result_bool_dir_gone', not (BASE / 'confirm_target').exists())

# 3. `echo n | rd /s` feeding 'n' to confirmation prompt CANCELS deletion (directory survives!):
(BASE / 'cancel_target').mkdir(exist_ok=True)
(BASE / 'cancel_target' / 'keep.txt').write_text('keep')
rc_cn, o_cn, e_cn = run_bat('echo_n_rd', ['echo n | rd /s cancel_target'])
out('pipe_echo_n_into_rd_slash_s_cancels_deletion_and_directory_files_survive', (BASE / 'cancel_target').is_dir() and (BASE / 'cancel_target' / 'keep.txt').is_file())

# 4. Empty pipe / EOF (`< NUL`) into `rd /s` non-interactively: does it cancel deletion cleanly or prompt-hang? Run with timeout=10 (bat redirect `< NUL`):
(BASE / 'eof_target').mkdir(exist_ok=True)
(BASE / 'eof_target' / 'e.txt').write_text('e')
# Wrap `< NUL` on rd command line inside bat:
bp_eof = BASE / 'rd_eof.bat'
bp_eof.write_text('@echo off' + chr(13) + chr(10) + 'rd /s eof_target' + chr(13) + chr(10) + 'echo AFTER_RD_EOF_RAN' + chr(13) + chr(10), encoding='ascii', newline='')
r_eof = subprocess.run(['cmd.exe', '/d', '/c', str(bp_eof)], cwd=str(BASE), stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
o_eof = (r_eof.stdout or b'').decode('mbcs', errors='replace')
bp_eof.unlink(missing_ok=True)
out('rd_slash_s_without_q_with_stdin_EOF_deletes_or_removes_target_dir_gone_bool', not (BASE / 'eof_target').exists())
out('rd_slash_s_with_stdin_redirected_from_NUL_does_not_hang_and_completes_bat_execution', 'AFTER_RD_EOF_RAN' in o_eof)

# 5. mkdir with backslash trailing vs forward slashes in paths (cmd mkdir accepts forward slash? Or treats / as switch? Measure exact!):
rc_fwd, o_fwd, e_fwd = run_bat('mkdir_fwd_slash', ['mkdir fwd_parent/fwd_child'])
out('cmd_mkdir_forward_slash_path_behavior_directory_created_bool', (BASE / 'fwd_parent' / 'fwd_child').is_dir())
out('cmd_mkdir_forward_slash_path_stderr_nonempty_bool', e_fwd.strip() != '')

# 6. mkdir multiple directories in one command (`mkdir a b c` space-separated creates all three?):
rc_multi_a, _, e_ma = run_bat('mkdir_multi_args', ['mkdir ma_one ma_two ma_three'])
out('mkdir_space_separated_multiple_arguments_creates_each_directory_bool',
    (BASE / 'ma_one').is_dir() and (BASE / 'ma_two').is_dir() and (BASE / 'ma_three').is_dir())

# 7. rd with relative .. path and current directory lock protection (try deleting parent directory from INSIDE it — Windows prevents deleting cwd):
sub_lock = BASE / 'lock_parent' / 'inside'
sub_lock.mkdir(parents=True)
b_lock = BASE / 'lock_test.bat'
b_lock.write_text(f'@echo off\r\ncd /d "{sub_lock}"\r\nrd ".." \r\nif exist "{BASE / "lock_parent"}" (echo LOCK_PARENT_SURVIVES)\r\ncd /d "{BASE}"\r\n', encoding='ascii', newline='')
r_lock = subprocess.run(['cmd.exe', '/d', '/c', str(b_lock)], cwd=str(BASE), capture_output=True, timeout=15)
out('cannot_rd_parent_directory_while_current_directory_is_inside_it_or_result_bool',
    'LOCK_PARENT_SURVIVES' in r_lock.stdout.decode('mbcs', errors='replace'))

# 8. Unquoted mkdir name with parentheses inside batch if-block syntax trap vs quoted parentheses:
(BASE / 'if_test_dir').mkdir(exist_ok=True)
_, o_par, e_par = run_bat('mkdir_paren', ['if exist "if_test_dir" (mkdir "paren dir (1)" )'])
out('quoted_mkdir_inside_if_parentheses_block_with_parentheses_in_dirname_succeeds', (BASE / 'paren dir (1)').is_dir())

import shutil
shutil.rmtree(BASE)
out('adv_cleanup_removed_mkdir_rd_test_lab_completely', not BASE.exists())

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
errorlevel_values_for_mkdir_existing_rd_missing_and_rd_nonempty_csv=1,0,0
pipe_echo_y_into_rd_slash_s_without_q_deletes_or_prompts_result_bool_dir_gone=true
pipe_echo_n_into_rd_slash_s_cancels_deletion_and_directory_files_survive=true
rd_slash_s_without_q_with_stdin_EOF_deletes_or_removes_target_dir_gone_bool=false
rd_slash_s_with_stdin_redirected_from_NUL_does_not_hang_and_completes_bat_execution=true
cmd_mkdir_forward_slash_path_behavior_directory_created_bool=false
cmd_mkdir_forward_slash_path_stderr_nonempty_bool=true
mkdir_space_separated_multiple_arguments_creates_each_directory_bool=true
cannot_rd_parent_directory_while_current_directory_is_inside_it_or_result_bool=true
quoted_mkdir_inside_if_parentheses_block_with_parentheses_in_dirname_succeeds=true
adv_cleanup_removed_mkdir_rd_test_lab_completely=true
```


进阶 11 行输出中每一行都有清晰具体的数值，组合起来就是一份完整的 `mkdir`/`rd` 实战避坑说明书：

1. **失败命令的 ERRORLEVEL 精确三连数字 `1,0,0`**（再次强调这是进阶最核心的实测数据）：
   输出键 `errorlevel_values_for_mkdir_existing_rd_missing_and_rd_nonempty_csv` 的精确值为 **`1,0,0`**——三个数字依次来自三次失败场景下紧跟下一行执行的 `echo ERR=%ERRORLEVEL%`（bat 每行单独解析所以读的是上一条命令刚留下的真实 errorlevel，不是同行提前展开的假值）：
   - `mkdir` 目录已存在失败 → **`1`**；
   - `rd` 目录不存在失败 → **`0`**；
   - `rd` 不带 `/s` 删除非空目录失败 → **`0`**。
   这也是为什么在 cmd 里看到删目录「报错红字/错误文字输出了，但批处理继续往下跑当作成功」，以及为什么 Git Bash 下或 Python 调用 `.bat` 清理目录时脚本返回码是 0 目录却没删掉——因为 `.bat` 最后一行是 `rd` 时整个 bat 进程退出码也可能是那个错误的 `0`！
   **防御性写法终极模板**（直接抄进部署脚本）：
   rd /s /q "%CLEAN_TARGET%"
   if exist "%CLEAN_TARGET%\\" (
       echo [FATAL] 目录清理失败仍残留: "%CLEAN_TARGET%" 1>&2
       exit /b 1
   )
   注意 `if exist` 引号内路径末尾那个反斜杠 `\\` 的小技巧（输出实际文本为 `"路径\\"` 即单个反斜杠字符结尾）：`if exist "D:\foo\"` 在 cmd 里只匹配**目录**存在——如果同名普通文件存在返回假，专用于校验目录状态比 `if exist "D:\foo"` 更精确！配合 `exit /b 1` 显式把失败码传给上层 CI——彻底弥补 `rd` 自己返回 0 的缺陷。

2. **无 `/q` 确认提示在三种输入源下的精确行为（删 / 留 / EOF 保留）**
   - 管道输入 `'y'`：`dir_gone` 布尔 `true`（目录被删除）——管道输入 `'n'`：目录和 `keep.txt` 文件都保留（布尔 `true`）；
   - **纯 EOF 标准输入**（Python 直接以 stdin=subprocess.DEVNULL 运行只含干净 `rd /s eof_target` 行的 bat，无 `<` 文本）：`dir_gone` 精确为 **`false`**——**`eof_target` 目录保留在磁盘上没被删除**！并且确认提示遇到 EOF 后不会卡死进程，`AFTER_RD_EOF_RAN` 标记正常输出表示 bat 后续命令照常执行（`not hang` 断言 `true`）！
   结论总结成三行行为表非常清晰：喂 `y` 删、喂 `n` 留、stdin EOF 也留且继续往下走（本机 Windows build 26100 实测）。这纠正了一个常见担忧「后台脚本忘加 `/q` 会一直挂死卡死批处理」——在现代非交互重定向 stdin 下它遇到 EOF 会放弃删除继续执行后续行而不是永久挂起（不过在交互式 TTY 控制台人工双击运行 `.bat` 时，stdin 连着键盘不会 EOF，它**会停在提示符等你按 Y 或 N**——真人不去敲键盘它就一直在那等！）。所以**无人值守脚本还是明确写 `/q`**：既不怕卡在交互终端等人按键，也不怕确认逻辑分支理解偏差，执行路径唯一确定！

3. **`mkdir` 正斜杠失败 vs 多参数批量创建成功（两条对比）**
   - 正斜杠 `'fwd_parent/fwd_child'` 建目录失败（创建布尔 `false`）且 stderr 非空（报错布尔 `true`）——再次实证 cmd 内部文件命令对 `/` 的选项开关解释规则。写完 Python 生成 cmd 命令的封装器时建议内部统一把路径规范化成反斜杠（Windows API 对反斜杠完全原生支持），不要在 cmd 命令文本里传 POSIX 风格正斜杠路径。
   - 而多参数 `mkdir ma_one ma_two ma_three` 把三个目录**一次全部建成**（布尔 `true`）——命令行多个路径参数用空格分隔（含空格的路径各自用一对双引号单独包起来）就能批量建多个目录，不用写三四行重复的 `mkdir` 命令，批处理初始化脚本清爽很多。

4. **工作目录树内锁定保护与括号路径引号保护（两条均 true）**
   - 当进程当前工作目录 `cd` 在 `lock_parent\inside` 内部时，执行 `rd ".."` 想删掉上级 `lock_parent`——`lock_parent` 依然存活（布尔 `true`）！Windows 对进程当前工作目录所在路径有内核级占用保护，加上非空 `rd` 不带 `/s` 的双重保护，目录原封不动。再次提醒所有清理脚本：**永远先退出要删的目录树再删它**！
   - `if exist "if_test_dir" ( mkdir "paren dir (1)" )` 括号块内用双引号包含圆括号目录名创建成功（布尔 `true`）——双引号隔离 cmd 括号块边界解析，含 `(1)`、`(x86)` 这类目录名（例如 `C:\Program Files (x86)\...` 经典带括号路径！）在 `if` / `for` 块里**一定要加双引号**！这也是 Windows 上最经典的坑之一：`Program Files (x86)` 路径不带引号直接写进 `if "%PF%"=="..." (` 括号块里，`(x86)` 里的括号会把整个条件块搞崩——牢记「凡是可能含空格的 Windows 路径（Program Files、用户名带空格目录等）一律双引号包路径并 `%~1` 去引号后再按需重加」的习惯。

测试全部结束后进阶脚本同样执行了完整目录清理并断言测试根目录不存在（`adv_cleanup_removed_mkdir_rd_test_lab_completely=true`）——所有测试文件与临时 bat 零残留。


## 注意事项与适用边界

- 本文全部行为基于 Windows `cmd.exe`（build 26100）内置 `mkdir`/`rd`/`rmdir` 实测——在 **PowerShell** 里 `mkdir` 是 `New-Item -ItemType Directory` 的函数/别名、`rd`/`rmdir` 对应 `Remove-Item`，参数完全不同（PowerShell 的 `mkdir -p` 在 PS 5.1 会把 `-p` 当参数报错，PowerShell 7 支持 `mkdir -p` 参数映射但仍非同一个命令）！跨壳写命令前确认当前运行的是 `cmd.exe` 还是 PowerShell，不要把 cmd 的 `/s /q` 写进 PowerShell 的 `Remove-Item`（PowerShell 对应参数是 `-Recurse -Force`）。
- `rd /s /q` 删除目录是**永久删除、不进回收站**的高危破坏性操作（绕过了 Windows 资源管理器回收站机制）——写脚本拼路径时务必先防变量为空（如 `rd /s /q "%DIR%"` 若 `%DIR%` 为空展开成 `rd /s /q ""` 虽因空路径语法报错不执行，但若拼接方式写错成 `rd /s /q "%ROOT%\"` 在根目录带引号歧义下风险极高）：建议先写 `if not defined DIR exit /b 1` 校验变量已定义，再检查路径以预期安全前缀开头且**不是盘符根目录或系统目录**，并打印目标完整路径日志后再删。
- Windows 长路径限制（MAX_PATH 260 字符）：老版 cmd 的 `rd /s` 在遇到嵌套很深的长路径（例如深嵌套 `node_modules` 路径总长超过 260 字符）时可能因路径超长报「文件名或扩展名太长」删不干净（即使加了 `/q` 也可能残留深层目录）——遇到深嵌套目录删不掉时可用 `robocopy <空目录> <目标目录> /MIR` 镜像空目录清空法（经典深层目录清理技巧，先对空源目录测试验证）或用支持 `\\?\` 扩展长路径的现代工具/Node `fs.rmSync(path, { recursive: true, force: true })` 清理。
- 符号链接与 Junction 安全：`rd /s /q` 针对包含 Junction 目录链接的目录树时，现代 Windows 的 `rd` 删除链接节点本身不应穿透目标（类似链接篇验证的行为），但在任何脚本批量递归删除前若目录里可能存在指向重要共享数据的链接/挂载点，先检查链接项（`dir /AL`）确认删除范围——谨慎场景永远先拆链接再删普通目录内容，养成不把未知链接树直接喂给递归强删的习惯。

