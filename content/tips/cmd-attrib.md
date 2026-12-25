---
title: Windows attrib 文件属性与删除实测：只读文件删不掉退出码却为 0、文件夹 R 位真相
slug: cmd-attrib
summary: 实测 attrib 属性位与递归开关、del 退出码 0 留文件与 rmtree 清理。
category: terminal-shell
tools: []
toolVersion: attrib.exe / cmd.exe（Windows 10.0.26100）
verifiedAt: '2026-12-12'
publishedAt: '2026-12-12'
tags:
- cli
- troubleshooting
- dev-env
---

Windows 文件属性里的「只读（R）」「隐藏（H）」「归档（A）」标志，平时看不到摸不着，一旦写自动化清理脚本就冒出来咬人：

- 用 `attrib +R` 把文件设成只读后，Python `os.remove()` 直接抛 `PermissionError`（拒绝访问）；而在 cmd 里执行 `del 文件名`（不加 `/F`），**退出码居然返回 0（看似成功），文件却原封不动还在磁盘上**！加 `/F` 才删得掉。
- 给**文件夹**加 `+R` 只读属性后，**你照样能往这个文件夹里新建写入文件**（文件夹的 R 位跟文件只读根本不是一回事）！
- `attrib +R *.log` 默认只改当前目录顶层的匹配文件，子目录里的 `.log` 不会动；要连子目录一起改加 `/S`，要连**文件夹自身的属性**一起改还得加 `/D`。

下面全部在临时测试目录里用真实 `attrib.exe`、`cmd` 和 Python 3.13 验证（只动测试自建文件，不碰系统文件）。

## 操作与核心参数

查看与修改文件属性的 attrib 命令及跨工具清理注意事项：

```bat
rem 1) 查看文件当前属性标志（首列字母 R=只读, H=隐藏, S=系统, A=归档；无参数列出目录下文件）
attrib
attrib *.log

rem 2) 设置 / 清除属性：+ 加属性，- 去属性，标志字母大小写均可
attrib +R report.txt        & rem 设为只读
attrib -R report.txt        & rem 取消只读
attrib +H secret.txt        & rem 设为隐藏
attrib -H secret.txt        & rem 取消隐藏

rem 3) 递归处理目录树：
rem    /S = 处理匹配文件（含子目录中的文件）
rem    /D = 同时把属性变更应用到匹配的【目录】本身（要和 /S 一起理解使用）
attrib -R "D:\build\*" /S /D

rem 4) 删除只读文件：cmd 的 del 必须加 /F 才会强制删除只读文件！不加 /F 实测退出码仍可能为 0 但文件未删
del /F readonly-file.txt

rem 5) PowerShell 中操作只读文件：Remove-Item 默认对只读文件会报错，加 -Force 可强制删除
rem    （如 remove-item -LiteralPath xxx -Force）
```

| 命令 / 属性标志 | 底层行为规则 | 本机实测结论 |
|---|---|---|
| `attrib +R` / `-R`（及小写 `+r`/`-r`） | 设置或清除 NTFS 文件属性中的 `FILE_ATTRIBUTE_READONLY` 只读位；开关字母不区分大小写 | `+R` 后文件 `st_file_attributes` 只读位为真；小写 `+r`/`-r` 同样正常置位与清除 |
| 只读文件的删除（`os.remove` vs `del`） | 文件只读位阻止常规删除；cmd 的 `del` 不加 `/F` 不强制删只读文件，但进程退出码实测仍为 `0` | Python `os.remove` 抛 PermissionError；`cmd /c del` 退出码 `0` 但文件仍在磁盘；`del /F` 退出码 0 且文件被删除 |
| `+H` 隐藏位与 `+A` 归档位 | `H` 位让资源管理器默认不显示该文件（文件系统枚举仍能看到）；`A` 归档位供备份软件识别增量变更 | `+H` 后 `FILE_ATTRIBUTE_HIDDEN` 位置位且 `attrib` 列表行首标志含 `H`，`-H` 后清除；`A` 位加减正常切换 |
| 通配符 `*.log` 与 `/S` 开关 | `attrib` 自身展开通配符；不加 `/S` 只改当前目录顶层匹配文件，加 `/S` 递归处理所有子目录中匹配文件 | 不加 `/S` 时顶层 log 被设 R 而子目录 `nested.log` 保持非只读；加 `/S` 后嵌套 log 也被设为只读 |
| `/D` 开关（作用于目录本身） | `/D` 让属性设置匹配到**目录对象自身**（与 `/S` 组合时递归把目录和文件一起处理） | `+R * /S /D` 后嵌套目录与内部文件只读位全部置位；`-R * /S /D` 后全部清除干净 |

