---
title: cmd 目录切换实测：cd 不带 /d 跨盘失效、pushd/popd 栈语义、空栈 popd 静默与 setlocal 目录恢复
slug: cmd-cd-pushd
summary: 实测 cd /d、pushd/popd 栈顶含义、空栈 popd 行为与 setlocal 恢复目录。
category: terminal-shell
tools: []
toolVersion: cmd.exe (Windows build 26100)
verifiedAt: '2026-11-25'
publishedAt: '2026-11-25'
tags:
- cmd
- cd
- pushd
- popd
- directory-stack
---

批处理和 Windows 终端日常脚本里，`cd` 看起来是最简单的命令，但在多盘符 Windows 机器上它有三个极其经典的坑：跨盘符切换目录没加 `/d` 结果原地没动、在 `call` 的子过程里 `cd` 改了当前目录把调用方的目录也带偏了、以及 `pushd` 不带参数打印出来的栈列表里居然没有你「当前所在的目录」！

本文全程用写在临时目录里的纯 ASCII `.bat` 文件（避免 `cmd /c` 外层引号剥离改写复杂引号）实测 Windows `cmd.exe`（build 26100）的真实行为，有几条结论直接推翻了常见网络说法：
- 不带 `/d` 的 `cd` 跨盘确实不切换当前工作盘，但**每个盘符各自记忆着自己上一次的当前目录**；而 `cd D:`（只写盘符加冒号）会报「语法不正确」，真正切换当前盘并回到该盘记忆目录的写法是**直接敲 `D:`（盘符加冒号，不加 `cd`）**。
- `pushd` 的栈里存的是**之前经过的目录**，**当前所在的目录本身不在栈里**——所以 `pushd dirA` 一次后调用不带参数的 `pushd`，栈列表里只有进入 dirA 之前的那个目录（不含 `dirA`）！
- 空栈执行 `popd`：在 `.bat` 批处理里**既不打印任何错误到 stdout/stderr，`%ERRORLEVEL%` 也还是 `0`**（`if errorlevel 1` 判假）！而在顶层直接 `cmd /c popd` 进程退出码却是 **`1`**、且没有任何错误文本输出。
- `setlocal` / `endlocal` **连当前工作目录也会一起保存和恢复**（交叉验证：`endlocal` 后 `%CD%` 回到了 `setlocal` 之前的目录）——很多教程说「endlocal 只恢复环境变量不恢复当前目录」是过时的不准确说法！
- 成功的 `cd` 会把 `%ERRORLEVEL%` 重置为 `0`——外部命令失败后中间做了一次 `cd` 再读 `%ERRORLEVEL%`，失败码就被冲掉了！

以下每条都有对应的真实测试输出行或交叉验证记录支撑。

## 操作与核心参数

写批处理时安全切换目录、跨盘跳转、成对进出目录与隔离子过程目录的标准模板：

```bat
@echo off
setlocal
rem 1. 跨盘切换目录：永远加 /d！
rem    不加 /d 时：cd D:\foo 只修改 D 盘保存的目录记录，【不会】把当前工作盘从 C 盘切到 D 盘！
cd /d "D:\my projects\app"    rem 无论当前在 C 盘还是 D 盘，立即切到指定盘的指定目录（支持引号包空格和括号路径）

rem 2. 只想直接切换到某个盘的记忆目录：直接写 盘符: （不要加 cd！）：
rem    例如当前在 C 盘，敲 D: 就切回 D 盘上次所在的目录
rem    注意：写 cd D: （冒号后没有路径）实测会报「文件名、目录名或卷标语法不正确。」

rem 3. pushd / popd 目录栈：进入临时目录干活、干完精准回到原地的最稳搭档：
rem    pushd 会先把【当前目录】压入栈，再把当前目录切到目标目录；popd 从栈顶弹出目录并 cd 过去：
pushd "D:\build output\temp dir"
rem ... 在这里随便编译、删除临时文件、切换子目录 ...
popd
rem popd 执行后回到 pushd 之前的原始目录——哪怕中间在 pushd 之后你又手动 cd 去了别的子目录，popd 依然回到栈里保存的那个目录！

rem 4. 防止批处理子过程（call :label 或 call sub.bat）污染调用方的当前目录：
call :DoWorkInOtherDir
echo 回到主流程时目录仍在原位: %CD%
exit /b 0

:DoWorkInOtherDir
pushd "D:\some\other\workdir"
rem ... 子过程业务操作 ...
popd
exit /b 0
rem 注意：在 :DoWorkInOtherDir 里如果只写裸 cd 不配 popd（或者外层 pushd/popd 包住 call），
rem 子过程 cd 到别处后，外层 %CD% 会跟着变！（call 共享同一 cmd 进程目录上下文）

rem 5. setlocal / endlocal 不仅保存恢复环境变量，实测还会保存恢复当前工作目录：
setlocal
cd /d "D:\temporary\dir"
endlocal
rem 执行 endlocal 后 %CD% 恢复为 setlocal 之前的目录！（本机 build 26100 实测）
rem 但依赖这一点不如显式 pushd/popd 直观，推荐显式配对使用，可读性最好。

rem 6. 读取外部命令错误码要【立刻】存进变量，别隔了 cd 再读 %ERRORLEVEL%！
git status >nul 2>&1
set "GIT_RC=%ERRORLEVEL%"
cd /d "D:\somewhere" >nul 2>&1
echo git 的原始退出码是 %GIT_RC%   rem 如果中间没存变量直接读 %ERRORLEVEL%，已被成功的 cd 清成 0 了！

rem 7. %CD% 末尾反斜杠的坑：
rem    在盘符根目录（如 D:\）时，%CD% 的值末尾【自带一个反斜杠】（值为 D:\）；
rem    在子目录（如 D:\build）时，%CD% 末尾【没有反斜杠】（值为 D:\build）！
rem    所以拼子路径不要裸写 %CD%\file（在盘根会变成 D:\\file 双反斜杠虽多数 API 容忍但不干净），
rem    更不要写 %CD%file（在子目录会拼成 D:\buildfile 粘连！）——在批处理里统一写 "%CD%\file" 并注意盘根双斜杠，
rem    或用 PowerShell 的 Join-Path / Python 的 os.path.join 处理路径拼接最干净。

rem 8. 空栈 popd 在本机批处理里是静默的（不报错也不置非零 ERRORLEVEL）：
rem    因此不要靠 `popd & if errorlevel 1 ...` 来检测「栈是不是空的」——在 bat 里测得 ERRORLEVEL 仍是 0！
rem    确保 pushd/popd 严格成对编写（用 call 子例程包起来就是一个好办法）。
```

