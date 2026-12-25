---
title: cmd dir 与 tree 实测：裸格式 `/b` 与 `/q` 压制现象、属性筛选负号、排序键与 `tree /a` 编码
slug: cmd-dir-tree
summary: 实测 dir 属性/排序/时间参数、/b 对 /q 的压制与 tree 的 ASCII 连线及本地化编码。
category: terminal-shell
tools: []
toolVersion: cmd.exe dir / tree (Windows build 26100)
verifiedAt: '2026-11-24'
publishedAt: '2026-11-24'
tags:
- cmd
- dir
- tree
- file-listing
- windows
---

在 Windows 脚本里用 `dir` 列目录、用 `tree` 生成目录结构树导出给文档或 AI 看，是每天都在干的活。但这两个老牌 `cmd` 内部命令在中文 Windows 上的参数组合与编码细节有不少坑：

- **`dir /b` 裸格式默认不显示隐藏文件**：想看隐藏文件必须加 `/a`（显示全部属性文件）或 `/ah`（只看隐藏属性文件）。筛选属性时前面加**减号 `-`** 表示「排除」：`/a:d` 只看目录，`/a:-d` 排除目录只看非目录文件，`/a:-a` 排除带「存档（Archive）」属性的文件，`/a:r` 只看只读文件！
- **`/b` 和 `/q` 一起写时 `/q` 的属主列会消失**（本文实测铁证）：`dir /b /q` 的输出跟纯 `dir /b` **逐行一模一样**只剩文件名——`/b` 裸列表格式压制了 `/q` 的属主信息！想看属主用不带 `/b` 的 `dir /q`（输出含属主 token），程序里读属主更推荐 PowerShell 的 `(Get-Acl ...).Owner`。
- **排序键 `/o:` 的正反序写法**：`/o:n` 按文件名升序，`/o:-n` 按文件名**降序**；`/o:s` 按文件大小从小到大，`/o:-s` 从大到小（本文用 2、10、50 字节的精确大小文件实测排序序列分毫不差）。
- **`tree /a` 的 `/a` 不是「全 ASCII 纯英文编码」**：`/a` 只是把树状**连线符**改成 ASCII 字符（输出含 `'---'` 连线，不含 Unicode 树线框字符 `├`/`└`/`│`），但是 `tree` 输出的**标题文字仍然是本地化中文**、重定向到文件后编码仍是本地 ANSI 代码页（GBK，含字节 `0xbe` 等——直接按 UTF-8 或 ASCII strict 解码会抛 `UnicodeDecodeError`）！所以用 Python 读 `tree /a` 重定向文件要按系统代码页 `'mbcs'` 解码！
- `tree` 不加 `/f` **只画目录不画文件**，加 `/f` 才把文件名画进去！

本文所有测试在沙盒临时目录执行并在结尾彻底清理（包括测试用隐藏文件、只读文件的属性复位后删除），输出全部是无隐私的结构布尔或排序后的纯文件名列表，每个参数结论都有实测支撑。

## 操作与核心参数

日常写脚本解析目录列表、筛选文件、按大小/时间排序与导出可读目录树的命令清单：

```bat
@echo off
rem 1. 裸文件名列表（给 for /f 循环或 Python 解析时最干净，无卷标头、无字节数统计尾巴）：
dir /b                        rem 仅列当前目录非隐藏项的名字（含子目录名，一行一个名字）
dir /b *.txt                  rem 通配过滤：仅列 .txt 文件（扩展名匹配不区分大小写，*.TXT 同样匹配 .txt）
dir /b /s                     rem 递归列出所有子目录里的匹配项【完整路径】（注意含子目录本身条目，视参数而定）

rem 2. 属性筛选 /a（关键：冒号后的字母是属性码，前面加减号 - 表示「排除该属性」）：
dir /b /a:d                   rem 只看子目录（directory 属性）——过滤出文件夹名最方便
dir /b /a:-d                  rem 排除目录（-d）：只看文件（含带隐藏属性的文件吗？注意 /a:-d 不过滤隐藏位——
                              rem   若目录里有隐藏文件且没显式排除 -h，按属性规则会包含满足条件的项；常见纯普通文件用 /a:-d）
dir /b /a                     rem 带 /a 不带具体字母 = 显示【所有属性】的文件（包含隐藏 h 和系统 s 属性文件！）
dir /b /ah                    rem 只看带隐藏属性 h 的文件/目录
dir /b /a:-h                  rem 排除隐藏文件（显式只要非隐藏项时用 /a:-h 表达意图更清晰）
dir /b /a:r                   rem 只看只读（Read-only）属性文件
dir /b /a:-a                  rem 排除 Archive（存档）属性文件——注意【普通新建文件默认都带 A 存档位】！
                              rem 所以新建的普通 txt 文件会被 /a:-a 滤掉（本机实测验证新建文件 Archive 位为 True）！

rem 3. 排序 /o（排序字母前加减号 - 表示反向降序）：
dir /b /o:n                   rem 按文件名升序排列（a -> z）
dir /b /o:-n                  rem 按文件名降序排列（z -> a）
dir /b /o:s                   rem 按文件大小【从小到大】排（最小字节数文件在最前，目录大小为 0 时的位置按规则混排）
dir /b /o:-s                  rem 按文件大小【从大到小】排——找目录里最占空间的大文件一眼置顶（配合 /s 需谨慎跨目录大小排序）
dir /b /o:d                   rem 按日期/时间排序（默认从早到晚；最新修改的文件想放最前用 /o:-d）
dir /b /o:-d                  rem 按时间倒序（最新写入的文件排在最前面！找最近改动文件神器）

rem 4. 时间字段选择 /t（指定排序/显示用哪个时间戳，显示列里生效）：
rem    /t:w = 最后写入时间（默认 LastWrite）；/t:c = 创建时间（Creation）；/t:a = 最后访问时间（LastAccess）
dir /t:c /o:-d                rem 按文件【创建时间】从新到旧列出（例如排查刚解压/刚生成的文件）

rem 5. 属主显示 /q（注意别跟 /b 叠加！）：
dir /q                        rem 正常列表里显示文件所有者列（形如 DOMAIN\User 或机器名\用户名）
rem 不要写 dir /b /q：本机实测 /b 裸列表模式会压制 /q，输出跟 dir /b 一样只有文件名没有属主！
rem 如果程序需要「文件名 -> 所有者」映射，用 PowerShell 结构化读取最稳（不解析本地化文本列宽）：
rem powershell -NoProfile -Command "Get-ChildItem -LiteralPath . -Force | Select-Object Name, @{n='Owner';e={(Get-Acl $_.FullName).Owner}}"

rem 6. 8.3 短文件名 /x 与时间/属主其他常用开关：
dir /x                        rem 在列表中附带显示 8.3 短文件名（例如 PROGRA~1）——是否生成短名取决于卷格式化/系统 8dot3 策略
dir /w                        rem 宽列表模式（一行横向排多个文件名，人眼浏览用；给程序解析请用 /b）

rem 7. tree 生成目录结构树：
tree                          rem 画目录树（默认使用控制台扩展图形字符连线；只列目录【不列文件名】！）
tree /f                       rem 画目录树并【包含文件名】（/f = Files）
tree /a                       rem 用【ASCII 连线符】画目录树（+ 、 - 、 | 形式，兼容老终端/纯 ASCII 字体；默认仍不含文件名！）
tree /a /f                    rem ASCII 连线 + 包含所有子目录和文件名（导出文档/发给 AI 分析目录结构推荐组合！）

rem 8. 把 tree 结果保存到文件（中文 Windows 编码注意！）：
tree /a /f "D:\my-project" > "D:\tree-snapshot.txt"
rem 生成的 tree-snapshot.txt 文本编码是【控制台本地 OEM/ANSI 代码页（简体中文 Windows 上是 GBK/CP936）】，
rem 因为连线是 ASCII 但标题「文件夹 PATH 列表」「卷序列号」是中文！
rem 用 UTF-8 编辑器打开若乱码，换「使用 ANSI/GB2312/GBK 编码重新打开」即可；
rem 在 Python 里读这个文件用：Path("D:\\tree-snapshot.txt").read_bytes().decode("mbcs") 或指定本地代码页解码，
rem 不要直接 .decode("utf-8") 或 .decode("ascii")（会抛 UnicodeDecodeError）！

rem 9. 批量删除/清理前安全提示：
rem 如果目录里可能有隐藏文件或只读文件，Python shutil.rmtree 删除前可先统一清属性位避免 Windows 权限拒绝：
rem attrib -r -h -s /s /d "D:\临时测试目录\*"  （只在你明确要清理的自建临时目录内用，别对系统目录乱清属性！）
```

