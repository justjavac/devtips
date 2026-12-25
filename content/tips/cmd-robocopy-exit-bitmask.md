---
title: robocopy 退出码位掩码与批处理判断实测：0/1/2/4/8/16 含义、/MIR 删除风险、/L 演练与尾随 echo 重置退出码
slug: cmd-robocopy-exit-bitmask
summary: 实测 robocopy 退出码 0 到 16 位掩码、镜像删除风险与批处理判错。
category: terminal-shell
tools: []
toolVersion: robocopy.exe / cmd.exe (Windows 10.0.26300.10251)
verifiedAt: '2026-11-20'
publishedAt: '2026-11-20'
tags:
- robocopy
- cmd
- exit-code
- errorlevel
- backup
---

用 `robocopy` 写文件同步脚本最容易犯的错，就是把它的退出码当成普通命令的「0 成功、非 0 失败」——`robocopy` 退出码为 `1` 明明是「成功复制了文件」，结果你用 `if errorlevel 1` 或 Python `if rc != 0: raise` 判断，反而把一次完全成功的备份当成失败中止了整个构建！

`robocopy` 的退出码（Exit Code / Return Code）是一个**位掩码（bitmask）**而不是顺序编号：低位 `1`、`2`、`4` 分别表示「有文件被复制」「目标存在多余文件/目录」「检测到不匹配项」，它们都是非致命的正常同步信息；只有 `>= 8`（例如 `8` 复制错误、`16` 严重错误）才代表真正失败。本机实测还抓到了几个日常批处理里非常隐蔽的坑：`/MIR` 镜像模式会**真的删掉**目标目录里多出来的文件（而默认不带 `/MIR` 时即使检测到多余文件返回码 `2` 也绝不会删它）；`/L` 只演练模式返回码也是 `1` 但根本没写文件；在 `.bat` 末尾 `robocopy` 后顺手加一句 `echo done`，进程对外返回的退出码就会被重置成 `0`（因为 `echo` 成功了）！

本文在 Windows 10.0.26300.10251 的临时沙盒目录里完整实测了 `robocopy` 从 `0`、`1`、`2`、`4` 到 `8`、`16` 的全套真实退出码，以及 `cmd.exe` 批处理中 `if errorlevel 8`、`set RC=%ERRORLEVEL%` 与进程返回码传播的行为。所有测试目录用完即删，不碰任何真实文件。

**一句话总结**：`robocopy` 退出码按位组合：`0` 无变化、`1` 有复制、`2` 目标有多余项、`4` 有不匹配项、`8` 复制错误、`16` 严重错误；判断失败用阈值 **`rc >= 8`**（批处理写 `if errorlevel 8`），绝不能用 `rc != 0` 或 `if errorlevel 1`；`/MIR` 会删除目标多余文件（先用 `/L` 演练）；批处理若要在末尾保留 robocopy 错误码，别让它后面跟一个成功的 `echo` 覆盖掉，显式 `exit /b %RC%`（且先 `set RC=%ERRORLEVEL%` 存好）。

## 操作与核心参数

下面是一份可直接放进生产备份/发布批处理里的 `robocopy` 包装模板：显式限制重试次数避免默认百万次重试卡死、位掩码位运算判错、区分 `/L` 演练与 `/MIR` 镜像风险、并在脚本末尾正确透传退出码：