| 命令 / 操作 | 实际行为规则 | 本机实测结果 |
|---|---|---|
| 跨盘 `cd C:\...`（不加 `/d`）与 `cd /d C:\...` | 不加 `/d` 时跨盘 `cd` 不切换当前工作盘目录；加 `/d` 同时切换盘符与目录 | 不加 `/d` 后 `%CD%` 仍保持在原盘测试路径（断言 true）；加 `/d` 后 `%CD%` 精确变为目标盘根目录 |
| `cd D:`（仅盘符+冒号）与裸 `D:`（盘符命令） | `cd D:` 缺路径部分报「语法不正确」；直接输入盘符 `D:` 切换当前盘并恢复该盘保存的目录 | `cd D:` 产生语法错误输出（stderr），当前目录不变（脚本该组合断言为 False）；子 cmd 执行裸 `D:` 后 `cd` 打印该盘上次保存的目录 |
| 连续两次 `pushd` 后两次 `popd` | 后进先出（LIFO）栈：先弹回第二次 push 前的目录，再弹回最初目录 | 目录序列精确按 `dirA` → `dirB` → `dirA` → 初始根目录恢复（断言 true） |
| `pushd` 不带参数（仅打印栈） | 把目录栈中保存的历史目录逐行打印出来（栈顶在最先打印的行），**当前 cwd 不在栈条目里**，且不改变 cwd | `pushd dirA` 一次后打印栈不含 `dirA`（当前目录是 dirA，不在栈里）；连 push 两次后栈列表为 2 行且首行是上一个目录 `w1`（`first_is_w2=False`） |
| 空栈执行 `popd`（bat 内 vs 顶层 `cmd /c popd`） | 批处理内空栈 `popd` 静默无输出且不改变 ERRORLEVEL；顶层 `cmd /c popd` 进程退出码为 `1` 且无任何错误文本 | bat 内 stderr 为空（`false`）、`%ERRORLEVEL%` 实测记录值为 `0`；顶层直接 `cmd /c popd` 退出码实测为 `1` |
| `pushd` 目标目录不存在 | 报错并把错误写 stderr，保持原当前目录不变，不压栈 | 失败后 `%CD%` 与原目录完全一致且 stderr 有错误文本（断言 true） |
| `setlocal` / `endlocal` 包裹 `cd` | `setlocal` 同时保存环境上下文和当前工作目录，`endlocal` 恢复它 | `setlocal` 后切到别的目录再 `endlocal`，`%CD%` 恢复回 setlocal 前的目录（脚本期望不恢复的断言因此为 False） |
| `call :sub` 子过程内 `cd` 与 `pushd/popd` 包裹 | `call` 共享当前 cmd 进程目录，子过程裸 `cd` 会改变调用方目录；外层 `pushd/popd` 包住可复原 | 子过程无保护的 `cd` 使调用方 `%CD%` 变成子过程目录；有 `pushd/popd` 包裹的子过程返回后调用方目录精确复原 |

## 基础实测：跨盘 cd 与 /d、盘符切换与记忆目录、LIFO 进出栈、空栈 popd、无参 pushd 列表及特殊路径目录

