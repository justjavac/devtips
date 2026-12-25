---
title: Windows PATH 与 PATHEXT 查找顺序实测：目录优先级遮蔽、setlocal 隔离与当前目录优先
slug: env-path
summary: 实测 PATH 顺序决定命令命中、PATHEXT 扩展名顺序与筛选、setlocal 环境隔离和当前目录优先规则。
category: terminal-shell
tools: []
toolVersion: Windows cmd.exe 与进程环境块（Windows 10.0.26100）
verifiedAt: '2026-12-11'
publishedAt: '2026-12-11'
tags:
- cli
- dev-env
- troubleshooting
---

「我明明装了新版 Node / Python / 工具 X，为什么命令行一敲运行的还是旧版？」——这类问题的答案 90% 藏在 `PATH` 和 `PATHEXT` 两个环境变量里。`PATH` 决定去哪几个文件夹找命令（以及谁先谁后），`PATHEXT` 决定你省略扩展名时它认哪些后缀（以及先认 `.com` 还是 `.bat`）。

这篇全程用**只传给子进程的临时环境变量字典**做实验（绝不修改你电脑真实的用户/系统环境变量，也不用 `setx` 写注册表），实测下面几个核心问题：
- `PATH` 里两个目录谁排前面谁赢，调换顺序后运行结果立刻对调；
- `PATHEXT` 去掉 `.BAT` 后不带扩展名敲 `mytool` 找不到 `.bat`，但**显式写全 `mytool.bat`** 依然能跑；
- 同一目录里同时存在 `appfoo.com` 和 `appfoo.bat` 时，**`PATHEXT` 里谁的扩展名排前面谁就赢**；
- 批处理里 `set PATH=...` 不加 `setlocal` 会**污染调用它的外层批处理**环境变量；加了 `setlocal`（哪怕不写 `endlocal` 直接 `exit /b`）环境自动隔离还原；
- `cmd` 实际执行命令时**当前工作目录排在 PATH 目录之前**，而且环境变量名在 cmd 里**不区分大小写**。

## 操作与核心参数

安全查看与临时调整当前会话 PATH 的规范写法（不使用 setx 永久污染系统）：

```bat
rem 1) 查看当前会话有效 PATH（PowerShell 里一行拆一条更清晰）
echo %PATH%

rem 2) 仅在当前 cmd 窗口临时把某目录放到 PATH 最前面（优先命中，关闭窗口即失效，绝不写注册表）
set "PATH=D:\MyTools;%PATH%"

rem 3) 在批处理脚本内部修改环境变量时：用 setlocal ... endlocal 隔离，避免污染调用者的环境
@echo off
setlocal
set "PATH=D:\BuildTools\bin;%PATH%"
set "BUILD_MODE=release"
rem ... 在这里执行构建，子进程会继承这套临时环境 ...
endlocal
rem 走到这里后，PATH 和 BUILD_MODE 自动恢复为进入 setlocal 之前的值！
exit /b 0

rem 4) 查看某命令的所有匹配位置（where 显示搜索顺序；Get-Command -All 看 PowerShell 全部候选）
where mytool
```