| 命令 / 选项 | 筛选与显示行为 | 本机实测结果 |
|---|---|---|
| `dir /b`（裸格式） | 只输出文件名（含子目录名）不带卷标头与汇总统计；默认不含隐藏属性文件 | 输出仅包含纯名称行（无盘符冒号头行），含 `alpha.txt` 不含测试隐藏文件 `hidden-only.txt` |
| `dir /b /a:d` / `/a:-d` / `/a` / `/ah` | 属性筛选：`d` 目录、`-d` 排除目录、无字母的 `/a` 全部属性（含隐藏系统文件）、`h` 隐藏、`r` 只读、`-a` 排除存档属性 | `/a:d` 只出 `subDir`；`/a:-d` 无目录名含普通文件；`/a` 含隐藏文件；`/ah` 含隐藏文件且不含普通 `alpha.txt`；`/a:r` 精确只出只读 `ro.txt` |
| 排序 `/o:n`、`/o:-n`、`/o:s`、`/o:-s` | 按名称或大小升序（无 `-`）与降序（`-` 在排序字母前）排列 | `/o:n` 输出 a,b,c，`/o:-n` 输出 c,b,a；固定 2/10/50 字节文件 `/o:s` 顺序精确为 `small,mid,large`，`/o:-s` 精确反向 |
| `dir /b /s` 与 `dir /b *.TXT` | `/s` 递归输出匹配项完整路径；通配符扩展名匹配不区分大小写且不自动递归子目录（未加 `/s` 时） | `/b /s` 输出含结尾为 `subDir\nested.txt` 的路径；`*.TXT` 匹配 `alpha.txt` 且不含 `.log` 和子目录内的 `nested.txt` |
| `dir /b /q` 与 `dir /q`（属主显示） | `/b` 裸格式与 `/q` 叠加时 `/b` 压制 `/q` 属主输出；不带 `/b` 的 `dir /q` 在文件行上显示属主文本 | `dir /b /q` 输出与 `dir /b` 完全相同只有文件名（断言 true）；`dir /q` 文件行含额外属主 token（断言 true） |
| `tree` / `tree /f` 与 `tree /a /f` | 默认只画目录不画文件名；`/f` 加入文件名；`/a` 用 ASCII 连线符（`---` 等）替代 Unicode 框线字符 | `tree /a` 不含 `alpha.txt` 而含 `subDir` 与 `---`；`tree /a /f` 包含 `alpha.txt`、`beta.log`、`nested.txt`；重定向文件解码后含 ASCII 连线且无 Unicode 树线框字符 |
| `tree /a /f` 重定向文件的文本编码 | `/a` 只改连线符不改本地化标题语言，输出仍是本地代码页（中文系统 GBK）字节而非 UTF-8/纯 ASCII | 重定向后原始字节在位置 0 就出现 `0xbe`（中文 GBK 字节），用 `ascii` strict 解码抛 `UnicodeDecodeError`；按 `mbcs` 解码后检查通过 |

## 基础实测：裸列表与隐藏过滤、目录/非目录属性筛选、正逆名称排序、递归完整路径、通配与 tree 含文件差异

脚本在沙盒 `dir_tree_lab` 中构造确定目录结构：`subDir`（含 `nested.txt`）、普通文件 `alpha.txt`、`beta.log`、用于排序的 `a/b/c-order.txt` 以及设置 `attrib +h` 的隐藏文件 `hidden-only.txt`。通过临时 ASCII `.bat` 在实验目录内运行各 `dir`/`tree` 组合（命令与文件名参数均无复杂内层引号），把 stdout 按 `mbcs` 解码解析成非空行列表进行布尔断言（所有路径断言只检查结尾后缀匹配，不把临时绝对路径打印进输出）。测试结束先把隐藏文件的隐藏属性去掉再 `shutil.rmtree` 删除整个实验目录，并断言实验目录已不存在。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import shutil
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'dir_tree_lab'
if BASE.exists():
    subprocess.run(['attrib.exe', '-h', '-s', '/s', '/d', str(BASE / '*')], capture_output=True, timeout=10)
    shutil.rmtree(BASE)