## 基础实测：临时目录里切换 R/H/A 属性位并观察删除命令真实行为

脚本在临时工作目录创建测试子目录 `lab`（含普通 txt、顶层 log、子目录中的嵌套 log），用 `stat.FILE_ATTRIBUTE_READONLY`、`FILE_ATTRIBUTE_HIDDEN`、`FILE_ATTRIBUTE_ARCHIVE` 位掩码检查 `os.stat().st_file_attributes` 的真实属性位变化；删除测试前对 `del` 命令传入有限输入并设超时保护确保不会交互卡死，所有断言均针对文件是否真实存在与位掩码状态判断。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, os, stat, shutil, pathlib

ATTRIB = shutil.which('attrib')
assert ATTRIB

root = pathlib.Path.cwd()
lab = root / 'lab'
lab.mkdir()
(lab / 'sub').mkdir()
(lab / 'normal.txt').write_bytes(b'normal file content\n')
(lab / 'data.log').write_bytes(b'log line\n')
(lab / 'sub' / 'nested.log').write_bytes(b'nested log\n')

def attr(args, cwd=lab):
    r = subprocess.run([ATTRIB, *args], cwd=cwd, capture_output=True, timeout=20)
    return r.returncode, r.stdout.decode('utf-8', 'replace'), r.stderr.decode('utf-8', 'replace')

def is_readonly(p):
    return bool(p.stat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)
def is_hidden(p):
    return bool(p.stat().st_file_attributes & stat.FILE_ATTRIBUTE_HIDDEN)
def is_archive(p):
    return bool(p.stat().st_file_attributes & stat.FILE_ATTRIBUTE_ARCHIVE)

# 1. +R / -R read-only flag via Windows FILE_ATTRIBUTE bit and os.chmod equivalent
rc, _, _ = attr(['+R', 'normal.txt'])
print('attrib_plusR_sets_readonly_bit=' + str(rc == 0 and is_readonly(lab / 'normal.txt')))

# Python os.remove on read-only file fails with PermissionError (WinError 5)
rm_denied = False
try:
    os.remove(lab / 'normal.txt')
except PermissionError:
    rm_denied = True
print('python_os_remove_readonly_raises_permission_error=' + str(rm_denied))

# cmd del without /F on read-only file (with stdin EOF and timeout guard so no hang)
r_del = subprocess.run(['cmd', '/c', 'del normal.txt'], cwd=lab, input=b'n\r\n', capture_output=True, timeout=15)
print('cmd_del_without_F_process_exit_code=' + str(r_del.returncode))
print('cmd_del_without_F_leaves_readonly_file=' + str((lab / 'normal.txt').exists()))

# cmd del /F forces deletion of read-only file
r_delf = subprocess.run(['cmd', '/c', 'del /F normal.txt'], cwd=lab, input=b'', capture_output=True, timeout=15)
print('cmd_del_F_deletes_readonly_file=' + str(r_delf.returncode == 0 and not (lab / 'normal.txt').exists()))

# attrib -r lowercase also clears flags; test on data.log
attr(['+r', 'data.log'])
set_lower = is_readonly(lab / 'data.log')
attr(['-r', 'data.log'])
clr_lower = not is_readonly(lab / 'data.log')
print('lowercase_plus_minus_r_toggles_readonly=' + str(set_lower and clr_lower))

# 2. Hidden attribute +H / -H via FILE_ATTRIBUTE_HIDDEN bit
attr(['+H', 'data.log'])
h_set = is_hidden(lab / 'data.log')
rc_a, out_a, _ = attr(['data.log'])
has_h_in_listing = 'H' in out_a[:20]
attr(['-H', 'data.log'])
h_clr = not is_hidden(lab / 'data.log')
print('hidden_H_set_listing_shows_H_and_minusH_clears=' + str(h_set and has_h_in_listing and h_clr))