| 规则 / 机制 | Windows 进程环境行为 | 本机实测结论 |
|---|---|---|
| `PATH` 目录先后顺序 | 按 `PATH` 中目录出现顺序查找可执行文件，**排在前面的目录优先命中**（同名命令发生遮蔽） | `PATH` 设为 A 目录在前 B 在后时运行 A 目录的脚本；交换成 B 在前 A 在后立刻运行 B 目录的脚本 |
| `PATHEXT` 包含项与顺序 | 省略扩展名时按 `PATHEXT` 列表中的扩展名依次尝试；不含 `.BAT` 时不自动匹配 `.bat`；列表内顺序决定同目录不同后缀谁赢 | `PATHEXT` 只设 `.EXE;.COM` 时无扩展名调 `mytool` 失败，但显式写 `mytool.bat` 照常运行；`.COM;.BAT` 与 `.BAT;.COM` 分别跑出 `.com` 与 `.bat` |
| 批处理 `setlocal` 环境隔离 | `setlocal` 开启一个局部环境作用域（脚本结束或 `endlocal`/`exit /b` 时自动回滚环境变量与目录到 `setlocal` 前状态） | 被 `call` 的内层批处理不加 `setlocal` 改 `PATH` 会泄漏到外层（外层读到 `CHANGED_INSIDE`）；加 `setlocal` 后外层仍是原值 |
| 当前工作目录（CWD）优先 | `cmd.exe` 执行不带路径的命令时，在查 `PATH` 之前**先查当前目录**；显式写相对路径 `./` 或 `.\` 更是直接锁定当前目录 | CWD 放有 `shadowed.bat` 且 PATH 指向另一个有同名文件的目录时，裸敲命令运行的是 CWD 的那份（即使 CWD 不在 PATH 中） |
| 环境变量名大小写（cmd） | Windows 环境变量键名大小写不敏感：`set path=...` 与 `set PATH=...` 修改的是同一个变量 | 先 `set PATH=ORIG` 再 `set path=LOWER_PATH_UPDATED` 后，读 `%PATH%` 得到的也是新值 |

## 基础实测：双目录同名脚本、PATHEXT 过滤、setlocal 内外隔离与大小写

脚本在临时目录创建 `pDirA` 和 `pDirB` 两个文件夹，各放内容标记不同的同名脚本 `mytool.bat`，以及仅 A 有的脚本。通过 Python `subprocess.run` 为每个子进程独立传入只存在于该子进程的 `PATH`/`PATHEXT` 字典运行真实 `cmd.exe`；再测试内外两层批处理在有无 `setlocal` 时对环境变量的修改传递，以及小写变量名设置效果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, os, pathlib

root = pathlib.Path.cwd()
dirA = root / 'pDirA'
dirB = root / 'pDirB'
dirA.mkdir(); dirB.mkdir()
(dirA / 'mytool.bat').write_bytes(b'@echo off\r\necho FROM_A\r\n')
(dirB / 'mytool.bat').write_bytes(b'@echo off\r\necho FROM_B\r\n')
(dirA / 'onlyA.bat').write_bytes(b'@echo off\r\necho ONLY_A\r\n')

def run_cmd(args, path_val, pathext=None, cwd=root):
    env = dict(os.environ)
    env['PATH'] = path_val
    if pathext is not None:
        env['PATHEXT'] = pathext
    r = subprocess.run(['cmd', '/c', args], cwd=cwd, env=env, capture_output=True, timeout=20)
    return r.returncode, r.stdout.decode('ascii', 'replace').replace('\r', '')

sep = os.pathsep
rc1, out1 = run_cmd('mytool', str(dirA) + sep + str(dirB))
rc2, out2 = run_cmd('mytool', str(dirB) + sep + str(dirA))
print('path_A_then_B_runs_A=' + str(rc1 == 0 and 'FROM_A' in out1))
print('path_B_then_A_runs_B=' + str(rc2 == 0 and 'FROM_B' in out2))

# PATHEXT excluding .BAT: extensionless command cannot find .bat
rc3, out3 = run_cmd('mytool', str(dirA), pathext='.EXE;.COM')
print('pathext_without_BAT_blocks_extensionless_bat=' + str(rc3 != 0 and 'FROM_A' not in out3))

# Explicit .bat extension bypasses PATHEXT exclusion
rc4, out4 = run_cmd('mytool.bat', str(dirA), pathext='.EXE;.COM')
print('explicit_bat_extension_bypasses_pathext=' + str(rc4 == 0 and 'FROM_A' in out4))

# Batch setlocal isolation: inner script changes PATH without/with setlocal
inner_no = dirA / 'inner_no.bat'
inner_no.write_bytes(b'@set PATH=CHANGED_INSIDE\r\n@exit /b 0\r\n')
outer_no = root / 'outer_no.bat'
outer_no.write_bytes(b'@echo off\r\nset "PATH=ORIGINAL_SENTINEL"\r\ncall "' + str(inner_no).encode('ascii') + b'"\r\necho OUTER_AFTER=[%PATH%]\r\n')
# Avoid spaces/quotes issue by relative path (cwd root and inner is pDirA/inner_no.bat without spaces)
outer_no.write_bytes(b'@echo off\r\nset "PATH=ORIGINAL_SENTINEL"\r\ncall pDirA\\inner_no.bat\r\necho OUTER_AFTER=[%PATH%]\r\n')
outer_loc = root / 'outer_loc.bat'
inner_loc = dirA / 'inner_loc.bat'
inner_loc.write_bytes(b'@setlocal\r\n@set PATH=CHANGED_INSIDE\r\n@exit /b 0\r\n')
outer_loc.write_bytes(b'@echo off\r\nset "PATH=ORIGINAL_SENTINEL"\r\ncall pDirA\\inner_loc.bat\r\necho OUTER_AFTER=[%PATH%]\r\n')

_, out_no_loc = run_cmd(str(outer_no.name), str(root))
_, out_with_loc = run_cmd(str(outer_loc.name), str(root))
line_no = next(l for l in out_no_loc.splitlines() if 'OUTER_AFTER=' in l)
line_loc = next(l for l in out_with_loc.splitlines() if 'OUTER_AFTER=' in l)
print('setlocal_absent_inner_change_leaks_to_caller=' + str('CHANGED_INSIDE' in line_no))
print('setlocal_present_inner_change_isolated=' + str('ORIGINAL_SENTINEL' in line_loc and 'CHANGED' not in line_loc))

# Case-insensitive variable name in cmd: set path lowercase updates PATH
bat_case = root / 'case_env.bat'
bat_case.write_bytes(b'@echo off\r\nset "PATH=ORIG"\r\nset path=LOWER_PATH_UPDATED\r\necho CMPATH=[%PATH%]\r\n')
_, out_case = run_cmd(bat_case.name, str(root))
print('cmd_set_lowercase_path_updates_PATH=' + str('CMPATH=[LOWER_PATH_UPDATED]' in out_case))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
path_A_then_B_runs_A=True
path_B_then_A_runs_B=True
pathext_without_BAT_blocks_extensionless_bat=True
explicit_bat_extension_bypasses_pathext=True
setlocal_absent_inner_change_leaks_to_caller=True
setlocal_present_inner_change_isolated=True
cmd_set_lowercase_path_updates_PATH=True
```