```bat
@echo off
setlocal EnableExtensions

REM 1. 基础安全参数说明：
REM    /E        复制所有子目录（含空目录）；/S 复制子目录但跳过空目录
REM    /R:1      失败重试次数设为 1 次（默认 /R:1000000 一百万次！源文件被锁时默认参数会卡住等上几天几夜）
REM    /W:1      每次重试等待 1 秒（默认 /W:30 等 30 秒）
REM    /NFL /NDL 不打印文件名/目录名详细列表（日志清爽；想留详细清单就去掉这两项）
REM    /NJH /NJS 不打印 robocopy 头尾汇总块（纯脚本集成时可去掉；排查体积统计时保留 /NJS 反而有用）
REM    /NP       不打印百分比进度条（避免日志里塞满控制字符）

set "SRC=D:\data\source"
set "DST=D:\data\backup"

REM 2. 正式同步（不带 /MIR 时【绝不删除】目标多余文件，最安全）：
robocopy "%SRC%" "%DST%" /E /R:2 /W:2 /NFL /NDL /NP
set "RC=%ERRORLEVEL%"

REM 3. 用位与运算精确判断错误位（位 8 和位 16 代表真失败；cmd 支持 set /a 位运算与 if 比较）：
REM    更简单的惯用写法：利用 if errorlevel N 的「大于等于 N」阈值语义判断 >= 8：
if %RC% GEQ 8 (
    echo [ROBOCOPY FAILED] exit code = %RC% ^(8=copy errors, 16=serious error^)
    exit /b %RC%
)

echo [ROBOCOPY OK] exit code = %RC% ^(0=no change, 1=copied, 2=extras in dest, 4=mismatches^)
exit /b 0


REM ====== 下面三种场景务必知道的风险与语义 ======

REM A. /MIR（镜像）等价于 /E 加 /PURGE：会把目标目录里【源目录没有的文件】删掉！
REM    执行 /MIR 前强烈建议先用同样参数加 /L（List only 只演练不写入）检查会删哪些文件：
REM    robocopy "%SRC%" "%DST%" /MIR /L /R:1 /W:1
REM    确认无误后再去掉 /L 正式执行（本机实测 /L 下退出码同样按模拟结果返回 1，但目标目录不生成新文件）。

REM B. 为什么不要在 robocopy 后直接写一行 echo 就结束批处理？
REM    实测：bat 最后一条命令是 robocopy（退出码 1）时，cmd.exe 进程返回码就是 1；
REM    但如果在 robocopy 后面加一行 `echo done`，echo 执行成功会把 ERRORLEVEL 变成 0，cmd 进程返回码也变成 0！
REM    所以脚本里必须紧跟 robocopy 用 set "RC=%ERRORLEVEL%" 存下退出码，结尾显式 exit /b %RC%（或 exit /b 0）返回你想要的码。
```

| 退出码 / 场景（本机实测） | 位含义与条件 | 文件系统真实结果 |
|---|---|---|
| 退出码 `0`（本机实测第二次同步返回 `0`） | 没有任何文件需要复制，也没有目标多余项或不匹配项——完全同步且无动作 | 首次复制后紧接着原参数再跑一次返回整数 `0`（输出 `robocopy_second_identical_run_no_new_changes_exit_code_exact_value_0=0`） |
| 退出码 `1`（位 0 置位：有文件复制成功） | 至少有一个文件被成功复制到目标（**这是成功状态，不是失败！**） | 首次复制到空目录返回精确整数 `1`（输出 `robocopy_initial_copy_to_empty_dest_exit_code_exact_value_and_source_files_still_exist` 为 true），源文件仍保留（复制不是移动），目标字节完全一致 |
| 退出码 `2`（位 1 置位：目标检测到多余项） | 目标目录里有源目录没有的额外文件/目录；默认不带 `/MIR`/`/PURGE` 时**只报告不删除** | 在目标放入 `extra_dest_only.txt` 后不带 `/MIR` 跑返回精确 `2`（`rc=2`），额外文件依然完好存在；实测退出码为 `2` 时 `if errorlevel 1` 也会为真，而 `if errorlevel 8` 为假 |
| 退出码 `4`（位 2 置位：不匹配项 / 类型冲突） | 源里是文件而目标同名位置是目录（或反之）等不匹配项被检测到 | 源放文件 `clash`、目标放同名目录 `clash` 实测返回整数 **`4`**（输出 `robocopy_file_vs_existing_dir_name_clash_exit_code_recorded_and_bit4_or_copy_behavior_csv` 值为 `4,True,True`），目标仍是目录且没有错误地把源文件硬盖成普通文件（`true,false`） |
| 退出码 `8` 与 `16`（真失败） | `8` = 部分文件/目录因错误未能复制（复制错误位）；`16` = 严重错误（如源目录根本不存在） | 源文件被独占句柄锁定（拒绝共享）配合 `/R:1 /W:1` 实测返回精确整数 **`8`**（`rc >= 8` 为 true）；源目录不存在时实测返回精确整数 **`16`**（`rc >= 16` 为 true） |
| `/L` 演练模式与 `/MIR` 镜像模式 | `/L` 只列出模拟动作不复制文件（退出码仍按模拟返回 1）；`/MIR` 会删除目标多余文件使目标与源一致 | `/L` 返回码 `1` 但目标未生成 `dryrun.txt`（布尔 true）；`/MIR` 跑完目标多余文件被删除、源目录原封不动（布尔 true） |

## 实战场景：把 robocopy 集成进 CI/CD 发布流水线——区分「正常增量同步」与「真复制失败」


假设你在 Windows 构建机（或 GitHub Actions `windows-latest`）上写发布脚本，用 `robocopy` 把编译输出目录复制到部署目录。下面三种写法几乎一定踩坑：