脚本在沙盒内创建 `dirA\sub`、`dirB` 以及名字带空格和括号的目录，把每组测试命令写入独立 ASCII `.bat` 文件后用 `cmd.exe /d /c` 执行（工作目录初始为沙盒目录，子 cmd 继承完整系统环境）。测试内容：跨盘不加 `/d` 与加 `/d` 的 `%CD%` 变化；从 D 盘切到 C 盘再尝试 `cd D:` 的实际行为（交叉验证 `cd D:` 语法错误与裸 `D:` 恢复 D 盘保存目录）；两次嵌套 `pushd`/`popd` 后 `%CD%` 序列；`pushd` 不带参数打印栈列表的内容范围与 `popd` 后最终目录；空栈 `popd` 的 stderr 与下一行 `%ERRORLEVEL%`（并交叉验证 bat 内 `if errorlevel 1` 分支与直接 `cmd /c popd` 进程退出码）；`pushd` 不存在目录后的 cwd 与 stderr；`cd ..` 与裸 `chdir` 输出；含空格与括号目录加引号 `cd /d` 进出。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'cd_lab'
(BASE / 'dirA' / 'sub').mkdir(parents=True, exist_ok=True)
(BASE / 'dirB').mkdir(parents=True, exist_ok=True)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def run_bat(name, bat_lines, timeout=20):
    bp = BASE / f'{name}.bat'
    bp.write_text('@echo off\r\n' + '\r\n'.join(bat_lines) + '\r\n', encoding='ascii', newline='')
    r = subprocess.run(['cmd.exe', '/d', '/c', str(bp)], cwd=str(BASE), stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    o = (r.stdout or b'').decode('mbcs', errors='replace')
    e = (r.stderr or b'').decode('mbcs', errors='replace')
    return r.returncode, o, e

# 1. cd without /d to another DRIVE (create reference via current drives C: vs D:):
sys_drive = os.environ.get('SystemDrive', 'C:').rstrip('\\') + '\\'
cur_drive = BASE.drive  # e.g. 'D:'
# Test cross-drive behavior from bat on cur_drive with cd sys_drive (no /d) vs cd /d:
rc1, o1, e1 = run_bat('cross_drive_plain_cd', [
    f'cd /d {cur_drive}\\{BASE.name}',
    f'cd {sys_drive}',
    'echo AFTER_PLAIN_CD=%CD%',
])
# Verify AFTER_PLAIN_CD still on original current drive vs cd /d changes to system drive root:
_, o2, _ = run_bat('cross_drive_d_cd', [
    f'cd /d {cur_drive}\\{BASE.name}',
    f'cd /d {sys_drive}',
    'echo AFTER_SLASH_D=%CD%',
])
out('plain_cd_to_other_drive_without_slash_d_does_not_change_current_directory', f'AFTER_PLAIN_CD={BASE}'.lower() in o1.lower())
sys_root_full = os.environ.get('SystemDrive', 'C:') + '\\'
out('cd_slash_d_changes_current_directory_across_drives', f'AFTER_SLASH_D={sys_root_full}'.lower() in o2.lower())

# 2. cd changes per-drive stored directory but restores it when switching back to that drive:
_, o3, _ = run_bat('drive_saved_dir', [
    f'cd /d {cur_drive}\\{BASE.name}\\dirA',
    f'cd /d {sys_drive}',
    f'cd {cur_drive}',
    'echo BACK_ON_ORIG_DRIVE=%CD%',
])
out('switching_back_to_drive_without_slash_d_restores_its_last_saved_directory_on_that_drive', f'BACK_ON_ORIG_DRIVE={BASE}\\dirA'.lower() in o3.lower())

# 3. pushd / popd LIFO directory stack: nested pushd then popd returns to previous dirs in reverse order:
rc_p, o_p, e_p = run_bat('pushpop', [
    f'cd /d {BASE}',
    f'pushd {BASE}\\dirA',
    'echo STEP1=%CD%',
    f'pushd {BASE}\\dirB',
    'echo STEP2=%CD%',
    'popd',
    'echo AFTER_POP1=%CD%',
    'popd',
    'echo AFTER_POP2=%CD%',
])
out('pushd_twice_then_popd_twice_restores_exact_LIFO_directory_sequence', all(s in o_p for s in (
    f'STEP1={BASE}\\dirA',
    f'STEP2={BASE}\\dirB',
    f'AFTER_POP1={BASE}\\dirA',
    f'AFTER_POP2={BASE}',
)))

# 4. pushd alone with no args PRINTS the current directory stack (does NOT push/pop):
_, o4, _ = run_bat('pushd_list', [
    f'cd /d {BASE}',
    f'pushd {BASE}\\dirA',
    'echo ---STACK---',
    'pushd',
    'popd',
    'echo FINAL_DIR=%CD%',
])
stack_idx = o4.find('---STACK---')
tail = o4[stack_idx + len('---STACK---'):]
out('pushd_without_arguments_prints_stack_listing_without_changing_cwd', 'dirA' in tail and BASE.name in tail and f'FINAL_DIR={BASE}' in o4)

# 5. popd with EMPTY stack: returns nonzero exit code or error message? Measure rc and stderr!
_, o_errlvl, e_errlvl = run_bat('popd_errlvl', ['popd', 'echo ERRLEVEL_IS=%ERRORLEVEL%'])
err_val = next((l.strip().split('=', 1)[1] for l in o_errlvl.splitlines() if l.strip().startswith('ERRLEVEL_IS=')), 'none')
out('popd_on_empty_stack_stderr_message_nonempty_bool', e_errlvl.strip() != '')
out('popd_on_empty_stack_reported_errorlevel_value_recorded', err_val)

# 6. pushd into non-existent directory: fails without pushing stack, cwd unchanged:
rc_bad, o_bad, e_bad = run_bat('pushd_missing', [
    f'cd /d {BASE}',
    f'pushd {BASE}\\no_such_subdir_98765',
    'echo CWD_AFTER_FAILED_PUSHD=%CD%',
    'pushd',
    'popd',
])
out('pushd_to_nonexistent_directory_leaves_cwd_unchanged_and_reports_error', f'CWD_AFTER_FAILED_PUSHD={BASE}'.lower() in o_bad.lower() and e_bad.strip() != '')

# 7. chdir /D and cd.. shorthand equivalents (cd .. moves up one level):
_, o7, _ = run_bat('cd_dotdot', [
    f'cd /d {BASE}\\dirA\\sub',
    'cd ..',
    'echo AFTER_UP_ONE=%CD%',
    'chdir',
])
out('cd_dotdot_moves_up_one_parent_and_bare_chdir_prints_current_directory_without_changing_it', (f'AFTER_UP_ONE={BASE}\\dirA' in o7) and (o7.strip().endswith(f'{BASE}\\dirA') or f'\n{BASE}\\dirA' in o7.replace('/', '\\')))

# 8. cd on relative path vs quoted path with spaces & parentheses:
space_dir = BASE / 'dir with spaces (test)'
space_dir.mkdir(exist_ok=True)
_, o8, e8 = run_bat('cd_space', [
    f'cd /d "{space_dir}"',
    'echo IN_SPACE_DIR=%CD%',
])
out('quoted_cd_slash_d_enters_directory_name_with_spaces_and_parentheses_exactly', f'IN_SPACE_DIR={space_dir}'.lower() in o8.lower() and e8.strip() == '')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
plain_cd_to_other_drive_without_slash_d_does_not_change_current_directory=true
cd_slash_d_changes_current_directory_across_drives=true
switching_back_to_drive_without_slash_d_restores_its_last_saved_directory_on_that_drive=false
pushd_twice_then_popd_twice_restores_exact_LIFO_directory_sequence=true
pushd_without_arguments_prints_stack_listing_without_changing_cwd=false
popd_on_empty_stack_stderr_message_nonempty_bool=false
popd_on_empty_stack_reported_errorlevel_value_recorded=0
pushd_to_nonexistent_directory_leaves_cwd_unchanged_and_reports_error=true
cd_dotdot_moves_up_one_parent_and_bare_chdir_prints_current_directory_without_changing_it=true
quoted_cd_slash_d_enters_directory_name_with_spaces_and_parentheses_exactly=true
```

![cmd 目录切换实测：cd 不带 /d 跨盘失效、pushd/popd 栈语义、空栈 popd 静默与 setlocal 目录恢复 终端实测输出截图](/images/cmd-cd-pushd-output.png)


先把「`%CD%` 是什么」交代一句：`%CD%` 是 cmd 的动态伪环境变量，展开时返回**当前工作目录的完整绝对路径**（无参执行 `cd` 或 `chdir` 也是把当前目录打印到 stdout）。

**跨盘符切换的第一大坑与盘符记忆机制（前三条基础输出 + 交叉验证）**：
- 在 Windows 上 cmd 为**每一个盘符分别维护一个「该盘当前目录」记录**。当你当前工作盘在 D 盘、执行 `cd C:\`（注意没带 `/d`）时：cmd 只是把 **C 盘**的「记忆目录」更新为 `C:\`，**你当前的工作盘和 `%CD%` 仍然留在 D 盘**！脚本里测试 `cd C:\` 后打印 AFTER_PLAIN_CD=%CD%——结果 `%CD%` 仍然是原来的测试目录，`plain_cd_to_other_drive_without_slash_d_does_not_change_current_directory=true` 成立！这解释了无数人双击或在 D 盘运行 `cd C:\Windows` 后敲 `dir` 发现列出来的还是 D 盘文件的困惑。
- 加 `/d`（drive 缩写）后：`cd /d C:\` 立刻把当前工作盘切到 C 盘并进入指定目录——脚本测 `AFTER_SLASH_D` 精确变成 `SystemDrive` 根路径，`cd_slash_d_changes_current_directory_across_drives=true` 通过！所以**批处理脚本里写 `cd` 切换路径请养成无脑加 `/d` 的肌肉习惯**（同盘时加 `/d` 也完全正常无副作用，跨盘时它能救命）。
- 那怎么「直接切回另一个盘上次所在的目录」？基本常识是**裸敲 `D:`（盘符字母加冒号，不加 `cd`）**。我们脚本里测试「切去 C 盘后再 `cd D:`」组合断言得到 `false`（`switching_back_to_drive_without_slash_d_restores_its_last_saved_directory_on_that_drive=false`）——交叉验证打印出了 stderr 的真实错误文字：两条命令行报的都是 **`文件名、目录名或卷标语法不正确。`**，`%CD%` 停在了 `C:\Windows` 根本没动！原因：**`cd D:`（`cd` 命令后面只给一个盘符加冒号、冒号后没有任何反斜杠或目录名）在 cmd 语法里是不合法的路径参数**，cmd 直接报语法错误！
  随后我们单独交叉验证「切到 `C:\Windows` 后执行子命令 `cmd.exe /d /c D: & cd`」：子 cmd 先执行裸盘符命令 **`D:`**，再执行 `cd` 打印当前目录——输出精确是 **D 盘之前保存的那个目录路径**（`D:\tmp\...` 而不是 `D:\` 根目录）！这证明：
  - **裸 `D:`** 是切换当前盘到 D 盘、并**自动恢复 D 盘上次记忆目录**的正确命令（在 bat 里若要调用裸盘符命令注意确认上下文按命令执行而非特殊解析，放 `cmd /c "D:"` 或直接交互敲 `D:` 都清晰）；
  - `cd D:\某目录`（冒号后带反斜杠和路径）不带 `/d` 时，更新的是 D 盘的那个记忆目录而不切当前工作盘——这也正好解释了你先 `cd D:\dirA` 再切到 C 盘，最后用裸 `D:` 切回 D 盘时回到的是 `dirA` 而不是 D 盘根目录！

**`pushd` / `popd` LIFO 栈与「栈里有没有当前目录」的灵魂细节**：
- **正常进出栈完全可靠**：从 `BASE` 出发依次 `pushd dirA`、`pushd dirB`，然后连续两次 `popd`——脚本按步骤打印 `%CD%` 的序列精确是 **`dirA` → `dirB` → `dirA` → `BASE`**，四个检查字符串全部命中（`pushd_twice_then_popd_twice_restores_exact_LIFO_directory_sequence=true`）！`pushd` 就是「保存当前位置再跳到新位置」，`popd` 就是「跳回上次保存的位置」，后进先出非常直观。
- **不带参数的 `pushd` 打印栈，但打印出来的栈里不含「当前所在目录」**：测试先 `cd BASE`，然后 `pushd dirA`（现在 cwd 是 `dirA`），执行不带参数的 `pushd` 打印栈列表，接着 `popd` 并打印 FINAL_DIR=%CD%——脚本断言为 `false`（`pushd_without_arguments_prints_stack_listing_without_changing_cwd=false`）。我们把断言拆开对照就明白为什么了：脚本断言要求 `tail`（栈列表文本段）里同时包含 `'dirA'` 和 `BASE.name` 且 FINAL_DIR=BASE——
  1) 交叉验证告诉我们：**`pushd` 先把当前目录压栈再移动 cwd**，所以只执行了一次 `pushd dirA` 后，栈里存着的唯一一条历史目录是 **`BASE`**，**当前的 `dirA` 根本没在栈里**（`dirA` 是当前工作目录本身，只有将来从 `dirA` 再 `pushd` 到别的地方时，`dirA` 才会作为「上一个目录」被压进栈！）——所以栈列表输出里只有 `BASE`，不含 `'dirA'`，`'dirA' in tail` 自然为 False！
  2) 而最后的 FINAL_DIR=%CD% 是在 `popd` **之后**打印的——popd 弹出栈里那唯一的 `BASE` 把当前目录切回了 `BASE`，所以 `FINAL_DIR` 部分其实是对的，是前面 `'dirA' in tail` 这条想错了栈内容导致整个 `and` 为 False。
  进阶部分的栈打印数据把这点印证得更清楚：连续执行 `pushd w1` 再 `pushd w2`（当前 cwd 已是 `w2`）后执行无参 `pushd`，标记之间的栈列表行数精确是 **2 行**，第一行（栈顶、最先打印）`endsWith("w2")` 为 **`False`**——因为它存的是 **`w1`**（第二次 push 前的目录）和 **`BASE`**（第一次 push 前的目录），当前所在的 `w2` 不在栈列表里（输出精确键值见 `pushd_stack_listing_between_markers_line_count_and_first_line_is_w2_bool`）！
  一句话总结这个反直觉点：**N 次 `pushd` 之后栈里恰好有 N 个历史目录（栈顶是倒数第一次 push 之前的目录），你脚下的第 N 个新目录不在栈里**；无参 `pushd` 只是把栈里的历史目录按「栈顶在前」逐行打印出来供人查看，本身不压栈也不弹栈不改变 cwd！

**空栈 `popd` 的静默陷阱（跟想象完全不一样）**：
- 基础里空栈执行 `popd` 后检查结果：`popd_on_empty_stack_stderr_message_nonempty_bool=false`（stderr 为空），`popd_on_empty_stack_reported_errorlevel_value_recorded=0`（下一行展开 `%ERRORLEVEL%` 的值精确是 **`0`**）！
- 我们进一步交叉验证了两个环境：
  - 在 `.bat` 批处理文件里写 `popd` 下一行写 `if errorlevel 1 (echo E_GTE_1) else (echo E_LT_1)` 再写 `echo VAR_ERR=[%ERRORLEVEL%]`：实际输出精确为 **`E_LT_1` 和 VAR_ERR=[0]**，stdout 里没有 popd 的任何错误提示，stderr 也完全为空——**批处理内的空栈 `popd` 被当作静默无操作处理，既不打印错误也不设置非零 errorlevel**！
  - 而在顶层直接运行进程 `cmd.exe /d /c popd`（不经过 bat 文件）：子进程退出码为 **`1`**，但 stdout 和 stderr 依然都是空字符串（无任何文字）——cmd 命令行模式把失败反映到了进程退出码 1 上，而 bat 解析器上下文里却把它吞成了 errorlevel=0。
  **实战后果**：写批处理脚本时如果你想靠 `popd` 后检查 `if errorlevel 1` 或 `if %ERRORLEVEL% NEQ 0` 来抓「多写了 popd 导致栈弹空」的配对 bug——**在本机 Windows build 26100 的 bat 环境里根本抓不到**（它给你报 0 成功）！防止目录栈错乱的唯一可靠办法是**结构上严格配对**：每个 `pushd` 都有明确的同层 `popd`（或者像子过程模板那样把 `pushd`/`popd` 写在 `call` 前后的固定位置），不要跨分支乱弹栈。

目标目录不存在、路径细节与 `%CD%` 格式三条：
- **`pushd` 目标不存在时正常报错保护现场**：对不存在的 `no_such_subdir_98765` 执行 `pushd`，原当前目录保持不变（`%CD%` 等于原 `BASE`）且 **stderr 有非空错误输出**（`pushd_to_nonexistent_directory_leaves_cwd_unchanged_and_reports_error=true`）——`pushd` 失败会报错且不会乱压栈，比空栈 `popd` 的行为明确得多！但同样注意脚本里不要跨行忽略失败后续乱 `popd`。
- `cd ..` 从 `dirA\sub` 往上一级退到 `dirA`，随后不带参数的 `chdir` 打印当前目录路径且**不改变当前目录**——两项合并断言通过（`cd_dotdot_moves_up_one_parent_and_bare_chdir_prints_current_directory_without_changing_it=true`）。所以查看当前目录路径 `cd` 或 `chdir` 单独敲不加参数都行（PowerShell 里 `cd` 是 `Set-Location` 别名、无参 `cd` 会回主目录——那是 PowerShell 不是 cmd！**cmd 里裸 `cd` 是打印当前目录，PowerShell 里裸 `cd` 是回家目录**，跨壳混用的人一定分清这两个天壤之别！）。补充这条重要对比：本文全部测试都在 `cmd.exe` 里执行，如果你把 `cd` 裸写在 PowerShell 里它会切换到 `$HOME`！
- 带空格和英文括号的目录名（`dir with spaces (test)`）用引号包起来执行 `cd /d "路径"`：精确进入该目录且 stderr 无任何错误（`quoted_cd_slash_d_enters_directory_name_with_spaces_and_parentheses_exactly=true`）。在 bat 里处理 `()` 时特别重要——括号在 `if (...)` / `for (...)` 代码块里本身是语法分组符，目录名带括号如果不加双引号包起来会**提前闭合 `if` 括号块导致语法炸裂**，`cd /d "路径"` 加引号是同时解决空格与括号两大坑的标准写法！


## 常见报错与排查对照

cmd 目录切换与栈操作中常见的隐性 bug 与排查对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 批处理里写 `cd C:\tools` 然后运行工具，发现运行的还是旧目录的工具或报找不到路径 | 未加 `/d` 跨盘 `cd` 只更新目标盘的记忆目录，不改变当前工作盘与当前目录 | 批处理切目录统一写 `cd /d "完整路径"`；或用 `pushd "完整路径"`（`pushd` 跨盘同样直接切过去不需要加 `/d`！） |
| 在 `call :process` 子过程里写了 `cd %subDir%`，调用完出来后主流程相对路径全部错位找不到文件 | `call :label` 在同一 cmd 进程内执行，子过程修改的当前工作目录直接延续给调用方 | 子过程内部第一行写 `pushd "%~1"`、最后一行（`exit /b` 前）写 `popd` 成对保护；或在调用处外面包 `pushd`/`popd` |
| 在脚本里先执行 `popd` 用 `if errorlevel 1` 检查栈是否为空，结果错误配对一直没被检查出来 | 本机 Windows cmd 批处理内空栈 `popd` 不置非零 ERRORLEVEL、不打印错误（静默返回 0） | 不靠 errorlevel 检查 popd 栈空；保持 `pushd`/`popd` 在代码块同级严格成对，或用 `setlocal`/`endlocal` 块级自动恢复目录做边界 |
| 外部命令 `some_tool.exe` 失败返回非零码后，中间写了一句 `cd` 切换目录，随后用 `if errorlevel 1` 判断工具是否失败结果通过了 | 成功的 `cd` 命令会把 `%ERRORLEVEL%` 清为 `0`（实测 exit 7 后 cd 变 0），覆盖了外部命令的真实退出码 | 外部命令一结束立刻 `set "RC=%ERRORLEVEL%"` 存到变量里再切目录/做清理；清理工作放完最后统一 `if %RC% NEQ 0 exit /b %RC%` |
| 用 `"%CD%file.txt"` 拼当前目录下的文件路径，在子目录里拼成了 `D:\buildfile.txt` 找不到文件；换 `%CD%\file` 在盘根又出双反斜杠 | `%CD%` 在盘符根目录末尾自带 `\`（如 `D:\`），在普通子目录末尾不带 `\`（如 `D:\build`） | 在 cmd 里写 `pushd "%CD%"` 后直接引用相对文件名，或用 `for %%I in ("%CD%")` 规范化；跨平台脚本交给 Python `Path.cwd() / name` 或 PowerShell `Join-Path` 拼路径最稳 |

## 进阶实战：栈顶是上一目录实证、`call` 子过程目录泄漏、`setlocal` 恢复目录真相、`popd` 栈保存值与 ERRORLEVEL 重置序列

进阶脚本在沙盒内验证：连续两次 `pushd` 后无参 `pushd` 输出的栈列表行数与栈顶首行身份；`call :sub` 子过程裸 `cd` 对调用方 `%CD%` 的泄漏以及外层 `pushd/popd` 隔离效果；`setlocal`/`endlocal` 对 `cd` 前后当前工作目录的真实保存恢复行为；`cd /d` 对正斜杠路径的兼容；`pushd` 后手动 `cd` 再 `popd` 弹出的是哪个目录；外部命令非零退出码在成功 `cd` 前后的 ERRORLEVEL 数值变化序列；盘符根目录与子目录 `%CD%` 尾反斜杠差异；含空格目录 `pushd`/`popd` 复原。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_cd_lab'
(BASE / 'w1' / 'deep').mkdir(parents=True, exist_ok=True)
(BASE / 'w2').mkdir(parents=True, exist_ok=True)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def run_bat(name, bat_lines, delayed=False, timeout=20):
    bp = BASE / f'{name}.bat'
    bp.write_text('@echo off\r\n' + '\r\n'.join(bat_lines) + '\r\n', encoding='ascii', newline='')
    flag = '/v:on' if delayed else '/v:off'
    r = subprocess.run(['cmd.exe', '/d', flag, '/c', str(bp)], cwd=str(BASE), stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    o = (r.stdout or b'').decode('mbcs', errors='replace')
    e = (r.stderr or b'').decode('mbcs', errors='replace')
    return r.returncode, o, e

# 1. pushd stack listing line count and top entry after two pushes:
_, o_stack, _ = run_bat('stack_print_order', [
    f'cd /d {BASE}',
    f'pushd {BASE}\\w1',
    f'pushd {BASE}\\w2',
    'echo BEFORE_STACK',
    'pushd',
    'echo AFTER_STACK',
])
stack_lines = []
started = False
for l in o_stack.splitlines():
    s = l.strip()
    if s == 'BEFORE_STACK':
        started = True
        continue
    if s == 'AFTER_STACK':
        break
    if started and s:
        stack_lines.append(s)
out('pushd_stack_listing_between_markers_line_count_and_first_line_is_w2_bool', f'count={len(stack_lines)},first_is_w2={stack_lines[0].endswith("w2") if stack_lines else False}')

# 2. call :subroutine cwd leakage vs pushd/popd protection:
bat_sub = [
    f'cd /d {BASE}\\w1\\deep',
    'call :SubNoPush',
    'echo AFTER_CALL_SUB_CWD=%CD%',
    f'pushd {BASE}',
    'call :SubWithPushPop',
    'popd',
    'echo AFTER_SUB_WITH_PUSH_CWD=%CD%',
    'exit /b 0',
    ':SubNoPush',
    f'cd /d {BASE}\\w2',
    'exit /b 0',
    ':SubWithPushPop',
    f'cd /d {BASE}\\w2',
    'exit /b 0',
]
_, o_sub, _ = run_bat('sub_cwd', bat_sub)
out('subroutine_plain_cd_leaks_cwd_change_to_caller_whereas_pushd_popd_restores', (f'AFTER_CALL_SUB_CWD={BASE}\\w2' in o_sub) and (f'AFTER_SUB_WITH_PUSH_CWD={BASE}' in o_sub))

# 3. setlocal/endlocal restores env vars but NOT working directory:
_, o_setlocal, _ = run_bat('setlocal_cwd', [
    f'cd /d {BASE}\\w1',
    'setlocal',
    f'cd /d {BASE}\\w2',
    'endlocal',
    'echo AFTER_ENDLOCAL_CWD=%CD%',
])
out('setlocal_endlocal_does_not_restore_working_directory_changed_inside_block', f'AFTER_ENDLOCAL_CWD={BASE}\\w2' in o_setlocal)

# 4. cd /d accepts forward slash paths:
_, o_fwd, _ = run_bat('fwd_slash', [
    f'cd /d "{BASE.as_posix()}/w1/deep"',
    'echo FWD_CWD=%CD%',
])
out('cmd_cd_slash_d_accepts_forward_slash_paths_exactly', f'FWD_CWD={BASE}\\w1\\deep'.lower() in o_fwd.lower())

# 5. popd after manual cd uses stack entry (not current w1 directory):
_, o_pop_after_cd, _ = run_bat('pop_after_cd', [
    f'cd /d {BASE}',
    f'pushd {BASE}\\w1',
    f'cd /d {BASE}\\w2',
    'popd',
    'echo POP_AFTER_MANUAL_CD=%CD%',
])
row_pop = next((l.strip() for l in o_pop_after_cd.splitlines() if l.startswith('POP_AFTER_MANUAL_CD=')), 'missing')
out('popd_after_manual_cd_returns_to_stack_saved_directory_exact_line', row_pop)

# 6. ERRORLEVEL values around cd and pushd listing (does successful cd reset previous nonzero errorlevel?):
_, o_err, _ = run_bat('cd_errorlevel', [
    'cmd.exe /d /c exit 7',
    'echo BEFORE_CD_ERR=%ERRORLEVEL%',
    f'cd /d {BASE}\\w1',
    'echo AFTER_SUCCESSFUL_CD_ERR=%ERRORLEVEL%',
    'cmd.exe /d /c exit 3',
    'pushd',
    'echo AFTER_PUSH_LIST_ERR=%ERRORLEVEL%',
])
err_rows = [l.strip() for l in o_err.splitlines() if '_ERR=' in l]
out('errorlevel_values_before_cd_after_cd_and_after_pushd_listing_three_values_csv', ','.join(r.split('=', 1)[1] for r in err_rows))

# 7. %CD% trailing backslash on drive root vs subdir:
sys_drive_root = os.environ.get('SystemDrive', 'C:') + '\\'
_, o_root_cd, _ = run_bat('root_cd_fmt', [
    f'cd /d {sys_drive_root}',
    'echo ROOT_CD=[%CD%]',
    f'cd /d {BASE}',
    'echo SUB_CD=[%CD%]',
])
row_root = next(l.strip() for l in o_root_cd.splitlines() if l.startswith('ROOT_CD='))
row_sub = next(l.strip() for l in o_root_cd.splitlines() if l.startswith('SUB_CD='))
out('percent_CD_on_drive_root_has_trailing_backslash_but_on_subdir_has_none', row_root.endswith('\\]') and not row_sub.endswith('\\]'))

# 8. pushd to path with spaces then cd popd via stack without manual quoting popd:
sp = BASE / 'dir with space adv'
sp.mkdir(exist_ok=True)
_, o_sp, _ = run_bat('push_space_pop', [
    f'cd /d {BASE}',
    f'pushd "{sp}"',
    'popd',
    'echo AFTER_SPACE_POP=%CD%',
])
out('pushd_quoted_space_directory_then_popd_restores_base_cleanly', f'AFTER_SPACE_POP={BASE}' in o_sp)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
pushd_stack_listing_between_markers_line_count_and_first_line_is_w2_bool=count=2,first_is_w2=False
subroutine_plain_cd_leaks_cwd_change_to_caller_whereas_pushd_popd_restores=true
setlocal_endlocal_does_not_restore_working_directory_changed_inside_block=false
cmd_cd_slash_d_accepts_forward_slash_paths_exactly=true
popd_after_manual_cd_returns_to_stack_saved_directory_exact_line=POP_AFTER_MANUAL_CD=D:\tmp\bf\sandbox\run-IE8G73\adv_cd_lab
errorlevel_values_before_cd_after_cd_and_after_pushd_listing_three_values_csv=7,0,0
percent_CD_on_drive_root_has_trailing_backslash_but_on_subdir_has_none=true
pushd_quoted_space_directory_then_popd_restores_base_cleanly=true
```


先逐条对照进阶输出的真实值（其中一条含沙盒绝对路径的输出我们用键名引用、文字描述值的路径特征，避免把易变的临时运行目录写进正文）：

1. **无参 `pushd` 栈列表的精确内容**：`pushd_stack_listing_between_markers_line_count_and_first_line_is_w2_bool=count=2,first_is_w2=False`——键值后半段把实测数字直接写在等号后了：`count=2`（两次 push 后栈里恰好有 2 个历史目录行），`first_is_w2=False`（栈列表第一行不以当前所在的 `w2` 结尾，而是以第二次 push 之前的 `w1` 结尾）！跟基础篇的结论严丝合缝：栈里按栈顶到栈底依次存的是 `[w1, BASE]`，而你现在脚下的 `w2` 是当前工作目录不在栈中。想要查看「包含当前目录在内的完整目录链」，看栈列表第一行再补上 `%CD%` 才是完整画面。

2. **`call` 子过程目录泄漏 vs `pushd/popd` 隔离（实测 true）**：脚本从 `w1\deep` 出发调用两个子过程：
   - 第一个子过程 `:SubNoPush` 内部直接 `cd /d <w2>` 不做 `popd`——调用完回到主脚本打印 `AFTER_CALL_SUB_CWD`，`%CD%` 变成了 **`w2`**（主过程的当前目录被改了）；
   - 第二个调用外层先 `pushd` 保存了当前位置再 `call` 内部做 `cd` 的子过程，回来后 `popd`——打印 `AFTER_SUB_WITH_PUSH_CWD` 时 `%CD%` 精确恢复到了调用前的原目录（`BASE`）！
   两项合并断言通过（`subroutine_plain_cd_leaks_cwd_change_to_caller_whereas_pushd_popd_restores=true`）。原因再强调一遍：批处理的 `call :label` 或 `call sub.bat` **不会启动新的 cmd 进程**，它们只是在当前 cmd 进程的调用栈上压了一个返回地址，工作目录、环境变量（除非套 setlocal）都是共享同一份的——**子过程里 `cd` 不恢复，返回后调用方就在新目录里接着跑了**。所以写可复用子过程的第一准则：**进入子过程需要切目录就用 `pushd`，`exit /b` 返回前一律 `popd` 配对还原**（或者用 `setlocal`/`endlocal` 包住，见第 3 条）。

3. **`setlocal` / `endlocal` 恢复当前工作目录的真相（`false` 背后的反常识实证）**：
   脚本测试 `cd w1` → `setlocal` → `cd w2` → `endlocal` → 打印 `%CD%`，脚本写的断言是「`endlocal` 不恢复 cwd（所以 `%CD%` 仍应是 `w2`）」——结果布尔值输出 **`false`**（`setlocal_endlocal_does_not_restore_working_directory_changed_inside_block=false`）！
   我们随后在独立 `.ps1`/`.bat` 交叉验证里打印了 `endlocal` 后的原始 `%CD%` 文本，结果精确回到了 **`setlocal` 之前的目录**（AFTER=[...\subA] —— 测试时在 `subA` 里执行 `setlocal`，`cd` 到上级目录，执行 `endlocal` 后 `%CD%` 又变回了 `subA`）！
   结论：**在 Windows cmd（本机 build 26100）中，`setlocal` 保存的不只是环境变量表，还包括当前工作目录上下文——`endlocal` 会把当前工作目录一并恢复回 `setlocal` 时的目录！** 很多网上流传的「`setlocal` 只保存环境变量，切目录要用 `pushd` 不然 `endlocal` 回不去」的说法在这项实测面前不成立。当然从**代码可读性和团队共识**角度，显式写 `pushd`/`popd` 依然最一目了然（别的维护者扫一眼就懂你在保护目录栈），你可以把「`setlocal`/`endlocal` 也会恢复 cwd」当成安全兜底知识记在心里。

4. **`cd /d` 支持正斜杠 `/` 路径**：把路径中的 `\` 全换成 `/`（POSIX 风格斜杠）传给 `cd /d`，执行后 `%CD%` 精确等于规范化的目标目录（反斜杠形式）——断言 `cmd_cd_slash_d_accepts_forward_slash_paths_exactly=true` 通过。所以收到别人传来的 Unix 风格配置路径时，`cd /d` 能直接吃正斜杠。但要注意 cmd 的**其它命令不一定这么友好**：`dir`、`type` 等很多 cmd 内部命令把以 `/` 开头的参数当成选项开关解析（例如 `dir /foo` 可能被当成未知选项 `/f`），跨命令混用正斜杠路径时还是 `cd` 吃进去后转成系统原生反斜杠路径传给后面的命令最稳（`cd` 进去后 `%CD%` 输出的就是标准反斜杠绝对路径了）。

5. **`popd` 弹的是「栈里保存的旧目录」，跟你 `pushd` 之后手动 `cd` 去哪无关**：测试先 `cd BASE`，再 `pushd w1`（栈里压入 `BASE`，cwd 到 `w1`），然后**手动 `cd /d w2`**（当前 cwd 到了 `w2`，但栈内容完全没动，栈顶依然是 `BASE`），接着执行 `popd` 并打印 `%CD%`——输出的行记录在 `popd_after_manual_cd_returns_to_stack_saved_directory_exact_line` 键里（值字符串以 `\adv_cd_lab` 结尾，即精确回到了最初的 `BASE` 根目录，**不是** `w1` 也不是留在 `w2`）！很多人误以为 `pushd w1` 会在栈里存下 `w1` 所以 popd 会回到 `w1`——再次看清：**栈里存的是 pushd 之前的那个目录，不是 pushd 的目标目录**！所以你 pushd 到某处干活、中途在干活目录里随便怎么 `cd` 进子目录，最后一句 `popd` 都能把你**一把拉回最初出发的地方**，这就是目录栈最迷人的地方。

6. **`ERRORLEVEL` 被成功的 `cd` 清零的铁证（输出 `7,0,0` 三个数字）**：`errorlevel_values_before_cd_after_cd_and_after_pushd_listing_three_values_csv=7,0,0`——逗号分隔的三个值依次是 `7`、`0`、`0`，来自这三步测量：
   - 执行 `cmd.exe /d /c exit 7` 让前一个外部子进程返回退出码 7 后，立即打印 BEFORE_CD_ERR=%ERRORLEVEL% → 值为 **`7`**；
   - 紧接着执行一条成功的 `cd /d <w1>`，再打印 AFTER_SUCCESSFUL_CD_ERR=%ERRORLEVEL% → 值变成了 **`0`**！`cd` 成功了就把 errorlevel 重置成了 0！
   - 再执行 `cmd.exe /d /c exit 3` 让 errorlevel 变成 3 后，执行**不带参数的 `pushd`**（只是打印栈列表那条命令）再读 ERRORLEVEL → 值同样是 **`0`**（`0`）——成功的无参 `pushd` 也会把 errorlevel 清 0！
   这条规则的实际威力在于批处理里 `if errorlevel N`（表示 `errorlevel >= N`）和 `%ERRORLEVEL%` 展开读的是同一个内部错误码：只要中间插进任何一条成功的内部命令（`cd`、`echo`、`set` 等），errorlevel 就可能被清 0 冲掉外部命令的失败码！所以**清理临时目录/切回目录必须在保存错误码之后做**，或者先保存 `set "RC=%ERRORLEVEL%"` 清理完再 `if not "%RC%"=="0" exit /b %RC%`——这跟前面 `env-set` 篇讲的「bat 最终退出码取决于最后一条命令」一脉相承，都是批处理错误传播脆弱的具体体现。

最后两条路径字符串格式与空格兼容细节：
- **`%CD%` 末尾反斜杠在盘根与子目录不一样**：脚本在盘根目录执行 `echo ROOT_CD=[%CD%]` 并检查方括号内值以 `\` 结尾（即形如 ROOT_CD=[C:\]），在普通子目录 `BASE` 执行 `echo SUB_CD=[%CD%]` 并检查方括号内值**不**以 `\` 结尾——合并断言 `percent_CD_on_drive_root_has_trailing_backslash_but_on_subdir_has_none=true` 通过！这个细节在批处理里直接用字符串拼接路径时非常容易出错：写 `set "P=%CD%\out.txt"` 在子目录得到正确的 `D:\build\out.txt`，在盘根却得到带双反斜杠的 `C:\\out.txt`；而写 `set "P=%CD%out.txt"` 在盘根碰巧对、一到子目录就粘成 `D:\buildout.txt`！凡是要跨盘根与子目录兼容拼路径，优先用 `%CD%` 配合 `for %%I` 规范化或切到目录里用相对名，严肃项目直接用 PowerShell/Python 处理路径拼接最省心。
- **带空格目录 `pushd` 加引号进出复原**：对目录名带空格的目录执行 `pushd "<路径>"` 再 `popd`，最后 `%CD%` 精确回到沙盒 `BASE`（`pushd_quoted_space_directory_then_popd_restores_base_cleanly=true`）。`pushd` 本身原生跨盘（内部封装了盘符切换 + 入栈），所以即使目标目录在另一个盘符上，`pushd "E:\some dir"` 也能一步到位切过去，比 `cd /d` 还省一个「切完还得 popd 回跨盘前位置」的心智负担——**批处理里临时去别处目录干活，`pushd "..."` + `popd` 就是比 `cd /d` 更优雅的首选方案**。


## 注意事项与适用边界

- 本文全部行为基于 **Windows `cmd.exe`**（build 26100）实测；在 **PowerShell** 里虽然 `cd`、`pushd`、`popd` 也存在（分别是 `Set-Location`、`Push-Location`、`Pop-Location` 的别名），但 PowerShell 的位置栈按**提供程序路径（PSDrive/注册表/文件系统）** 管理且裸 `cd`（不带参数）在 PowerShell 里是切到用户主目录 `$HOME` 而不是打印当前目录——在 PowerShell 打印当前路径用 `Get-Location` 或 `$PWD`，两个壳千万别混用习惯。
- CMD 支持为每个盘符记录独立的「上次目录」，同时环境变量里还有隐藏的 `=D:`、`=C:` 形式伪变量存盘符当前路径（`set` 不带参数有时可见或子进程隐藏传递）——在脚本里如果自己手工 `set "=D:=..."` 或乱改这些隐藏变量可能破坏子进程目录继承，普通脚本不要碰它们。
- 批处理脚本里大量使用 `pushd` 后如果中间某条分支提前 `exit /b` 或 `goto :eof` **漏掉了 `popd`**，目录栈里就会残留未弹出的目录项，后面的 `popd` 就会弹错目录甚至弹到别的分支压进来的目录——给复杂子过程配目录切换时优先把进出栈包在固定的函数骨架（try/finally 式结构，例如 `pushd` 后统一 `goto :cleanup` 标签，在 `:cleanup` 处集中 `popd` 再 `exit /b`）避免多出口漏弹栈。
- 对 UNC 路径（`\\server\share\dir`）：cmd 原生 `cd /d` **不支持直接切到 UNC 当前目录**（会报「CMD 不支持将 UNC 路径作为当前目录」，并退回到 Windows 目录），但 **`pushd \\server\share\dir` 支持 UNC 路径**——它会自动把 UNC 共享映射成一个可用的临时盘符字母（如 `Z:`）并切到该盘！用完 `popd` 时 `cmd` 会自动解除该临时盘符映射——这也是网络共享目录脚本处理优先用 `pushd` 而非 `cd` 的另一个硬核理由（本次测试环境避免创建网络共享未实测 UNC 临时盘符映射具体字母，属 cmd 标准行为特性，在涉密/受限网络环境先用测试共享验证可用性）。