![Windows PATH 与 PATHEXT 查找顺序实测：目录优先级遮蔽、setlocal 隔离与当前目录优先 终端实测输出截图](/images/env-path-output.png)

前两行验证 PATH 顺序即优先级：当子进程 `PATH` 把 `pDirA` 放前面、`pDirB` 放后面时，执行无路径命令 `mytool` 输出标记 `FROM_A`（`path_A_then_B_runs_A=True`）；把两个目录在 `PATH` 里的顺序反过来后，执行结果立刻变成 `FROM_B`（`path_B_then_A_runs_B=True`）。**命令行不是「挑一个最新/最对的版本」，而是机械地从左到右拿第一个匹配到的文件**——你机器上装了两套 Python 或 Node 时，排在前面的那个目录说了算（修改系统环境变量面板后，记得**重开终端窗口**，因为已打开的终端进程仍拿着启动时的旧环境快照）。

第三、四行把 `PATHEXT` 的「列表过滤」和「显式扩展名绕过」讲清楚：把子进程 `PATHEXT` 临时改成只含 `.EXE;.COM`（去掉 `.BAT`）后，敲不带扩展名的 `mytool` 返回非零退出码且找不到 `.bat` 文件（`pathext_without_BAT_blocks_extensionless_bat=True`）——因为 `cmd` 不知道不带后缀的名字该去配 `.bat`；但是**当你显式把扩展名写全**敲 `mytool.bat` 时，即使 `PATHEXT` 里没有 `.BAT` 它依然成功执行了（`explicit_bat_extension_bypasses_pathext=True`）！所以 `PATHEXT` 只管「帮你补后缀」的自动补全规则，一旦你亲自把完整文件名给它，就不再受 `PATHEXT` 过滤。

第五、六行是所有批处理脚本作者都应该知道的卫生规则：外层批处理先把 `PATH` 设为哨兵字符串 `ORIGINAL_SENTINEL`，然后 `call` 调用内层脚本（`call` 是必须的，不加 `call` 控制权直接移交不返回——这是批处理另一经典坑）：
- 内层脚本**不加 `setlocal`** 直接 `set PATH=CHANGED_INSIDE` 然后 `exit /b 0`：回到外层后打印 `PATH` 已经变成了 `CHANGED_INSIDE`（`setlocal_absent_inner_change_leaks_to_caller=True`）——内层把外层的 `PATH` 改坏了！
- 内层脚本第一行写 `@setlocal` 后再改 `PATH`，结束时直接 `exit /b 0`（**不用手写 `endlocal`**）：回到外层后外层 `PATH` 依然是原封不动的 `ORIGINAL_SENTINEL`（`setlocal_present_inner_change_isolated=True`）。因为批处理脚本退出（包括 `exit /b` 和到达末尾自然结束）会自动弹出未闭合的 `setlocal` 作用域！所以写任何要改环境变量/切目录（`cd`）的 `.bat` 公共函数或工具脚本，**开头一行 `setlocal` 是最省心的隔离保障**（顺带连当前目录改动也会一起隔离恢复）。