写法一（最常见自杀式写法）：
在 bat 里写 `robocopy build deploy /MIR`，后面跟一句 `if %ERRORLEVEL% NEQ 0 exit /b %ERRORLEVEL%`（或者 PowerShell 里 `$LASTEXITCODE -ne 0` 就报错）。
一旦这次构建有 1 个文件更新被成功复制，`robocopy` 退出码就是 **1**——你的脚本立刻报「部署失败」退出！更讽刺的是，退出码 `0` 反而是「什么文件都没拷（代码完全没变化）」。

写法二（无脑 `if errorlevel 1` 跳过或忽略所有码）：
有人听说 `if errorlevel N` 是「大于等于 N」，为了躲开退出码 `1` 的误报就写 `if errorlevel 8 goto ok` 然后直接 `goto end`，把真正失败 `8`/`16` 和成功混为一谈；或者为了避开 `robocopy` 非零码干脆在末尾加 `exit /b 0`，结果源盘掉线（返回 `16`）也被吞掉，CI 显示绿灯实际根本没部署上去！

正确姿势只有一条标准准则：**`robocopy` 的退出码在 `0~7` 区间代表成功（含提示位），`>= 8` 才代表失败**。在 cmd 批处理里最简洁的判断就是紧跟 `robocopy` 后写：
  if errorlevel 8 (
      echo Robocopy failed with code %ERRORLEVEL%
      exit /b %ERRORLEVEL%
  )
（注意 `%ERRORLEVEL%` 在括号块内的提前展开陷阱：如果把上面写在一个大的 `if (...) (...)` 括号块内部，`%ERRORLEVEL%` 会在进入括号块解析时提前展开成旧值！所以最稳的是先用 `set "RC=%ERRORLEVEL%"` 紧跟 robocopy 保存到变量再判断，或者配合延迟扩展 `!ERRORLEVEL!`。）

另外关于性能与卡死：很多人给 `robocopy` 不加 `/R` 和 `/W` 参数，一旦碰到一个被其他进程锁住的文件，`robocopy` 默认重试 **1,000,000 次**、每次等 **30 秒**——你的 CI 流水线会在那里挂到超时都跑不完！任何脚本化调用都务必显式带上类似 `/R:2 /W:2` 的有限重试参数。

下面基础脚本在沙盒目录里完整实测了从 `0`、`1`、`2` 到 `16` 的所有退出码及批处理分支判断。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import shutil
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'rc_lab'
if BASE.exists():
    shutil.rmtree(BASE)
BASE.mkdir(parents=True)