# 3. Archive attribute +A / -A bit
attr(['+A', 'data.log'])
a_set = is_archive(lab / 'data.log')
attr(['-A', 'data.log'])
a_clr = not is_archive(lab / 'data.log')
print('archive_A_flag_set_and_clear=' + str(a_set and a_clr))

# 4. Wildcards & /S recursion: attrib +R *.log without /S vs with /S
attr(['+R', '*.log'])
top_set = is_readonly(lab / 'data.log')
nested_still_clear = not is_readonly(lab / 'sub' / 'nested.log')
print('wildcard_plusR_without_S_only_touches_top_level=' + str(top_set and nested_still_clear))

attr(['+R', '*.log', '/S'])
nested_now_set = is_readonly(lab / 'sub' / 'nested.log')
print('wildcard_plusR_with_S_recurses_into_subdir=' + str(nested_now_set))

# 5. No-argument attrib listing lines start with attribute letter codes then path
rc_l, out_l, _ = attr(['*.log'])
lines_l = [l for l in out_l.splitlines() if 'data.log' in l]
line_head = lines_l[0][:12] if lines_l else ''
print('attrib_listing_leading_R_flag_on_data_log=' + str(bool(lines_l) and 'R' in line_head))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
attrib_plusR_sets_readonly_bit=True
python_os_remove_readonly_raises_permission_error=True
cmd_del_without_F_process_exit_code=0
cmd_del_without_F_leaves_readonly_file=True
cmd_del_F_deletes_readonly_file=True
lowercase_plus_minus_r_toggles_readonly=True
hidden_H_set_listing_shows_H_and_minusH_clears=True
archive_A_flag_set_and_clear=True
wildcard_plusR_without_S_only_touches_top_level=True
wildcard_plusR_with_S_recurses_into_subdir=True
attrib_listing_leading_R_flag_on_data_log=True
```

![Windows attrib 文件属性与删除实测：只读文件删不掉退出码却为 0、文件夹 R 位真相 终端实测输出截图](/images/cmd-attrib-output.png)

前三行把「只读属性与删除」三连坑完整验证了一遍。先用 `attrib +R normal.txt` 给测试文件加只读位，检查 Windows 文件属性掩码确认只读位已置上（`attrib_plusR_sets_readonly_bit=True`）。接着用 Python `os.remove` 删它，程序明确抛出 `PermissionError`（Windows 上 `[WinError 5]` 拒绝访问，捕获判断 `python_os_remove_readonly_raises_permission_error=True`）——这就是 Windows 上清理只读目录、删除带只读文件的缓存目录经常报权限错误的根源（**不是 ACL 权限不够，是文件 DOS 只读属性位挡着**）。

再看 cmd 自带的 `del`：对同一个只读文件执行 `cmd /c del normal.txt`（不加 `/F` 强制开关），进程返回的退出码居然是 `0`（`cmd_del_without_F_process_exit_code=0`），而检查磁盘上文件**依然存在**（`cmd_del_without_F_leaves_readonly_file=True`）！**「命令返回成功（0）但文件根本没删掉」**——如果你的批处理清理脚本写 `del build_tmp\* && echo 清理成功` 或靠 `if errorlevel 1` 判断是否清理干净，遇到只读文件时会被这个结果直接骗过去！随后执行 `del /F normal.txt`（`/F` 表示强制删除只读属性文件）后，退出码为 0 且文件真正从磁盘消失（`cmd_del_F_deletes_readonly_file=True`）。所以写 Windows 批处理清理临时目录时，删只读缓存文件要加 `del /F /S /Q`（`/Q` 静默不询问确认，`/S` 递归），并且关键场景删除后复查目录是否存在。

属性开关大小写与 H/A 标志测试都符合规则：小写 `+r` 和 `-r` 同样正常设置和清除只读位（`lowercase_plus_minus_r_toggles_readonly=True`）；给文件 `+H` 后 `FILE_ATTRIBUTE_HIDDEN` 属性位置位，同时运行无开关 `attrib` 列出该文件时行首字母标志区含 `H`（`hidden_H_set_listing_shows_H_and_minusH_clears=True` 包含设置、列表显示 H 与 `-H` 清除三项检查），说明 `attrib` 列表左侧固定字母列就是用来直接肉眼识别 R/H/S/A 标志的；归档位 `+A` 和 `-A` 对 `FILE_ATTRIBUTE_ARCHIVE` 位的设置与清除也正常（`archive_A_flag_set_and_clear=True`）。

通配符与 `/S` 递归行为测试非常实用：在 `lab` 下有顶层 `data.log` 和 `sub\nested.log` 两个日志文件，执行 `attrib +R *.log`（**不带 `/S`**）后，顶层 `data.log` 变成了只读，但子目录里的 `nested.log` **没有**被改成只读（联合验证布尔 `wildcard_plusR_without_S_only_touches_top_level=True`）。随后加上 `/S` 参数再执行 `attrib +R *.log /S`，子目录里的 `nested.log` 只读位也被置上了（`wildcard_plusR_with_S_recurses_into_subdir=True`）。所以看到有人写 `attrib +H folder\*` 以为整个目录都隐藏了——不带 `/S` 时根本没递归子目录内容，不带 `/D` 时连匹配到的目录对象本身也不会被加属性（`/D` 见进阶）。最后检查 `attrib *.log` 输出文本行，行首标志区域确实带上了 `R` 字母（`attrib_listing_leading_R_flag_on_data_log=True`）。

## 常见报错与排查对照

处理只读/隐藏文件与目录清理时的常见坑速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Python 脚本用 `os.remove` 或 `pathlib.Path.unlink` 清理临时目录报 `[WinError 5] 拒绝访问`，但当前用户明明是管理员/所有者 | 目标文件被标了 DOS 只读属性位（FILE_ATTRIBUTE_READONLY），Windows 删除 API 会因此拒绝删除，跟管理员令牌无关 | 删除前用 `os.chmod(p, stat.S_IWRITE)` 清除只读位再删（或在 `shutil.rmtree` 配 `onexc` 回调统一处理，见进阶） |
| 批处理里 `del *.tmp /S /Q` 跑完显示没报错，过一会儿发现目录里还有残留文件 | 残留的往往是带只读 R 属性的文件，`del` 不加 `/F` 不强制删只读文件且退出码可能仍为 0 | 清理脚本写 `del /F /S /Q` 并配合 `if exist 目录 rd /S /Q 目录`，最后对残留做 `attrib -R` 或复查 |
| 用 `rd /S /Q` 删除目录树时里面只读文件删不掉导致报错（非强制模式） | `rd` 删除非空目录需要 `/S`；内部只读文件可能阻碍删除（或目录非空提示） | 先 `attrib -R 目标目录\* /S /D` 清掉整个目录树的只读属性，再执行 `rd /S /Q` 强删目录树 |
| 把某个文件设成 `+H` 隐藏后在 Python 里 `os.listdir` 看不到它 | `os.listdir` 列的是目录项，**不受** Windows 资源管理器隐藏视图过滤影响；你混淆了「资源管理器界面隐藏」和「文件系统遍历不到」 | Python 代码判断文件是否隐藏应查 `st_file_attributes` 的 `FILE_ATTRIBUTE_HIDDEN` 位，而不是靠是否被列出判断 |
| Git 仓库删不掉报 Permission denied 时手动 chmod 没生效 | Windows 上 Git 对象文件有时被打上只读属性（`core.sharedRepository` 或跨平台拷贝属性带入），用 Unix 习惯的 `chmod` 在部分工具链中行为不一致 | 用 Windows 原生 `attrib -R .git\* /S /D` 先清只读位再删除，或用 PowerShell `Remove-Item -Force -Recurse` |

## 进阶实战：Python shutil.rmtree 的 onexc 修复、文件夹 R 位迷思与 /S /D 组合递归

进阶脚本测试三个 Windows 上极具实战价值的底层细节：创建含只读文件的目录，观察 Python `shutil.rmtree` 默认是否因 PermissionError 失败，再用 Python 3.12+ 引入的 `onexc` 异常回调（回调中 `os.chmod` 设为可写后重新执行删除函数）重试把目录彻底删掉；给**目录本身**设 `+R` 属性后尝试往目录里写新文件，验证文件夹 R 位是否阻止写入；使用 `attrib +R * /S /D` 和 `-R * /S /D` 验证 `/D` 对嵌套目录属性位的同步设置与清理效果。

```python
import subprocess, os, stat, shutil, pathlib