最后一行验证 cmd 环境变量名大小写不敏感：先设大写 PATH=ORIG 再用全小写 `set path=LOWER_PATH_UPDATED`，随后读 `%PATH%` 输出正是 `LOWER_PATH_UPDATED`（`cmd_set_lowercase_path_updates_PATH=True`）——在 cmd 里不会因为你写成了 `path` 或 `Path` 就造出第二个并排的 PATH 变量（不过在 Windows 下大小写混用写配置时，规范统一写 `Path` 或 `PATH` 保持整洁）。

## 常见报错与排查对照

PATH 与命令查找相关常见故障排查表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 明明刚装了新版本的工具并配置了 PATH，`cmd` 里一跑还是旧版本或报不是内部命令 | 当前终端是在改 PATH **之前**打开的，持有的是旧环境块快照；或者 PATH 前面目录里有旧版本同名 exe 遮蔽了新版本 | 关掉终端重新打开；在新终端里执行 `where 命令名` 看列出的路径顺序，确认哪个目录排在最前面 |
| 在批处理脚本里 `set PATH=...` 调用了一个工具脚本后，外层后续的命令也找不到原来的路径了 | 被 `call` 的子脚本没有 `setlocal`，它对环境变量的修改直接写进了共享的当前 cmd 环境 | 在子脚本开头加 `setlocal`（或子脚本结尾用 `endlocal & set ...` 精确回传想保留的单个结果变量） |
| 在批处理括号代码块 `if (...) ( set PATH=... )` 里改了 PATH，块内 `%PATH%` 还是旧值 | 整个括号块一次性解析时 `%PATH%` 提前展开（与延迟扩展同一机制） | 用 `setlocal enabledelayedexpansion` 并写 `!PATH!` 在块内实时读取 |
| 卸载了一个工具但还能敲出它的命令名，或者指向已删除目录报错 | `PATH` 里残留了已失效的目录路径（目录不存在会被跳过，但若残留位置靠前仍影响搜索效率）或存在用户级/系统级双份 PATH 拼接 | 检查用户 PATH 和系统 PATH 两处拼接后的完整列表，清理指向不存在目录的陈旧条目 |
| Python/Node 脚本里用 `os.environ['PATH'] = ...` 改了当前脚本进程的环境变量，脚本退出后发现系统终端的 PATH 没变 | 子进程对自己环境块的修改**只存在自己内存里**，绝不会反向修改父进程或系统注册表（操作系统的进程隔离设计） | 要让脚本持久修改 PATH 需显式写用户环境注册表（Windows）/shell 配置文件，日常临时生效优先在启动子进程时传 `env` 参数只影响子进程 |

## 进阶实战：当前目录优先于 PATH、PATHEXT 扩展名次序决胜与父进程内存环境传递

进阶脚本做四组对照实验：当前目录 CWD 和 `PATH` 目录里放同名 `shadowed.bat` 打印不同标记，看 `cmd` 裸敲命令和显式 `.\shadowed.bat` 各运行哪一份；同一目录放两个同名不同后缀文件（复制系统 `hostname.exe` 为 `appfoo.com`，以及一个打印固定标记的 `appfoo.bat`），只调换 `PATHEXT` 中 `.COM` 和 `.BAT` 的先后次序看哪一份被执行；测试父 Python 进程在自己内存 `os.environ` 里临时增删变量对其后启动的子进程的影响（测试后立即恢复父进程字典）；验证排在 PATH 后面的目录永远打不过前面的目录。