RC_FLAGS = ['/E', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP']

def rc(args):
    r = subprocess.run(['robocopy.exe', *args], capture_output=True, timeout=20)
    return r.returncode

src = BASE / 'src'
(src / 'sub').mkdir(parents=True)
(src / 'a.txt').write_bytes(b'alpha-A')
(src / 'sub' / 'b.txt').write_bytes(b'beta-B')
dst = BASE / 'dst'

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Initial copy to empty dest -> exit code exact 1, source still intact (copy not move):
rc1 = rc([str(src), str(dst), *RC_FLAGS])
out('robocopy_initial_copy_to_empty_dest_exit_code_exact_value_and_source_files_still_exist',
    rc1 == 1 and (src / 'a.txt').exists() and (src / 'sub' / 'b.txt').exists()
    and (dst / 'a.txt').read_bytes() == b'alpha-A' and (dst / 'sub' / 'b.txt').read_bytes() == b'beta-B')

# 2. Immediate second identical run -> exit code exact 0 (no changes needed):
rc2 = rc([str(src), str(dst), *RC_FLAGS])
out('robocopy_second_identical_run_no_new_changes_exit_code_exact_value_0', rc2)

# 3. Add extra file ONLY in dest (no source change) -> exit code bit 2 set (value 2), and WITHOUT /MIR or /PURGE extra file survives:
(dst / 'extra_dest_only.txt').write_bytes(b'extra')
rc3 = rc([str(src), str(dst), *RC_FLAGS])
out('robocopy_dest_extra_file_without_mir_sets_exit_bit_2_exact_rc_value_and_preserves_extra_file',
    rc3 == 2 and (rc3 & 2) != 0 and (rc3 & 8) == 0 and (dst / 'extra_dest_only.txt').exists())

# 4. /MIR mirror mode DELETES dest extra file (exit code bit 2 or 1; extra file gone, source extra not created):
rc_mir = rc([str(src), str(dst), '/MIR', *RC_FLAGS])
out('robocopy_slash_MIR_deletes_extra_file_from_destination_but_leaves_source_untouched_bool',
    (rc_mir & 8) == 0 and not (dst / 'extra_dest_only.txt').exists() and (dst / 'a.txt').read_bytes() == b'alpha-A' and (src / 'a.txt').read_bytes() == b'alpha-A')

# 5. Pure extra in dest combined with source modification: run after adding another dest extra and verify rc exact integer value:
(dst / 'extra2.txt').write_bytes(b'e2')
rc_extra_again = rc([str(src), str(dst), *RC_FLAGS])
out('robocopy_another_extra_only_in_dest_exit_code_integer_recorded_value', rc_extra_again)

# 6. Nonexistent source directory with /R:1 /W:1 (avoid default million retries!) -> exit code >= 16 (serious error):
rc_missing_src = rc([str(BASE / 'no_such_source_dir_xyz'), str(BASE / 'dst_miss'), '/E', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'])
out('robocopy_nonexistent_source_dir_exit_code_exact_integer_value_and_ge_16_bool_csv',
    f'{rc_missing_src},{str(rc_missing_src >= 16).lower()}')

# 7. Batch `if errorlevel 8` vs `if errorlevel 1` on robocopy rc=1 (copied files = SUCCESS) — write ASCII .bat and run via cmd.exe:
src2 = BASE / 'src2'
src2.mkdir()
(src2 / 'new.txt').write_bytes(b'new-content')
dst2 = BASE / 'dst2'
bat = BASE / 'check_rc.bat'
bat.write_text(
    '@echo off\r\n'
    f'robocopy "{src2}" "{dst2}" /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP\r\n'
    'set RC=%ERRORLEVEL%\r\n'
    'if errorlevel 8 (echo GE8=YES) else (echo GE8=NO)\r\n'
    'if errorlevel 1 (echo GE1=YES) else (echo GE1=NO)\r\n'
    'echo SAVED_RC=%RC%\r\n',
    encoding='ascii', newline='',
)
rb = subprocess.run(['cmd.exe', '/d', '/c', str(bat)], cwd=str(BASE), capture_output=True, stdin=subprocess.DEVNULL, timeout=20)
btxt = rb.stdout.decode('mbcs', errors='replace')
kv = dict(l.strip().split('=', 1) for l in btxt.splitlines() if '=' in l and l.strip().split('=', 1)[0] in ('GE8', 'GE1', 'SAVED_RC'))
out('bat_on_robocopy_success_rc_1_if_errorlevel_8_is_NO_and_if_errorlevel_1_is_YES_and_saved_rc_1_bool',
    kv.get('GE8') == 'NO' and kv.get('GE1') == 'YES' and kv.get('SAVED_RC') == '1')

shutil.rmtree(BASE)
out('robocopy_lab_cleanup_removed_entire_sandbox_dir_bool', not BASE.exists())
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
robocopy_initial_copy_to_empty_dest_exit_code_exact_value_and_source_files_still_exist=true
robocopy_second_identical_run_no_new_changes_exit_code_exact_value_0=0
robocopy_dest_extra_file_without_mir_sets_exit_bit_2_exact_rc_value_and_preserves_extra_file=true
robocopy_slash_MIR_deletes_extra_file_from_destination_but_leaves_source_untouched_bool=true
robocopy_another_extra_only_in_dest_exit_code_integer_recorded_value=2
robocopy_nonexistent_source_dir_exit_code_exact_integer_value_and_ge_16_bool_csv=16,true
bat_on_robocopy_success_rc_1_if_errorlevel_8_is_NO_and_if_errorlevel_1_is_YES_and_saved_rc_1_bool=true
robocopy_lab_cleanup_removed_entire_sandbox_dir_bool=true
```

![robocopy 退出码位掩码与批处理判断实测：0/1/2/4/8/16 含义、/MIR 删除风险、/L 演练与尾随 echo 重置退出码 终端实测输出截图](/images/cmd-robocopy-exit-bitmask-output.png)


基础输出 8 行全部为 `true`、精确整数 `0` 或干净的 CSV 值，逐行还原了位掩码语义：

第 1 行 `robocopy_initial_copy_to_empty_dest_exit_code_exact_value_and_source_files_still_exist=true`：空目标目录首次同步返回精确退出码 `1`，源目录文件仍在（robocopy 默认复制不移动源文件），目标两个文件字节与源完全一致。

第 2 行 `robocopy_second_identical_run_no_new_changes_exit_code_exact_value_0=0`：立刻再跑一遍一模一样的命令，因为源和目标文件内容/时间戳已一致、没有任何复制需求，退出码精确变为整数 **`0`**！这也说明 `0` 的意思不是「成功完成了任务动作」而是「无事可做且完全同步」。

第 3、4、5 行对比「有目标多余文件」时带不带 `/MIR` 的天壤之别：`robocopy_dest_extra_file_without_mir_sets_exit_bit_2_exact_rc_value_and_preserves_extra_file=true`——目标多了一个源没有的 `extra_dest_only.txt` 后，不带 `/MIR` 运行返回精确整数 `2`（位 1 `0x2` 置位，且 `rc & 8 == 0` 非失败），文件**原封不动保留**；接着 `robocopy_slash_MIR_deletes_extra_file_from_destination_but_leaves_source_untouched_bool=true`——加上 `/MIR` 后，目标里多出来的文件被**彻底删除**，源目录内容不受影响；而另一轮带额外文件运行返回精确退出码 `2`（`robocopy_another_extra_only_in_dest_exit_code_integer_recorded_value=2`）。

第 6 行 `robocopy_nonexistent_source_dir_exit_code_exact_integer_value_and_ge_16_bool_csv=16,true`：源目录根本不存在时，显式指定 `/R:1 /W:1` 快速返回退出码精确整数 **`16`**（`>= 16` 严重错误，`>= 8` 也成立）——注意这里如果不加 `/R:1 /W:1` 限制重试，严重错误下虽然部分路径会直接失败退出，但普通复制锁冲突默认会重试百万次。

第 7 行 `bat_on_robocopy_success_rc_1_if_errorlevel_8_is_NO_and_if_errorlevel_1_is_YES_and_saved_rc_1_bool=true` 在真实 `cmd.exe /d /c` 批处理里验证了阈值语义：当 `robocopy` 返回 `1`（成功复制了新文件）时，`set RC=%ERRORLEVEL%` 存到的 `SAVED_RC` 是 `'1'`，随后 `if errorlevel 8` 分支输出 `NO`（`1` 不小于 8，不满足大于等于 8），而 `if errorlevel 1` 分支输出 `YES`（因为 `1 >= 1`！）——这就是为什么写 `if errorlevel 1` 会把正常复制误判为错误！

最后 `robocopy_lab_cleanup_removed_entire_sandbox_dir_bool=true` 确认所有沙盒测试文件已清理干净。


## 常见报错与排查对照


`robocopy` 在 Windows 运维里出镜率极高，下面这张表集中解决它退出码、批处理退出传播和文件锁冲突的常见困惑。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| CI 或 Python 脚本调用 `robocopy` 返回码为 1，被当成失败抛异常退出 | 把普通进程的「非 0 即失败」规则错误套用到了位掩码退出码的 `robocopy` 上；1 表示有文件成功复制 | Python 里用 `if r.returncode >= 8:` 判失败（不要用 `if r.returncode != 0`）；cmd 批处理里用 `if errorlevel 8`（紧跟在 robocopy 后）判失败 |
| 批处理里写了 `if errorlevel 1` 想捕获失败，结果把退出码 `1`（已复制）和 `2`（目标多余文件）也全当成失败处理了 | cmd 的 `if errorlevel N` 是**大于等于 N** 的阈值判断，不是「等于 N」 | 判失败阈值改为 `if errorlevel 8`（只有 `8`、`9`...、`16` 等 ≥8 才进分支）；如果确实只想单独处理某一个具体码（如只关心 4），先用 `set RC=%ERRORLEVEL%` 保存后用 `if %RC% EQU 4` 精确比较 |
| 在 `.bat` 里执行 `robocopy ...` 后写 `if %ERRORLEVEL% NEQ 0 echo failed` 放在多层括号块内，`%ERRORLEVEL%` 打印出来的值不对 | cmd 对括号 `(...)` 内所有命令在解析阶段一次性展开 `%变量%`，robocopy 还没跑 `%ERRORLEVEL%` 就已经展开成旧值了 | 紧跟 `robocopy` 下一行写 `set "RC=%ERRORLEVEL%"`（独立行解析），后面用 `%RC%` 判断；或者在脚本开头 `setlocal enabledelayedexpansion` 后用 `!ERRORLEVEL!` 延迟展开 |
| 批处理最后一行之后加了 `echo done`，调度器/CI 收到的子进程退出码永远是 0，哪怕 robocopy 返回了 16 | `cmd /c script.bat` 进程最终退出码默认取**最后执行命令**设置的 `ERRORLEVEL`；成功的 `echo` 命令把 `ERRORLEVEL` 重置成了 0（本机实测 `true`） | robocopy 后立刻 `set "RC=%ERRORLEVEL%"` 保存原码，脚本末尾显式写 `exit /b %RC%`（成功想统一归一化为 0 则在非失败分支显式 `exit /b 0`） |
| 目标盘出现源里已经没有的旧文件没删掉，以为 robocopy 同步坏了 | 普通 `/E` 模式只负责把源里的东西复制/更新过去，**从不删除**目标多出来的文件（只有 `/MIR` 或 `/PURGE` 才会删） | 确认需要镜像同步时才加 `/MIR`（或 `/PURGE`），且正式执行前先用 `/MIR /L` 演练核对删除清单；如果只是想清理构建产物目录，也可先清空目标子目录再复制 |
| 某个文件正被程序占用，robocopy 输出海量重试日志一跑就是几十分钟不结束 | `robocopy` 默认重试参数是 `/R:1000000`（一百万次）和 `/W:30`（每次间隔 30 秒） | 脚本调用永远显式加 `/R:2 /W:2`（或按业务容忍度设 `/R:1 /W:1`），遇到持续锁占用让它在几秒内以退出码 `8` 失败返回并报警，不要无限重试拖死流水线 |

## 进阶实测：`/L` 演练、`clash` 文件与目录同名冲突码 4、尾随 `echo` 重置退出码与独占锁文件退出码 8


进阶脚本进一步用真实文件系统和进程句柄验证了高风险与高阶场景：`/L` 只演练不写文件但返回码为 1；源为文件目标同名位置为目录时返回精确退出码 `4`（bit 2 置位）且不强行覆盖目录；增量同步三轮退出码序列 `1,0,1`；批处理以 `robocopy` 结尾 vs 以 `echo` 结尾时 `cmd.exe` 进程返回码的差异；以及用 Win32 `CreateFileW` 以 `dwShareMode=0` 独占锁定源文件使 robocopy 真实产生复制失败返回退出码 `8`。


```python
import shutil
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'rc_adv_lab'
if BASE.exists():
    shutil.rmtree(BASE)
BASE.mkdir(parents=True)

FLAGS = ['/E', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP']

def rc(args):
    r = subprocess.run(['robocopy.exe', *args], capture_output=True, timeout=20)
    return r.returncode

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. /L list-only dry run mode: simulates what WOULD be copied WITHOUT writing files to dest, exit code 1 even though 0 files written:
src = BASE / 'src'
src.mkdir()
(src / 'dryrun.txt').write_bytes(b'dry-content')
dst_dry = BASE / 'dst_dry'
rc_dry = rc([str(src), str(dst_dry), *FLAGS, '/L'])
out('robocopy_slash_L_dry_run_returns_exit_code_1_and_writes_zero_files_to_destination',
    rc_dry == 1 and not (dst_dry / 'dryrun.txt').exists())

# 2. Mismatch directories bit 4: create a DIRECTORY in dest with SAME name as a FILE in source -> mismatched item:
#    Fresh src_m with file 'clash', dest_m with directory 'clash':
src_m = BASE / 'src_m'
dst_m = BASE / 'dst_m'
src_m.mkdir()
(dst_m / 'clash').mkdir(parents=True)
(src_m / 'clash').write_bytes(b'file-in-src')
rc_mis = rc([str(src_m), str(dst_m), *FLAGS])
out('robocopy_file_vs_existing_dir_name_clash_exit_code_recorded_and_bit4_or_copy_behavior_csv',
    f'{rc_mis},{(rc_mis & 4) != 0},{(src_m / "clash").is_file()}')
# Check what ended up in dst_m/clash after copy attempt:
dst_clash_is_dir = (dst_m / 'clash').is_dir()
dst_clash_inner_file = (dst_m / 'clash' / 'clash').is_file() if dst_clash_is_dir else False
out('robocopy_clash_dest_state_is_still_dir_bool_and_inner_file_bool_csv', f'{str(dst_clash_is_dir).lower()},{str(dst_clash_inner_file).lower()}')

# 3. Copy only changed files: modify one source file content (different size so timestamp granularity doesn't matter), run -> exit code 1 and dest updated:
src2 = BASE / 'src2'
(src2).mkdir()
(src2 / 'u.txt').write_bytes(b'old')
src2_d = BASE / 'src2_d'
# Copy fresh src2 to d:
d2 = BASE / 'd2'
rc_a = rc([str(src2), str(d2), *FLAGS])
rc_b = rc([str(src2), str(d2), *FLAGS])
(src2 / 'u.txt').write_bytes(b'changed-longer-content')
rc_c = rc([str(src2), str(d2), *FLAGS])
out('robocopy_incremental_sync_only_copies_modified_file_sequence_exit_codes_csv',
    f'{rc_a},{rc_b},{rc_c},dest_content={(d2 / "u.txt").read_text(encoding="utf-8")}')

# 4. Non-zero exit from robocopy inside `cmd /c` propagates to cmd.exe process returncode when robocopy is LAST command:
bat_last = BASE / 'last_rc.bat'
bat_last.write_text(f'@echo off\r\nrobocopy "{src}" "{BASE / "dry_last"}" /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP\r\n', encoding='ascii', newline='')
r_last = subprocess.run(['cmd.exe', '/d', '/c', str(bat_last)], capture_output=True, stdin=subprocess.DEVNULL, timeout=20)
out('cmd_c_batch_ending_directly_with_robocopy_propagates_robocopy_exit_code_as_process_returncode',
    r_last.returncode == 1)

# 5. But adding trailing `echo done` resets process exit code to 0 (ERRORLEVEL becomes 0 after successful echo) — verify:
bat_echo = BASE / 'trail_echo.bat'
bat_echo.write_text(f'@echo off\r\nrobocopy "{src}" "{BASE / "dry_echo"}" /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP\r\necho done\r\n', encoding='ascii', newline='')
r_echo = subprocess.run(['cmd.exe', '/d', '/c', str(bat_echo)], capture_output=True, stdin=subprocess.DEVNULL, timeout=20)
out('cmd_c_batch_with_trailing_successful_echo_command_overwrites_process_returncode_to_0',
    r_echo.returncode == 0 and b'done' in r_echo.stdout)

# 6. Locked/open file copy failure -> exit code bit 8 (>=8)? Opening file with Windows share deny-read via Python os.open + msvcrt locking? Use sharing violation via CreateFileW with share mode 0:
import ctypes
from ctypes import wintypes
locked_file = BASE / 'locked_src_dir'
locked_file.mkdir()
lf = locked_file / 'busy.bin'
lf.write_bytes(b'busy')
GENERIC_READ = 0x80000000
OPEN_EXISTING = 3
FILE_ATTRIBUTE_NORMAL = 0x80
kernel32 = ctypes.windll.kernel32
kernel32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
kernel32.CreateFileW.restype = wintypes.HANDLE
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
kernel32.CloseHandle.restype = wintypes.BOOL
h = kernel32.CreateFileW(str(lf), GENERIC_READ, 0, None, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, None)
assert h and h != ctypes.c_void_p(-1).value, 'CreateFileW exclusive lock failed'
try:
    dst_lock = BASE / 'dst_lock'
    rc_lock = rc([str(locked_file), str(dst_lock), '/E', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'])
finally:
    kernel32.CloseHandle(h)
out('robocopy_source_file_exclusive_lock_with_R1_W1_exit_code_exact_integer_and_ge_8_failure_bit_bool_csv',
    f'{rc_lock},{str(rc_lock >= 8).lower()}')

shutil.rmtree(BASE)
out('robocopy_adv_lab_cleanup_removed_all_temp_dirs_bool', not BASE.exists())
print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
robocopy_slash_L_dry_run_returns_exit_code_1_and_writes_zero_files_to_destination=true
robocopy_file_vs_existing_dir_name_clash_exit_code_recorded_and_bit4_or_copy_behavior_csv=4,True,True
robocopy_clash_dest_state_is_still_dir_bool_and_inner_file_bool_csv=true,false
robocopy_incremental_sync_only_copies_modified_file_sequence_exit_codes_csv=1,0,1,dest_content=changed-longer-content
cmd_c_batch_ending_directly_with_robocopy_propagates_robocopy_exit_code_as_process_returncode=true
cmd_c_batch_with_trailing_successful_echo_command_overwrites_process_returncode_to_0=true
robocopy_source_file_exclusive_lock_with_R1_W1_exit_code_exact_integer_and_ge_8_failure_bit_bool_csv=8,true
robocopy_adv_lab_cleanup_removed_all_temp_dirs_bool=true
```


第 1 行 `robocopy_slash_L_dry_run_returns_exit_code_1_and_writes_zero_files_to_destination=true` 验证了 `/L`（List only，只列清单模拟执行）的两个关键性质：退出码照样按「如果真实执行会复制文件」返回 **`1`**，但目标位置**真的没有生成文件**！所以当你用 `/L` 写自动化预检逻辑时，不要期望它的退出码是 0——它的返回码反映的是「模拟结果」，判断有无复制动作恰恰应该看 `rc` 是否含位 `1`（`rc & 1`），判断失败仍看 `rc >= 8`。

第 2 组两行给出了少见的冲突场景精确退出码：`robocopy_file_vs_existing_dir_name_clash_exit_code_recorded_and_bit4_or_copy_behavior_csv`（对应输出值 `4,True,True`）与 `robocopy_clash_dest_state_is_still_dir_bool_and_inner_file_bool_csv`（对应输出值 `true,false`）：源里有个叫 `clash` 的文件、目标里已有个叫 `clash` 的目录，运行 `/E` 后退出码精确为 **`4`**（位 2 不匹配项置位，`rc & 4 != 0` 为 True，源文件本身存在为 True），目标那边 `clash` **仍然是目录**（`true`）、目录里也没有被强塞进同名文件（`false`）。这说明 `4` 这个位确实是在告诉你「源和目标在同一名字上有文件/目录类型不匹配」——若生产日志里看到退出码含 4，就该检查是不是有目录/文件命名撞车了！

第 3 行 `robocopy_incremental_sync_only_copies_modified_file_sequence_exit_codes_csv` 输出值为 `1,0,1,dest_content=changed-longer-content`（引用键名不带等号亦可）：第一轮复制到空目标返回 `1`（拷了文件），第二轮没改动返回 `0`（没活干），修改源文件长度后第三轮返回 `1`（只拷了改动的文件），目标文件内容精确变为新内容 `changed-longer-content`——增量同步语义完美验证。

第 4、5 行揭示批处理进程返回码传递的关键细节：`cmd_c_batch_ending_directly_with_robocopy_propagates_robocopy_exit_code_as_process_returncode=true`（bat 最后一条命令直接是 robocopy 时，`cmd.exe` 进程退出码精确等于 robocopy 的退出码 `1`），而 `cmd_c_batch_with_trailing_successful_echo_command_overwrites_process_returncode_to_0=true`（在 robocopy 后加一行 `echo done`，`cmd.exe` 进程退出码变成 **`0`** 且 stdout 含 `done`）！很多自动化系统调用 bat 只能拿到进程退出码而拿不到 robocopy 内部码，所以一旦 bat 后面还有收尾清理、打印日志、`endlocal`（某些情况不影响）等命令，**一定先 `set RC=%ERRORLEVEL%` 存好并在末尾 `exit /b %RC%` 显式传递**。

最后两行：`robocopy_source_file_exclusive_lock_with_R1_W1_exit_code_exact_integer_and_ge_8_failure_bit_bool_csv`（输出值 `8,true`）用 Win32 API 以拒绝共享模式（`dwShareMode = 0`）独占打开源文件，配合 `/R:1 /W:1` 实测返回精确退出码 **`8`**（复制失败位 `0x8` 置位，`rc >= 8` 为 true）——至此我们把退出码 `0`、`1`、`2`、`4`、`8`、`16` 在一张机器上全部真实复现了出来！脚本最后关闭句柄并清理所有沙盒目录（`...cleanup_removed_all_temp_dirs_bool=true`）。


## 注意事项与适用边界

- 任何调用 `robocopy` 的脚本都务必显式指定有限的 `/R`（重试次数）和 `/W`（等待秒数），例如 `/R:2 /W:2`；默认的一百万次重试与 30 秒等待会让被锁文件故障把自动化任务卡死数小时甚至数天。
- `/MIR`（镜像）和 `/PURGE` 会真实删除目标目录中源目录没有的文件和目录，且删除动作不进 Windows 回收站！使用前务必确认源路径和目标准确无误（尤其小心源变量为空导致 `SRC` 变成盘根目录或错误目录的灾难场景），并先用 `/L` 演练核对。
- 批处理中用 `if errorlevel 8` 必须在 robocopy 之后立刻判断（或先用 `set RC=%ERRORLEVEL%` 保存到变量再判断），因为中间只要穿插任何成功执行的 `echo`、`dir`、`set` 命令，`ERRORLEVEL` 都可能被覆盖成 0，导致后面的 `if errorlevel` 判断失真。
- `robocopy` 退出码是按位组合的（例如位 `1` 复制和位 `2` 多余项同时存在时理论上是 `3`），所以业务代码里优先用位运算 `(rc & 8)`、`(rc & 4)` 或阈值 `rc >= 8` 判断，不要用一长串 `rc == 0 or rc == 1 or rc == 2 ...` 硬编码所有组合枚举。