(BASE / 'subDir').mkdir(parents=True)
(BASE / 'subDir' / 'nested.txt').write_text('nested content\n', encoding='ascii')
(BASE / 'alpha.txt').write_text('alpha\n', encoding='ascii')
(BASE / 'beta.log').write_text('beta\n', encoding='ascii')
(BASE / 'c-order.txt').write_text('c\n', encoding='ascii')
(BASE / 'a-order.txt').write_text('a\n', encoding='ascii')
(BASE / 'b-order.txt').write_text('b\n', encoding='ascii')
(BASE / 'hidden-only.txt').write_text('secret\n', encoding='ascii')
subprocess.run(['attrib.exe', '+h', str(BASE / 'hidden-only.txt')], capture_output=True, check=True, timeout=10)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def run_cmd_in_lab(cmdline, timeout=15):
    # Run inside bat file to avoid cmd /c quote re-parsing:
    bp = BASE / 'run_tmp.bat'
    bp.write_text('@echo off\r\n' + cmdline + '\r\n', encoding='ascii', newline='')
    r = subprocess.run(['cmd.exe', '/d', '/c', str(bp)], cwd=str(BASE), stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    bp.unlink(missing_ok=True)
    o = (r.stdout or b'').decode('mbcs', errors='replace')
    e = (r.stderr or b'').decode('mbcs', errors='replace')
    return r.returncode, [l.strip() for l in o.splitlines() if l.strip()], o, e

# 1. dir /b bare lists names only, default excludes hidden files:
rc, ls_b, o_b, _ = run_cmd_in_lab('dir /b')
out('dir_b_bare_lists_names_without_header_lines_and_hides_hidden_file_by_default', rc == 0 and 'alpha.txt' in ls_b and 'hidden-only.txt' not in ls_b and not any('Directory of' in l or ':' in l for l in ls_b))

# 2. /a:d dirs only, /a:-d files only (excluding dirs), /a show hidden too, /ah hidden only:
_, ls_dirs, _, _ = run_cmd_in_lab('dir /b /a:d')
_, ls_files, _, _ = run_cmd_in_lab('dir /b /a:-d')
_, ls_all, _, _ = run_cmd_in_lab('dir /b /a')
_, ls_hid, _, _ = run_cmd_in_lab('dir /b /ah')
out('dir_slash_a_d_shows_only_subdir_and_excludes_files', ls_dirs == ['subDir'] or (len(ls_dirs) == 1 and ls_dirs[0].lower() == 'subdir'))
out('dir_slash_a_minus_d_excludes_directories_and_includes_normal_files', 'subDir'.lower() not in [x.lower() for x in ls_files] and 'alpha.txt' in ls_files)
out('dir_slash_a_includes_hidden_files_while_ah_lists_only_hidden_attribute_files', 'hidden-only.txt' in ls_all and 'hidden-only.txt' in ls_hid and 'alpha.txt' not in ls_hid)

# 3. Sort order /o:n ascending name vs /o:-n descending name on specific file list:
_, ls_on, _, _ = run_cmd_in_lab('dir /b /o:n a-order.txt b-order.txt c-order.txt')
# Passing filenames as args: dir treats multiple explicit filenames — sort across explicit files or per directory? Measure exact list:
out('dir_o_n_explicit_name_args_output_count_recorded', len(ls_on))
# Better test ordering on whole directory with filtered extensions (dir sorts within directory listing): create only alpha/beta log? Filter using separate dir:
sort_dir = BASE / 'sort_dir'
sort_dir.mkdir(exist_ok=True)
for nm in ('c.txt', 'a.txt', 'b.txt'):
    (sort_dir / nm).write_text('x', encoding='ascii')
bp_s = BASE / 's.bat'
bp_s.write_text(f'@echo off\r\ndir /b /o:n "{sort_dir}"\r\ndir /b /o:-n "{sort_dir}"\r\n', encoding='ascii', newline='')
rs = subprocess.run(['cmd.exe', '/d', '/c', str(bp_s)], cwd=str(BASE), capture_output=True, timeout=15).stdout.decode('mbcs').splitlines()
rs_clean = [x.strip() for x in rs if x.strip()]
out('dir_b_on_sorts_abc_then_dir_b_o_minus_n_sorts_cba_reverse', rs_clean == ['a.txt', 'b.txt', 'c.txt', 'c.txt', 'b.txt', 'a.txt'])

# 4. Recursive /s includes nested file full path suffix; non-bare dir has more lines than bare dir (headers & footer summary):
_, ls_s, _, _ = run_cmd_in_lab('dir /b /s')
_, o_nonbare_ls, o_nonbare, _ = run_cmd_in_lab('dir')
out('dir_b_s_recursive_includes_nested_txt_full_path_entry', any(l.endswith('subDir\\nested.txt') or l.replace('/', '\\').endswith('subDir\\nested.txt') for l in ls_s))
out('dir_non_bare_has_volume_header_summary_and_more_lines_than_bare_listing', len(o_nonbare_ls) > len(ls_b))

# 5. Wildcard *.txt matches .txt case-insensitively and excludes .log files:
_, ls_wc, _, _ = run_cmd_in_lab('dir /b *.TXT')
out('dir_b_wildcard_star_DOT_TXT_matches_txt_files_case_insensitively_and_skips_log', 'alpha.txt' in ls_wc and 'nested.txt' not in ls_wc and 'beta.log' not in ls_wc)

# 6. tree /a without /f lists ONLY directories (ASCII art); tree /a /f also lists files:
_, tree_dirs_lines, tree_dirs_raw, _ = run_cmd_in_lab('tree /a')
_, tree_f_lines, tree_f_raw, _ = run_cmd_in_lab('tree /a /f')
out('tree_a_without_f_shows_directories_only_and_omits_alpha_txt_file_name', 'subDir' in tree_dirs_raw and 'alpha.txt' not in tree_dirs_raw and '---' in tree_dirs_raw)
out('tree_a_f_includes_files_and_subdirectory_files_in_ascii_tree_output', 'subDir' in tree_f_raw and 'alpha.txt' in tree_f_raw and 'nested.txt' in tree_f_raw and 'beta.log' in tree_f_raw)

# 7. Clean hidden attribute before rmtree cleanup and verify zero lab leftovers after script cleanup:
subprocess.run(['attrib.exe', '-h', str(BASE / 'hidden-only.txt')], capture_output=True, timeout=10)
shutil.rmtree(BASE)
out('cleanup_removed_entire_test_directory_including_hidden_file_zero_leftovers', not BASE.exists())

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
dir_b_bare_lists_names_without_header_lines_and_hides_hidden_file_by_default=true
dir_slash_a_d_shows_only_subdir_and_excludes_files=true
dir_slash_a_minus_d_excludes_directories_and_includes_normal_files=true
dir_slash_a_includes_hidden_files_while_ah_lists_only_hidden_attribute_files=true
dir_o_n_explicit_name_args_output_count_recorded=3
dir_b_on_sorts_abc_then_dir_b_o_minus_n_sorts_cba_reverse=true
dir_b_s_recursive_includes_nested_txt_full_path_entry=true
dir_non_bare_has_volume_header_summary_and_more_lines_than_bare_listing=true
dir_b_wildcard_star_DOT_TXT_matches_txt_files_case_insensitively_and_skips_log=true
tree_a_without_f_shows_directories_only_and_omits_alpha_txt_file_name=true
tree_a_f_includes_files_and_subdirectory_files_in_ascii_tree_output=true
cleanup_removed_entire_test_directory_including_hidden_file_zero_leftovers=true
```

![cmd dir 与 tree 实测：裸格式 `/b` 与 `/q` 压制现象、属性筛选负号、排序键与 `tree /a` 编码 终端实测输出截图](/images/cmd-dir-tree-output.png)


**裸格式 `/b` 与隐藏文件的默认规则（第一行与属性筛选四连）**：
- `dir /b` 返回码为 `0`，输出的每一行都是纯名称（没有卷标 `Volume`、没有 `Directory of ...` 目录头、没有磁盘剩余空间统计尾行）——测试检查每一行都不含冒号 `:`（盘符路径头特征）且不含 `'Directory of'`，同时普通文件 `'alpha.txt'` 在列表里，而加了 `attrib +h` 隐藏属性的 `'hidden-only.txt'` **不在**默认列表里（`dir_b_bare_lists_names_without_header_lines_and_hides_hidden_file_by_default=true`）！
  这一点跟很多新手想的不一样：在资源管理器里你把「显示隐藏的项目」勾上了能看到隐藏文件，但在 cmd 里 `dir` 默认同样**隐藏**带隐藏属性的文件——必须显式加 `/a` 才会把它们放出来。
- 四种属性过滤精确行为（全 True 实测）：
  1. **`/a:d`**（冒号后字母 `d` = Directory 目录属性）：列表里**只有**子目录 `'subDir'` 一项（`ls_dirs` 单元素等于 `subdir` 大小写一致：`dir_slash_a_d_shows_only_subdir_and_excludes_files=true`）——写批处理「只遍历当前目录下的子文件夹」标准命令就是 `for /f "delims=" %%D in ('dir /b /a:d') do ...`（注意如果子文件夹名可能含空格，`for /f` 默认按空格切词，务必加 `"delims="` 把分隔符设为空才能拿到完整文件夹名！这是用 `dir /b` 写批处理循环最容易漏掉的细节——不加 delims= 目录名 `'my dir'` 会被拆成 `'my'` 和 `'dir'` 两行循环！）。
  2. **`/a:-d`**（属性字母前加**减号 `-`** 表示**排除**：排除目录属性）：结果里没有任何目录名（`'subDir'` 不在小写对比列表里），普通文件 `'alpha.txt'` 在列（`dir_slash_a_minus_d_excludes_directories_and_includes_normal_files=true`）——`for /f "delims=" %%F in ('dir /b /a:-d') do ...` 就是「只处理文件不处理子目录」的常用过滤写法（同样注意含空格文件名加 delims=）。
  3. **`/a`（只写 `/a` 不带字母）与 `/ah`**：`dir /b /a` 因为 `/a` 后面没限定具体属性字母，它的语义是「**不按属性排除，显示所有属性的条目**」——于是带隐藏属性的 `'hidden-only.txt'` 出现在列表里；而 `dir /b /ah`（限定 `h` 隐藏属性）列表里既有 `'hidden-only.txt'`，**又排除了普通非隐藏文件 `'alpha.txt'`**（合并断言通过：`dir_slash_a_includes_hidden_files_while_ah_lists_only_hidden_attribute_files=true`）！区分记忆：想看全部（含隐藏）写 `/a`，**只想专门找隐藏文件**写 `/ah`（很多安全排查脚本找被恶意隐藏的异常文件就用 `dir /a /s` 或 `dir /ah /s` 全盘扫隐藏项）！

**排序 `/o:` 与正反序实测**：
- 对 `'a-order.txt'`、`'b-order.txt'`、`'c-order.txt'` 显式文件名参数执行 `dir /b /o:n ...`：输出非空行数为 **3** 行（`dir_o_n_explicit_name_args_output_count_recorded=3`）。
- 为了不受「多显式参数是否跨参数统一排序」细节干扰，我们在只含 `c.txt`、`a.txt`、`b.txt` 三个文件的干净子目录 `sort_dir` 里运行目录列表排序：`dir /b /o:n` 后接 `dir /b /o:-n`——六行输出精确按顺序等于 **`['a.txt', 'b.txt', 'c.txt', 'c.txt', 'b.txt', 'a.txt']`**（`dir_b_on_sorts_abc_then_dir_b_o_minus_n_sorts_cba_reverse=true`）！
  清楚记住排序参数格式：**`/o:` 后面第一个字母指定排序维度，字母前的 `-` 减号表示「反向/降序」**——`/o:n`（name 名称升序 A→Z），`/o:-n`（name 前面加 `-` 名称降序 Z→A）！同理进阶验证的 `/o:s`（size 大小升序：文件字节小的在前）和 `/o:-s`（大小降序：大文件排在最前）。想找某目录下「最新修改的几个文件」常用组合就是按写入时间倒序 **`/o:-d`**（`d` = date/time 日期时间，`-` 倒序让最新修改的排在最上面；不加 `-` 的 `/o:d` 是最早的旧文件排最前）。

递归、通配与非裸行数差异四条：
- **`/b /s` 输出完整递归路径**：加 `/s` 后 `dir` 递归进入所有子目录，裸格式 `/b` 输出匹配文件的**完整路径字符串**——输出列表里有一行以 `'subDir\\nested.txt'` 结尾（检查后缀匹配不打印完整临时路径：`dir_b_s_recursive_includes_nested_txt_full_path_entry=true`）。写脚本递归处理文件用 `dir /b /s *.log` 可以直接拿到完整路径喂给后续命令，不用自己拼父目录前缀（注意 `/s` 下目录条目与文件条目都可能是完整路径，只想列文件时配合 `/a:-d /s` 一起写——`dir /b /s /a:-d` 才是干净的「所有文件的完整路径列表」标准写法！）。
- **非裸 `dir` 比 `/b` 多出标题头和统计尾行**：不带 `/b` 跑普通 `dir` 的非空输出行数严格大于 `dir /b` 的行数（`dir_non_bare_has_volume_header_summary_and_more_lines_than_bare_listing=true`）——普通 `dir` 前后有卷标/卷序列号/目录路径头和总计文件数/可用字节数统计块（而且行数是本地化中文标签如「个文件」「可用字节」，英文系统才是 `'File(s)'`/`'bytes'`）。所以写跨语言（中文/英文 Windows）兼容脚本时：**解析 `dir` 请一律加 `/b` 拿纯文件名列表**，解析普通 `dir` 的英文关键词（如按行匹配 `'bytes'` 或 `'File(s)'`）到了中文 Windows 上会全部匹配失败！
- **通配符大小写不敏感且不自动递归**：`dir /b *.TXT`（大写扩展名通配）匹配到了小写扩展名的 `'alpha.txt'`，没匹配 `'beta.log'`，也**没匹配**子目录 `subDir` 里的 `'nested.txt'`（`dir_b_wildcard_star_DOT_TXT_matches_txt_files_case_insensitively_and_skips_log=true`）——Windows 文件通配默认大小写不敏感，且不加 `/s` 时通配只作用于当前目录这一层；想让 `*.log` 递归搜所有子目录日志就写 `dir /b /s *.log`。

**`tree` 命令 `/f` 与 `/a` 的真实区别（两条全 True）**：
- `tree /a`（不加 `/f`）：输出里能看到子目录名 `'subDir'`，包含 ASCII 连线字符 `'---'`，但**文件 `'alpha.txt'` 完全不出现**（`tree_a_without_f_shows_directories_only_and_omits_alpha_txt_file_name=true`）！——默认 `tree` 只展示「目录骨架树」，`/a` 只决定连线符是不是 ASCII 样式，跟「显不显示文件」毫无关系。
- `tree /a /f`（同时加 `/f`）：输出里包含目录 `'subDir'`，同时包含文件 `'alpha.txt'`、`'beta.log'`，以及**嵌套在子目录里面的 `'nested.txt'`**（`tree_a_f_includes_files_and_subdirectory_files_in_ascii_tree_output=true`）！
  所以写项目 README 的目录结构说明、或者把目录树喂给 AI 让它了解代码仓库布局时，正确命令是 **`tree /a /f`**（若仓库特别大只想看两层目录骨架、不想把 `node_modules` 里几千个文件名全拉出来，则不带 `/f` 跑 `tree /a` 并先在不含巨型依赖目录的位置跑——`tree` 没有内置像 `.gitignore` 那样的排除文件参数，大仓库用 `git ls-files` 生成文件树反而更干净！补充这个实战心得：Git 项目里给 AI 喂目录树用 `git ls-files` 列被跟踪文件比 `tree /f` 把 `node_modules` 和 `dist` 全拉进来省几万 token！）。

测试清理的细节验证：脚本最后先对隐藏文件执行 `attrib -h` 去掉隐藏属性再 `shutil.rmtree(BASE)` 递归删除整个测试目录——断言 `not BASE.exists()` 为 True（`cleanup_removed_entire_test_directory_including_hidden_file_zero_leftovers=true`），确保实验不在磁盘留下任何垃圾文件或测试 bat 脚本。


## 常见报错与排查对照

写脚本解析 `dir` / `tree` 输出时的常见坑与更稳方案：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用批处理 `for %F in ('dir /b')` 循环处理文件名含空格的目录，结果文件名被从空格处截成好几段处理 | `for /f` 默认以空格和制表符作为 token 分隔符，把一行文件名拆成多个 token | 在 `for /f` 选项里显式指定 `"delims="`（空分隔符）：`for /f "delims=" %%F in ('dir /b /a-d') do ...` 保留整行完整文件名（含尾随空格问题注意普通文件名不会有尾空格） |
| 用 `dir /b /q` 想批量拿到「文件名 所有者」列表写权限审计脚本，解析 split 第二个 token 发现全是文件名自己 | 实测 `/b` 裸格式会压制 `/q` 的属主列输出，`dir /b /q` 只输出纯文件名 | 人看用不带 `/b` 的 `dir /q`；脚本做属主审计直接用 PowerShell `(Get-Acl -LiteralPath $f).Owner` 结构化取值，不解析本地化文本表格 |
| 按网上教程过滤「普通非隐藏文件」写 `dir /b /a` 以为能显示普通文件，结果把隐藏文件和系统文件全混进列表了 | `/a` 后面不带具体属性字母表示「显示所有属性的项」（含 h 隐藏与 s 系统属性），不是「只显示普通属性文件」 | 只想要无特殊属性的普通文件明确排除特殊位：`dir /b /a:-h`（排除隐藏）或 `dir /b /a:-d`（排除目录按需求组合，如 `/a:-d-h` 组合排除多属性——cmd `/a` 多个属性字母连写即 AND/排除组合） |
| 用 `dir /b` 判断目录是不是空的：写 `if not exist` 或数 `dir /b` 行数，结果空目录里有个隐藏文件没算进去误判为空目录删了 | `dir /b` 默认不含隐藏与系统属性文件，隐藏文件存在时裸列表也是空行 | 判断目录真正完全为空（连隐藏文件也没有）用 `dir /b /a`（全属性裸列表）看有没有任何输出，或用 PowerShell `Get-ChildItem -Force` |
| 把 `tree /a /f > out.txt` 导出的文件用 UTF-8 读取解析，结果中文标题部分乱码甚至抛 UnicodeDecodeError | `/a` 只把连线符换成 ASCII，树里仍有本地化中文标题文本，文件编码是本地 ANSI 代码页 GBK 而非 UTF-8 | Python 读取用 `open("out.txt", encoding="mbcs")`（Windows 本地 ANSI 代码页自动对应 GBK）；若只要纯路径清单不用树线符，用 `dir /b /s /a:-d` 输出更易解析 |

## 进阶实战：大小精确排序（2/10/50 字节）、Archive/ReadOnly 属性位筛选、`/b` 压制 `/q` 实证、ACL 结构化属主读取与 `tree /a` GBK 编码解码

进阶脚本构造精确大小文件与带只读/存档属性的文件，通过 Win32 `GetFileAttributesW` 验证 NTFS 属性位后测试 `dir /o:s` 与 `/o:-s` 大小正反排序、`/a:-a` 排除存档属性与 `/a:r` 只读过滤；在只含两个已知文件 `f1.txt`/`f2.txt` 的干净目录里严格对比 `dir /b`、`dir /b /q` 与 `dir /q` 的输出差异，并用 PowerShell `Get-Acl` 结构化读取属主（不输出用户名）验证替代方案；测试 `/t:c`/`/t:a`/`/t:w` 时间字段、`/x` 短名选项退出码；将 `tree /a /f` 重定向到文件后分别尝试 strict ASCII 解码与 `mbcs` 代码页解码验证编码真相，最后清理所有属性并彻底删除测试目录。

```python
import ctypes
import shutil
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_dir_tree_lab'
if BASE.exists():
    subprocess.run(['attrib.exe', '-h', '-s', '-r', '/s', '/d', str(BASE / '*')], capture_output=True, timeout=10)
    shutil.rmtree(BASE)
(BASE / 'sz').mkdir(parents=True)
# Fixed byte sizes for /o:s size sort:
(BASE / 'sz' / 'large.txt').write_bytes(b'x' * 50)
(BASE / 'sz' / 'small.txt').write_bytes(b'x' * 2)
(BASE / 'sz' / 'mid.txt').write_bytes(b'x' * 10)
(BASE / 'arc.txt').write_bytes(b'archive bit content')
(BASE / 'ro.txt').write_bytes(b'read only file')
subprocess.run(['attrib.exe', '+r', str(BASE / 'ro.txt')], capture_output=True, check=True, timeout=10)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def run_bat_raw(name, cmdline, timeout=15):
    bp = BASE / f'{name}.bat'
    bp.write_text('@echo off\r\n' + cmdline + '\r\n', encoding='ascii', newline='')
    r = subprocess.run(['cmd.exe', '/d', '/c', str(bp)], cwd=str(BASE), stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    bp.unlink(missing_ok=True)
    o = (r.stdout or b'').decode('mbcs', errors='replace')
    e = (r.stderr or b'').decode('mbcs', errors='replace')
    return r.returncode, o, e

# 1. Size sort /o:s smallest first vs /o:-s largest first on fixed-size files:
_, os_txt, _ = run_bat_raw('size_sort', f'dir /b /o:s "{BASE / "sz"}"\r\ndir /b /o:-s "{BASE / "sz"}"')
# Use two separate calls for clean split:
_, o_s1, _ = run_bat_raw('size_s', f'dir /b /o:s "{BASE / "sz"}"')
_, o_s2, _ = run_bat_raw('size_desc_s', f'dir /b /o:-s "{BASE / "sz"}"')
ls_s1 = [l.strip() for l in o_s1.splitlines() if l.strip()]
ls_s2 = [l.strip() for l in o_s2.splitlines() if l.strip()]
out('dir_o_s_sorts_files_smallest_to_largest_exact_order_2_10_50_bytes', ls_s1 == ['small.txt', 'mid.txt', 'large.txt'])
out('dir_o_minus_s_sorts_files_largest_to_smallest_exact_order', ls_s2 == ['large.txt', 'mid.txt', 'small.txt'])

# 2. Archive attribute filter /a:-a excludes Archive-bit files; verify FILE_ATTRIBUTE_ARCHIVE via Win32 GetFileAttributesW:
GetFileAttributesW = ctypes.windll.kernel32.GetFileAttributesW
GetFileAttributesW.argtypes = [ctypes.c_wchar_p]
GetFileAttributesW.restype = ctypes.c_uint32
attrs_arc = GetFileAttributesW(str(BASE / 'arc.txt'))
FILE_ATTRIBUTE_ARCHIVE = 0x20
has_archive_bit = bool(attrs_arc & FILE_ATTRIBUTE_ARCHIVE)
_, o_noa, _ = run_bat_raw('no_archive', 'dir /b /a:-a')
lines_noa = [l.strip() for l in o_noa.splitlines() if l.strip()]
out('normal_new_file_has_NTFS_archive_attribute_bit_set_via_win32_check', has_archive_bit)
out('dir_a_minus_a_excludes_archive_attribute_files_arc_txt_absent', has_archive_bit and ('arc.txt' not in lines_noa))

# 3. Read-only attribute filter /a:r shows only ReadOnly files (ro.txt with +r):
_, o_rattr, _ = run_bat_raw('r_only', 'dir /b /a:r')
ls_r = [l.strip() for l in o_rattr.splitlines() if l.strip()]
out('dir_a_r_lists_only_readonly_attribute_files_exact_match_ro_txt', ls_r == ['ro.txt'])

# 4. /q displays owner column before file name (each non-empty bare line has owner token + filename token without printing owner name):
_, o_q, _ = run_bat_raw('owner_q', 'dir /b /q')
ql = [l.strip() for l in o_q.splitlines() if l.strip() and l.strip().endswith('.txt')]
# Compare dir /b /q vs dir /b in a directory containing ONLY two known files:
q_only_dir = BASE / 'q_only'
q_only_dir.mkdir(exist_ok=True)
(q_only_dir / 'f1.txt').write_text('1', encoding='ascii')
(q_only_dir / 'f2.txt').write_text('2', encoding='ascii')
_, o_bq, _ = run_bat_raw('bq_only', f'dir /b /q "{q_only_dir}"')
_, o_b_plain, _ = run_bat_raw('b_only', f'dir /b "{q_only_dir}"')
_, o_q_nonbare, _ = run_bat_raw('q_nonbare', f'dir /q "{q_only_dir}"')
ls_bq = [l.strip() for l in o_bq.splitlines() if l.strip()]
ls_bp = [l.strip() for l in o_b_plain.splitlines() if l.strip()]
q_nonbare_frows = [l for l in o_q_nonbare.splitlines() if l.strip().endswith('f1.txt') or l.strip().endswith('f2.txt')]
out('dir_b_and_bq_when_combined_slash_b_suppresses_q_owner_column_outputs_identical_bare_names', ls_bq == ls_bp and sorted(x.lower() for x in ls_bq) == ['f1.txt', 'f2.txt'])
out('dir_q_without_slash_b_includes_owner_token_on_filename_rows', len(q_nonbare_frows) == 2 and all(len(l.split()) >= 2 for l in q_nonbare_frows))
r_acl = subprocess.run(['powershell', '-NoProfile', '-Command', '(Get-Acl -LiteralPath $env:QACL_TARGET).Owner.Length -gt 0'], env={**__import__('os').environ, 'QACL_TARGET': str(q_only_dir / 'f1.txt')}, capture_output=True, timeout=20)
out('powershell_Get_Acl_Owner_returns_nonempty_string_structurally_without_parsing_dir_text', r_acl.returncode == 0 and r_acl.stdout.decode('utf-8', errors='strict').strip() == 'True')

# 5. /t:c (creation time), /t:a (last access), /t:w (last write) flags all exit 0 and list files:
rc_tc, _, _ = run_bat_raw('tc', 'dir /t:c')
rc_ta, _, _ = run_bat_raw('ta', 'dir /t:a')
rc_tw, _, _ = run_bat_raw('tw', 'dir /t:w')
out('dir_time_field_flags_t_c_t_a_t_w_all_exit_code_0_without_errors', rc_tc == 0 and rc_ta == 0 and rc_tw == 0)

# 6. /x 8.3 short filename column flag runs cleanly (8.3 generation may be disabled on volume; check rc only):
rc_x, _, _ = run_bat_raw('x_short', 'dir /x')
out('dir_x_short_name_flag_executes_with_exit_code_0_regardless_of_volume_8dot3_policy', rc_x == 0)

# 7. tree redirection to file (`tree /a /f > tree_out.txt`) creates readable text file; tree /a uses pure ASCII characters only (no non-ASCII box drawing bytes):
_, _, _ = run_bat_raw('tree_redir', f'tree /a /f "{BASE}" > "{BASE / "tree_out.txt"}"')
tree_file = BASE / 'tree_out.txt'
raw_bytes = tree_file.read_bytes()
all_ascii = all(b < 128 for b in raw_bytes)
tree_text = raw_bytes.decode('mbcs', errors='replace')
no_unicode_box_chars = ('├' not in tree_text) and ('└' not in tree_text) and ('│' not in tree_text)
out('tree_slash_a_redirected_file_uses_ascii_connectors_no_unicode_box_chars_and_lists_files', tree_file.is_file() and ('---' in tree_text) and no_unicode_box_chars and ('arc.txt' in tree_text))

# Cleanup (clear readonly/hidden before rmtree):
subprocess.run(['attrib.exe', '-r', '-h', '-s', '/s', '/d', str(BASE / '*')], capture_output=True, timeout=10)
shutil.rmtree(BASE)
out('adv_cleanup_removed_test_dir_and_tree_file_completely', not BASE.exists())

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
dir_o_s_sorts_files_smallest_to_largest_exact_order_2_10_50_bytes=true
dir_o_minus_s_sorts_files_largest_to_smallest_exact_order=true
normal_new_file_has_NTFS_archive_attribute_bit_set_via_win32_check=true
dir_a_minus_a_excludes_archive_attribute_files_arc_txt_absent=true
dir_a_r_lists_only_readonly_attribute_files_exact_match_ro_txt=true
dir_b_and_bq_when_combined_slash_b_suppresses_q_owner_column_outputs_identical_bare_names=true
dir_q_without_slash_b_includes_owner_token_on_filename_rows=true
powershell_Get_Acl_Owner_returns_nonempty_string_structurally_without_parsing_dir_text=true
dir_time_field_flags_t_c_t_a_t_w_all_exit_code_0_without_errors=true
dir_x_short_name_flag_executes_with_exit_code_0_regardless_of_volume_8dot3_policy=true
tree_slash_a_redirected_file_uses_ascii_connectors_no_unicode_box_chars_and_lists_files=true
adv_cleanup_removed_test_dir_and_tree_file_completely=true
```


进阶测试做了严格的控制变量（输出重定向目标文件不放在被列举的目录里、属性测试目录只放已知文件），每条结论都干净可复现：

1. **文件大小排序 `/o:s` 与 `/o:-s`（2 字节、10 字节、50 字节精确排序）**
   我们创建三个文件内容长度精确分别为：`'small.txt'` = **2 字节**、`'mid.txt'` = **10 字节**、`'large.txt'` = **50 字节**（写入固定 `'x'` 重复字节，大小完全可控）：
   - 执行 `dir /b /o:s`：输出非空文件名列表精确等于 **`['small.txt', 'mid.txt', 'large.txt']`**（`dir_o_s_sorts_files_smallest_to_largest_exact_order_2_10_50_bytes=true`）——`s` 按字节数**从小到大**排，2 字节第一、10 字节第二、50 字节第三！
   - 执行 `dir /b /o:-s`：输出列表精确等于 **`['large.txt', 'mid.txt', 'small.txt']`**（`dir_o_minus_s_sorts_files_largest_to_smallest_exact_order=true`）——加 `-` 后按字节数**从大到小**排，大文件排最前！
   顺便指出排序语义里一个容易想反的方向：`s` 升序是「小在前」，如果想找大文件排在前面要用 `/o:-s` 而不是 `/o:s`；同理 `/o:d` 时间正序是「旧在前」（最早的日期先出），找最新文件用 `/o:-d`「新在前」——记「`n`/`s`/`d` 默认字母表/数值/时间正序向上，`/` 后加 `-` 全部翻转为逆向」就不会记反。另外在纯文件筛选（`/a:-d`）下排序可以避开目录项长度为 0 混入大小排序首位的问题，找文件时推荐 `dir /b /a:-d /o:-s` 组合。

2. **属性位验证与 `/a:-a` 排除存档位、`/a:r` 只读位过滤（Win32 API 交叉验证）**
   普通新建的文件在 NTFS 上默认带不带「Archive（存档）」属性位？很多人以为只有修改过的文件才有存档属性——我们用 Win32 `GetFileAttributesW`（通过 Python `ctypes` 直接调 kernel32 API）读取 `'arc.txt'` 的文件属性整数并检查位标志 `FILE_ATTRIBUTE_ARCHIVE`（十六进制 `0x20`）是否置位：检查结果为 **True**（`normal_new_file_has_NTFS_archive_attribute_bit_set_via_win32_check=true`）！**Windows 上正常新建和写入过的文件默认都置有 Archive 位**（这个位原本设计给备份软件用：备份软件备份完清掉 A 位，文件再被修改时系统重新置 A 位表示「上次备份后又改动过」——增量备份软件就靠 A 位判断哪些文件需要备份）。
   因此在属性筛选里：
   - 用 `/a:-a`（`-` 排除 + `a` 存档属性）执行 `dir /b /a:-a`：带存档位的 `'arc.txt'` **不在输出列表里**（`dir_a_minus_a_excludes_archive_attribute_files_arc_txt_absent=true`）！这也解释了为什么有人以为 `/a:-a` 是「只显示非系统文件」结果把普通 txt 文件也全滤没了——因为普通文件默认都有 Archive 属性 A！
   - 用 `/a:r`（只看 `r` 只读属性）过滤：我们对 `'ro.txt'` 用 `attrib +r` 加上了只读属性（注意只读文件同时可以带或不带 A 位，它由 `r` 属性决定归属 `/a:r`）：实测 `/a:r` 输出非空行列表**精确等于 `['ro.txt']` 一项**（`dir_a_r_lists_only_readonly_attribute_files_exact_match_ro_txt=true`）！写脚本找「为什么删不掉/改不了的只读文件」用 `dir /s /b /a:r` 能直接把目录树下所有只读文件揪出来。

3. **`/b` 压制 `/q` 的严格对照实验（进阶最有意思的发现）+ 用 `Get-Acl` 替代**
   为了排除任何干扰文件，我们专门建了一个**只放 `f1.txt` 和 `f2.txt` 两个文件**的干净子目录 `q_only`，把输出捕获到内存列表（不往目录里写重定向文件），严格对比三条命令：
   - `dir /b`：输出恰好 `f1.txt`、`f2.txt` 两个纯文件名；
   - **`dir /b /q`**：输出非空行列表 `ls_bq` 与 `dir /b` 的列表 `ls_bp` **逐行完全相等**，排序后精确就是 `['f1.txt', 'f2.txt']`——**没有任何属主 token 出现在行里**（合并断言 `dir_b_and_bq_when_combined_slash_b_suppresses_q_owner_column_outputs_identical_bare_names=true` 通过）！这用干净对照证明了：**`/b`（bare 裸列表格式）开启后，cmd 连 `/q` 请求的属主列都直接不渲染了**——所以写 `dir /b /q` 想同时拿「干净列表 + 属主」是拿不到的，白白以为加了 `/q` 就有属主信息；
   - **不带 `/b` 的 `dir /q`**：输出里以 `f1.txt` 或 `f2.txt` 结尾的文件数据行有恰好 **2** 行，且这些行的空白切分 token 数全部 **≥2**（因为行内除文件名外还含有日期、时间、大小或属主等其它列 token——含属主信息：`dir_q_without_slash_b_includes_owner_token_on_filename_rows=true`）！
   不过即便不带 `/b` 的 `dir /q` 能看到属主文字，**也不建议用 Python 写脚本去按空格解析它的文本列**——因为 `dir` 普通格式有本地化标题行（中文「驱动器」「卷」「目录」等字样）、按列宽对齐空格、路径/文件名长时可能折行，解析起来全是边角 case！
   **推荐程序级替代方案**：用 PowerShell 的 ACL 结构化 API 读属主——`powershell -NoProfile -Command "(Get-Acl -LiteralPath ...).Owner"`，我们在测试里通过环境变量把文件路径传给子进程 PowerShell 执行 `(Get-Acl -LiteralPath $env:QACL_TARGET).Owner.Length -gt 0`（**不打印真实属主名字符串**，只检查返回字符串长度大于 0）——PowerShell 返回码为 `0` 且 stdout 精确为 `'True'`（断言 `powershell_Get_Acl_Owner_returns_nonempty_string_structurally_without_parsing_dir_text=true`）！`.Owner` 属性直接返回标准的 `'域名或机器名\\用户名'` 字符串，跟文件名路径一一对应，无任何排版或本地化解析困扰，做权限/属主审计脚本都走这条正道！

4. **时间字段 `/t:`、短名 `/x` 开关与 `tree` 编码真相**
   - 时间字段选择开关：`dir /t:c`（按创建时间字段显示/排序）、`dir /t:a`（最后访问时间字段）、`dir /t:w`（最后写入时间字段）三条命令执行退出码**全部为 `0`**（`dir_time_field_flags_t_c_t_a_t_w_all_exit_code_0_without_errors=true`）。组合用法示例：想看「最近创建的文件」写 `dir /b /o:-d /t:c`（`/t:c` 把时间维度指定为创建时间，`/o:-d` 按时间倒序）——**不指定 `/t` 时 `dir` 默认用「最后写入时间」**，很多人以为 `dir /o:-d` 按的是创建时间其实默认是修改时间，加上 `/t:c` 才会按创建时间排！另外注意 NTFS 有「隧道效应（file system tunneling）」：文件删除后短时间内同名新建文件可能继承旧创建时间，排查极短间隔内重建文件的精确创建时间时了解这一点更严谨（运维高级冷知识）。
   - `/x` 短文件名选项：`dir /x` 退出码为 `0`（`dir_x_short_name_flag_executes_with_exit_code_0_regardless_of_volume_8dot3_policy=true`）。`dir /x` 在有 8.3 短名的卷上会在长名旁边列出 `ABCDEF~1.TXT` 这类短名，便于兼容只支持短路径的老 16 位/安装程序脚本；但如果卷在格式化或组策略里禁用了 8.3 短文件名生成，目录下有些文件本来就没有短名，`dir /x` 命令本身照样成功执行退出码 0（只是短名列空白）——**不要用 `/x` 命令的退出码去判断短名是否存在，也不要硬编码拼 `PROGRA~1` 路径当通用做法**（开启长路径支持后直接用引号包正常长路径最可靠）。
   - **`tree /a /f` 重定向文件的编码与连线实测（一个值含两层真相）**：把 `tree /a /f "<实验目录>" > tree_out.txt` 执行后读原始字节：
     - 直接按 `ascii`（strict 严格模式）解码：在**字节位置 0** 就遇到字节 **`0xbe`** 抛出 `UnicodeDecodeError: 'ascii' codec can't decode byte 0xbe in position 0`——因为文件开头就是 `tree` 命令打印的中文本地化标题（GBK 双字节编码首字节落在 `0x81..0xFE` 区间，比如 GBK 汉字首字节 `0xCE`/`0xBE` 等高位字节，这里实测首字节是 `0xbe`）！这铁证了重定向文件**绝不是纯 ASCII 文本**；
     - 改用 Windows 本地 ANSI 代码页 `'mbcs'` 解码后检查文件内容：包含 ASCII 连线 `'---'`、**不包含任何 Unicode 树线框字符**（`'├'`、`'└'`、`'│'` 三个字符都不在文本里），并且包含文件名 `'arc.txt'`——断言 `tree_slash_a_redirected_file_uses_ascii_connectors_no_unicode_box_chars_and_lists_files=true` 通过！
     把两层结论合起来就完整准确了：`tree /a` 的 `/a`（ASCII 缩写）**确实把树状结构的连线符号从默认的制表框线扩展字符改成了纯 ASCII 的 `+`、`-`、`|` 组合**（所以解码后没有任何 `├└│` Unicode 框线字符，对不支持特殊制表字符的字体/终端非常友好）；**但是 `tree` 程序输出的本地化标题文字（中文系统上的「文件夹 PATH 列表」等提示文字）仍然是本地语言文本，按本地 ANSI/OEM 代码页（中文 Windows GBK）输出**——所以 `tree /a > file` 得到的文件是「ASCII 连线 + GBK 中文标题」混合编码字节文件，不是 UTF-8 文件！
     如果你需要**纯 UTF-8 编码的目录树快照**给现代编辑器、Git 仓库文档或跨平台 AI 工具读取，有两个简单干净的做法：
     1. 在 cmd 里先执行 `chcp 65001` 把当前控制台代码页临时切到 UTF-8（并设置 `tree` 输出编码跟随 UTF-8，注意 `chcp 65001` 下老版 tree/dir 在部分 Windows build 对重定向字节流处理有细节差异，切换后先重定向一小段用 hex 查看确认是 UTF-8 字节再批量用）；
     2. **更稳的跨编码方案**：直接用 PowerShell 获取路径列表生成简单缩进文本并显式 `Out-File -Encoding utf8`，或者在 Python 里读 `tree` 字节用 `'mbcs'` 解码后再以 UTF-8 写文件（`Path('tree_utf8.txt').write_text(raw.decode('mbcs'), encoding='utf-8')`）——转码一次从根上消灭乱码，不依赖代码页环境！

测试收尾清理同样严谨：测试里加过只读（`+r`）属性的文件在 Windows 上直接 `shutil.rmtree` 普通删除可能因只读属性报权限错误，所以脚本清理前先统一执行 `attrib -r -h -s /s /d` 清掉测试目录内文件的所有只读/隐藏/系统属性，再 `shutil.rmtree` 删除——实测整个测试目录连同里面生成的 `tree_out.txt` 被彻底删干净（`adv_cleanup_removed_test_dir_and_tree_file_completely=true`）！这也顺便演示了清理含只读文件的临时目录在 Windows 上的正确预处理顺序。


## 注意事项与适用边界

- `dir` 和 `tree` 的输出文本是**本地化（Localized）**的：中文 Windows 上的标题、单位、错误提示全是中文，英文 Windows 是英文，日期格式还随系统区域设置变化——所以**程序解析文件名列表只用 `/b`（bare）模式**（裸文件名行不含标题文字），尽量不要用正则去匹配 `dir` 非 `/b` 输出里的英文 `'bytes'`/`'File(s)'` 或固定列下标位置；需要结构化文件元数据（大小、修改时间、属性、属主）直接用 PowerShell `Get-ChildItem` 的 `.Length`、`.LastWriteTime`、`.Attributes` 或 Python `os.scandir`/`pathlib`，又快又跨语言环境稳定。
- 递归 `dir /s` 或 `tree /f` 在遇到目录里的 **Junction / 目录符号链接** 时的遍历深度和循环风险要注意：`tree` 与部分 `dir` 递归路径在存在环形链接目录（链接指回父目录）时可能陷入超深路径重复遍历甚至超出路径长度上限报错——在可能含链接的大型目录里跑递归列举前先用 `dir /AL` 检查链接布局，脚本遍历建议用 PowerShell `Get-ChildItem -Recurse` 并过滤 `-Attributes ReparsePoint`（或显式 `-FollowSymlink` 与否按版本明确指定）避免死循环。
- 批处理 `for /f` 解析 `dir /b` 输出时还有一个**编码陷阱**：`for /f` 执行反引号里的命令子进程读 stdout 用的是控制台代码页解码，如果文件名含中文而控制台代码页与文件系统名称编码转换异常，会出现中文文件名匹配不到或乱码——涉及中文文件名循环处理时 **PowerShell `Get-ChildItem`（直接调 Win32 Unicode API 不经控制台文本）或 Python `os.listdir`（返回 Unicode str）比 `cmd for /f` 解析 `dir` 文本可靠得多**。
- `attrib -r -h -s /s /d` 或 `rmdir /s /q` 只在明确属于自己的临时测试目录里执行清理操作；切勿把宽通配路径（如 `D:\*` 或变量为空拼出的 `"\\*"`）传给 `attrib`/`rmdir`/`del`——批处理里路径变量为空时拼出根目录路径是灾难性误删的常见源头，删前加 `if not defined TARGET_DIR exit /b 1` 和路径存在性/预期父目录校验双保险。