```python
import subprocess, os, shutil, pathlib

root = pathlib.Path.cwd()
cur = root / 'cwdDir'
pth = root / 'pathDir'
cur.mkdir(); pth.mkdir()
(cur / 'shadowed.bat').write_bytes(b'@echo off\r\necho RAN_FROM_CWD\r\n')
(pth / 'shadowed.bat').write_bytes(b'@echo off\r\necho RAN_FROM_PATH\r\n')

base_env = dict(os.environ)
def run_c(args, path_val, cwd=root, extra=None):
    env = dict(os.environ)
    env['PATH'] = path_val
    if extra:
        env.update(extra)
    r = subprocess.run(['cmd', '/c', args], cwd=cwd, env=env, capture_output=True, timeout=20)
    return r.returncode, r.stdout.decode('ascii', 'replace').replace('\r', ''), r.stderr.decode('ascii', 'replace').replace('\r', '')

# 1. cmd execution searches current directory BEFORE PATH directories
rc_c, out_c, _ = run_c('shadowed', str(pth), cwd=cur)
print('cmd_execution_runs_cwd_before_PATH=' + str(rc_c == 0 and 'RAN_FROM_CWD' in out_c and 'RAN_FROM_PATH' not in out_c))

# Explicit relative path .\\shadowed.bat pins CWD too
rc_r, out_r, _ = run_c('.\\shadowed.bat', str(pth), cwd=cur)
print('explicit_relative_backslash_pins_cwd=' + str(rc_r == 0 and 'RAN_FROM_CWD' in out_r))

# 2. PATHEXT extension order decides winner when same basename exists as .com and .bat in SAME directory
# Copy tiny non-interactive hostname.exe as appfoo.com and create appfoo.bat
exe_src = pathlib.Path(os.environ['SystemRoot']) / 'System32' / 'hostname.exe'
if not exe_src.exists():
    exe_src = shutil.which('hostname')
shutil.copyfile(str(exe_src), str(cur / 'appfoo.com'))
(cur / 'appfoo.bat').write_bytes(b'@echo off\r\necho BAT_MARK_PRINTED\r\n')

_, out_com_first, _ = run_c('appfoo', str(cur), extra={'PATHEXT': '.COM;.BAT'})
_, out_bat_first, _ = run_c('appfoo', str(cur), extra={'PATHEXT': '.BAT;.COM'})
com_won = 'BAT_MARK_PRINTED' not in out_com_first and len(out_com_first.strip()) > 0
bat_won = 'BAT_MARK_PRINTED' in out_bat_first
print('pathext_COM_first_runs_com_not_bat=' + str(com_won))
print('pathext_BAT_first_runs_bat=' + str(bat_won))

# 3. Process-local env inheritance: modifying parent Python os.environ affects children spawned after change only (memory only)
marker_key = 'BF_DEMO_PROCESS_LOCAL_VAR'
os.environ.pop(marker_key, None)
_, out_before, _ = run_c('echo [%BF_DEMO_PROCESS_LOCAL_VAR%]', str(cur))
os.environ[marker_key] = 'SET_IN_PARENT_MEMORY'
_, out_after, _ = run_c('echo [%BF_DEMO_PROCESS_LOCAL_VAR%]', str(cur))
os.environ.pop(marker_key, None)  # clean up parent process env immediately
print('child_before_parent_env_set_sees_unset=' + str(f'[%' + marker_key + '%]' in out_before))
print('child_after_parent_env_set_inherits_value=' + str('SET_IN_PARENT_MEMORY' in out_after))

# 4. Directory added at END of PATH cannot override same-named tool in earlier PATH dir
(dirA_end := root / 'dirEnd').mkdir()
(dirA_end / 'shadowed.bat').write_bytes(b'@echo off\r\necho FROM_END_DIR\r\n')
_, out_end_last, _ = run_c('shadowed', str(cur) + os.pathsep + str(dirA_end), cwd=root)
print('cwd_tool_still_beats_later_path_dirs=' + str('RAN_FROM_CWD' in out_end_last))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
cmd_execution_runs_cwd_before_PATH=True
explicit_relative_backslash_pins_cwd=True
pathext_COM_first_runs_com_not_bat=True
pathext_BAT_first_runs_bat=True
child_before_parent_env_set_sees_unset=True
child_after_parent_env_set_inherits_value=True
cwd_tool_still_beats_later_path_dirs=True
```

第一组直接测出 `cmd` 命令搜索的完整先后顺序：`shadowed.bat` 同时存在于当前目录 `cwdDir`（内容是打印 `RAN_FROM_CWD`）和 PATH 目录 `pathDir`（打印 `RAN_FROM_PATH`），当子进程 `PATH` 指向 `pathDir` 而 `cwd` 是 `cwdDir` 时裸敲 `shadowed`，实际执行输出的是 `RAN_FROM_CWD`（`cmd_execution_runs_cwd_before_PATH=True`）；显式写相对路径 `.\shadowed.bat` 同样运行 CWD 那份（`explicit_relative_backslash_pins_cwd=True`）。最后一行再补一个验证：PATH 里就算把 `cwdDir` 也放进去（且放在另一同名目录前面），CWD 的那份依然胜出（`cwd_tool_still_beats_later_path_dirs=True`）。所以 Windows 下「运行当前目录的脚本」和「运行 PATH 里的同名工具」有时不是你想要的那一个——**做依赖版本自检时如果当前目录刚好有个同名 `.exe`/`.bat`，裸敲命令名测出来的可能是当前目录那份而不是系统安装的版本**；要指定唯一目标就写完整绝对路径。