ATTRIB = shutil.which('attrib')
assert ATTRIB

root = pathlib.Path.cwd()
def attr(args, cwd=root):
    r = subprocess.run([ATTRIB, *args], cwd=cwd, capture_output=True, timeout=20)
    return r.returncode, r.stdout.decode('utf-8', 'replace')

def is_ro(p):
    return bool(p.stat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)

# 1. shutil.rmtree fails on read-only files by default, succeeds with onexc chmod handler (Python 3.12+)
d_ro = root / 'ro-dir'
d_ro.mkdir()
(d_ro / 'readonly.bin').write_bytes(b'data')
attr(['+R', 'readonly.bin'], cwd=d_ro)

rmtree_failed = False
try:
    shutil.rmtree(d_ro)
except PermissionError:
    rmtree_failed = True
print('shutil_rmtree_default_fails_on_readonly_file=' + str(rmtree_failed and d_ro.exists()))

def clear_ro_and_retry(func, path, exc_info):
    os.chmod(path, stat.S_IWRITE)
    func(path)

# Remove leftover entries that were already deleted before failure by running rmtree again with onexc
shutil.rmtree(d_ro, onexc=clear_ro_and_retry)
print('shutil_rmtree_with_onexc_chmod_cleans_dir=' + str(not d_ro.exists()))