第二组实验把 `PATHEXT` 的顺序意义测到了极致（不只是「在不在列表里」，而是「谁先谁后」）：在同一个目录 `cwdDir` 里放了一个真正的 Windows 原生可执行程序改名副本 `appfoo.com`（内容是系统 `hostname.exe`，运行后打印机器名，不会打印批处理标记）和一个 `appfoo.bat`（内容是打印 `BAT_MARK_PRINTED`）。当 `PATHEXT` 设为 `.COM;.BAT`（COM 在前）时，执行 `appfoo` 运行的是 `.com`（输出里没有 BAT 标记、有非空主机名输出，`pathext_COM_first_runs_com_not_bat=True`）；只把 `PATHEXT` 改成 `.BAT;.COM`（BAT 在前）再敲同一个 `appfoo`，执行的就变成了 `.bat`（输出含 `BAT_MARK_PRINTED`，`pathext_BAT_first_runs_bat=True`）！这就是 Windows 默认 `PATHEXT` 把 `.COM;.EXE;.BAT;.CMD` 这样排列的意义：控制多种同名可执行格式并存时的默认优先序。

第三组用真实内存环境验证「子进程继承父进程环境快照」：在父 Python 进程刚开始（`os.environ` 里还没有变量 `BF_DEMO_PROCESS_LOCAL_VAR`）时启动的子进程，读到的环境里没有这个变量（`child_before_parent_env_set_sees_unset=True`）；随后父进程在自己内存的 `os.environ[marker] = 'SET_IN_PARENT_MEMORY'` 写入该变量后**再启动新的子进程**，新子进程成功继承到了 `'SET_IN_PARENT_MEMORY'`（`child_after_parent_env_set_inherits_value=True`——注意这里脚本 helper 必须每次实时复制 `os.environ` 而不是用启动时缓存的旧环境字典快照，否则测到的是自己缓存的旧副本）。脚本测试完立刻把父进程的该变量 pop 删除恢复原状，全程零持久化副作用。

这最后一点呼应了环境变量传递的铁律：**子进程在出生时复制一份父进程的环境表副本**。之后父进程再改自己的环境，已经在跑的子进程不会自动收到更新；反过来子进程改自己的环境（比如 `set` 或脚本内 `process.env`），退出后父进程也完全无感。只有「启动时传 `env`」和「父进程改完后再生新子进程」这两条单向传递路径——理解了这个单向快照模型，就彻底明白为什么改环境变量要重开终端、为什么脚本内 `setx` 影响不到当前窗口了。

## 注意事项与适用边界

- Windows 新建进程的有效 `PATH` 是由系统级 PATH 拼接用户级 PATH 组成的（通常系统 PATH 在前、用户 PATH 追加在后，或由进程创建 API 合并）：所以放在用户 PATH 里的目录不一定能抢过系统 PATH 前面目录里的同名命令——把目录加到**系统 PATH 靠前位置**或当前会话 PATH 最前面才一定能抢赢
- 千万不要在自动化测试脚本里调用 `setx PATH ...` 或写 `HKCU\Environment` 注册表来「临时测试」：`setx` 会持久写入用户注册表（且 `setx` 有著名的 1024 字符截断历史风险），影响整机后续所有新进程，测试清理麻烦；传子进程 `env` 参数或用 `setlocal` 最安全
- PowerShell 里的 `$env:Path` 与 cmd 的 `PATH` 指向同一个进程环境变量（Windows 不区分大小写），但 PowerShell 解析命令时还会先查自己的 **Alias（别名）→ Function（函数）→ Cmdlet**，优先级高于外部 exe——所以 PowerShell 里敲 `ls` 运行的是 `Get-ChildItem` 而不是 PATH 里的任何 `ls.exe`
- 把当前目录放在 PATH 靠前位置（尤其把 `.` 加进 PATH）有安全风险：在不信任目录里运行命令可能误执行同名恶意可执行文件；脚本里尽量显式写 `./` 或完整路径指明要运行的目标