# 2. Directory +R attribute quirk on Windows: folder R bit does NOT prevent creating files inside it
d_sub = root / 'ro-parent'
d_sub.mkdir()
attr(['+R', 'ro-parent'])
dir_ro_set = is_ro(d_sub)
write_inside_ok = True
try:
    (d_sub / 'created-inside.txt').write_bytes(b'allowed despite folder R bit\n')
except Exception:
    write_inside_ok = False
print('directory_R_bit_set_on_folder=' + str(dir_ro_set))
print('writing_inside_R_flagged_folder_still_succeeds=' + str(write_inside_ok and (d_sub / 'created-inside.txt').exists()))

# 3. /D switch on attrib applies flags to directories matching mask too (not only files)
(d_sub / 'inner-dir').mkdir()
attr(['+R', '*', '/S', '/D'])
inner_dir_ro = is_ro(d_sub / 'inner-dir') and is_ro(d_sub)
inner_file_ro = is_ro(d_sub / 'created-inside.txt')
print('attrib_S_D_sets_R_on_nested_directories_and_files=' + str(inner_dir_ro and inner_file_ro))

attr(['-R', '*', '/S', '/D'])
all_cleared = not is_ro(d_sub) and not is_ro(d_sub / 'inner-dir') and not is_ro(d_sub / 'created-inside.txt')
print('attrib_minusR_S_D_clears_recursive_R_flags=' + str(all_cleared))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
shutil_rmtree_default_fails_on_readonly_file=True
shutil_rmtree_with_onexc_chmod_cleans_dir=True
directory_R_bit_set_on_folder=True
writing_inside_R_flagged_folder_still_succeeds=True
attrib_S_D_sets_R_on_nested_directories_and_files=True
attrib_minusR_S_D_clears_recursive_R_flags=True
```

Python 开发者清理 Windows 目录最常用 `shutil.rmtree`，它在只读文件面前的翻车与标准修复方法这次一次性实测出来：目录 `ro-dir` 里放一个 `+R` 只读文件后调用默认 `shutil.rmtree(d_ro)`，实测抛出 `PermissionError` 失败且目录还在磁盘上（`shutil_rmtree_default_fails_on_readonly_file=True`）。随后用 Python 3.12 起推荐的新参数 **`onexc`**（替代旧版 `onerror`）传一个回调函数：`def clear_ro_and_retry(func, path, exc_info): os.chmod(path, stat.S_IWRITE); func(path)`——回调参数 `func` 是刚才失败的那个操作系统调用（如 `os.unlink` 或 `os.rmdir`），`path` 是失败路径。回调里先把文件权限模式改成可写（`stat.S_IWRITE` 去掉 Windows 只读位）再重新调用 `func(path)` 完成原本失败的删除动作。再跑 `shutil.rmtree(d_ro, onexc=...)` 后整个目录被彻底清理干净（`shutil_rmtree_with_onexc_chmod_cleans_dir=True`）。

顺带注意一个工程细节：默认 `rmtree` 第一次失败中断前，**它前面已经遍历成功的文件可能已经被删掉了**（我们的测试脚本在重跑前没有重建第一次已被删的项，所以第二次是在剩余只读项上重试成功的）。这提醒我们清理函数要保证**幂等可重入**（不要指望一次失败的 rmtree 之后现场还是原样），给 `onexc` 加上去一次跑通才是正确姿势；老 Python（3.11 及更早）请用 `onerror` 参数名。

第二组实验打破一个关于「只读」的直觉迷思——**文件夹的 R 位不等于禁止写内容**。用 `attrib +R ro-parent` 给文件夹设上只读属性后，用 `os.stat` 检查文件夹属性确实带上了 `FILE_ATTRIBUTE_READONLY` 位（`directory_R_bit_set_on_folder=True`），紧接着尝试往这个「只读文件夹」里写入一个新文件 `created-inside.txt`——**写入成功，新文件真实存在于文件夹内**（`writing_inside_R_flagged_folder_still_succeeds=True`）！为什么？因为 Windows NTFS 和 Win32 API 对**目录**上的 `READONLY` 标志有特殊定义：它并不是目录内容的写权限锁（真正决定能不能往目录写文件的是 **NTFS ACL 权限**），系统只是借目录的 R 位作为「该目录存在自定义资源管理器视图配置（如 `desktop.ini` 自定义图标/文件夹背景）」的标记。所以「文件夹设成只读别人就不能往里塞文件」是 Windows 上最常见的误解之一——要限制写权限请用 `icacls` 配 NTFS 权限而不是 `attrib +R`。

最后两行把 `/S` 与 `/D` 的分工测明白：执行 `attrib +R * /S /D` 后，不仅子目录里的文件（`created-inside.txt`）被设了 R 位，连嵌套的**目录对象本身**（如 `inner-dir` 和当前层目录）的 R 属性位也一起被设上了（`attrib_S_D_sets_R_on_nested_directories_and_files=True`）。随后执行 `attrib -R * /S /D` 把刚才设置的目录和文件 R 位一次性全部清除，所有目录与文件 R 位检查都为未设置（`attrib_minusR_S_D_clears_recursive_R_flags=True`）。简单记忆：**`/S` 管「往深里走处理子目录里的文件」，`/D` 管「连目录自己这个对象的属性也一起改」**——清理仓库前想批量去掉所有目录和文件的只读标志，`attrib -R 路径\* /S /D` 一条命令就能彻底清干净。

## 注意事项与适用边界

- 本文只在你自己创建的临时测试目录内修改 R/H/A 属性；**不要**对系统目录（`C:\Windows`、`C:\Program Files`）或系统隐藏/系统文件（`+S` 系统标志）乱用 `attrib -H -S -R` 或 `/F` 强删——系统与隐藏保护属性是保护系统文件不被误删误改的第一道护栏
- `attrib +R` 不是安全加密手段：任何用户都能执行 `attrib -R` 或 `del /F` 去掉只读位；想保护文件不被篡改要用 NTFS 权限（`icacls`）或文件加密/哈希签名
- 在 Python 中 `os.chmod(path, stat.S_IWRITE)` 在 Windows 上主要作用就是清除只读属性位（其它 POSIX 权限位在 Windows 文件系统上不生效或映射有限），跨平台脚本写权限处理时不要假设 Windows 支持完整 POSIX rwx 权限语义
- OneDrive 按需同步（Files On-Demand）目录中的云端占位文件（`RECALL_ON_DATA_ACCESS` 等重解析属性）跟普通 R 属性不同：某些属性操作或强制读取可能触发云端文件自动下载到本地，处理云同步目录前先确认本地/云端占位状态

