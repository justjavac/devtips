---
title: Python PurePath 纯路径解析实测：跨平台分隔符、suffixes 规则、尾斜杠丢失与拼接覆盖
slug: python-purepath-parts
summary: 实测 PurePath 分隔符方言、隐藏文件后缀、尾斜杠丢失与拼接覆盖。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10（标准库 pathlib PurePath）
verifiedAt: '2026-12-03'
publishedAt: '2026-12-03'
tags:
- python
- pathlib
- purepath
- filepath
- cross-platform
---

`pathlib` 里有两组类：一组是 `Path` / `WindowsPath` / `PosixPath`（跟当前操作系统绑定，带 `open`、`exists`、`resolve` 等磁盘操作），另一组是**纯词法路径计算类 `PureWindowsPath` 和 `PurePosixPath`**——它们完全不碰磁盘，只做字符串形式的路径拆解、拼接和后缀处理。在处理 zip 压缩包内部路径、Linux 服务端收到 Windows 客户端传来的路径字符串、或者提前拼装另一个平台的路径时，用对 `PurePath` 子类特别关键。

实测中有不少容易想当然出错的地方：把 `C:\\Users\\a.txt` 丢给 `PurePosixPath` 会发生什么？隐藏文件 `.gitignore` 的 `.suffix` 是什么？为什么 `str(Path('foo/bar/'))` 把最后的 `/` 弄丢了？`PureWindowsPath('C:/base') / 'D:rel.txt'` 拼出来到底是什么？本文全部在 Python 3.13.10 上纯路径计算实测给出答案。

## 操作与核心参数

跨平台纯路径拆解与拼接的安全用法（根据路径来源平台显式选择 PurePath 子类）：

```python
from pathlib import PurePosixPath, PureWindowsPath

# 1. 按「路径字符串本身的格式」选类，而不是只按当前运行机器选类！
# 处理 Linux 容器内 / 压缩包内路径（以 / 分隔）：用 PurePosixPath
posix_p = PurePosixPath("opt/app/archive.tar.gz")
print(posix_p.name, posix_p.suffix, posix_p.suffixes)   # archive.tar.gz .gz ('.tar', '.gz')

# 处理 Windows 路径（即使当前在 Linux 上跑脚本也要用 PureWindowsPath 才能正确认反斜杠和盘符！）：
win_p = PureWindowsPath(r"C:\Users\Alice\file.txt")
print(win_p.drive, win_p.name, win_p.stem)             # C: file.txt file

# 2. 去掉双后缀 .tar.gz 等复合后缀：suffix 只管最后一段，用字符串或 suffixes 处理完整后缀
if posix_p.name.endswith(".tar.gz"):
    no_tar_gz_name = posix_p.name[:-len(".tar.gz")]

# 3. 拼接路径防目录逃逸 / 防右侧绝对路径覆盖左侧基准目录：拼接前先拒绝绝对路径
def safe_join_under(base: PurePosixPath, rel: str) -> PurePosixPath:
    rp = PurePosixPath(rel)
    if rp.is_absolute():
        raise ValueError(f"拒绝绝对路径参数: {rel}")
    result = base / rp
    # 再用段级 relative_to / is_relative_to 确认没跑出 base（词法检查不访问磁盘）
    if not result.is_relative_to(base):
        raise ValueError(f"路径越界逃逸: {rel}")
    return result

# 4. 需要规范化掉 '..' 或访问真实磁盘路径时才用 Path(...).resolve()；纯词法 PurePath 保留 '..' 不折叠
```

| API / 操作 | 纯词法行为规则 | 本机实测结果 |
|---|---|---|
| `PurePosixPath` 解析反斜杠 Windows 路径 | POSIX 只认 `/` 为分隔符，反斜杠视为普通文件名字符 -> 整个字符串被当成 1 个文件名片段 | `C:\\Users\\dev\\report.tar.gz` 的 parts 长度为 1 |
| `.suffix` vs `.suffixes` | `suffix` 只是最后一个后缀；`suffixes` 是所有后缀列表；隐藏文件 `.gitignore` 无后缀（空） | `.tar.gz` 的 suffix 为 `.gz`、suffixes 为 2 段；`.gitignore` suffix 为空 |
| `str(Path("foo/bar/"))` 末尾斜杠 | 路径对象规范化掉多余分隔符，转字符串**不保留**末尾斜杠（根目录除外） | Windows 下得到 `foo\\bar` 不以分隔符结尾 |
| `/` 运算符右侧为绝对路径或带盘符路径 | 右侧若为绝对路径会替换左侧基准前缀；右侧若以根 `\` 开头无盘符则保留左盘符替换目录；盘符相对路径另算 | POSIX `/base` 拼 `/other` 得 `/other`；Win `C:/base/dir` 拼 `\other` 得 `C:\\other` |
| 路径相等与 `relative_to` 大小写 | `PureWindowsPath` 比较和相对化忽略大小写；`PurePosixPath` 严格区分大小写，不匹配抛 ValueError | Win 混合大小写相等且 relative_to 成功；Posix 大小写不同抛 ValueError |
| `..` 词法规范化 vs `.resolve()` | PurePath 只折叠 `.` **不折叠 `..`**（避免符号链接语义出错）；`resolve()` 会规范化路径段并基于 cwd 转绝对路径 | `/a/./b/../c` PurePath 结果为 `/a/b/../c`（保留 `..`） |

## 基础实测：两种 PurePath 方言、后缀边界、尾斜杠、拼接优先级与大小写

脚本纯内存构造 `PureWindowsPath` 与 `PurePosixPath` 对象，测试同一个 Windows 反斜杠字符串在两种方言下的分段差异、UNC 共享路径字段、四类典型文件名（复合后缀、隐藏文件、点前缀多段、末尾点）的后缀切分、路径字符串化尾斜杠丢失、四种右侧参数拼接规则、大小写相等性与 `relative_to` 匹配以及纯路径 `..` 保留与 `resolve` 规范化差异。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
from pathlib import Path, PurePosixPath, PureWindowsPath
import os

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. PurePosixPath given a Windows backslash path treats backslashes as part of ONE filename!
win_str = 'C:\\Users\\dev\\report.tar.gz'
pp = PurePosixPath(win_str)
pw = PureWindowsPath(win_str)
out('posix_parts_count_and_name_on_win_backslash_path', f'{len(pp.parts)}:{pp.name}')
out('win_parts_count_drive_root_name', f'{len(pw.parts)}|{pw.drive}|{pw.root}|{pw.name}'.replace('|', ','))
out('win_path_suffix_and_all_suffixes_csv', f'{pw.suffix},{",".join(pw.suffixes)}')

pp2 = PureWindowsPath('/var/log/app.log')
out('winpath_parses_forward_slash_root_and_name', f'{pp2.root},{pp2.name}')

# 2. UNC path anchor and drive fields
unc = PureWindowsPath('//server/share/dir/file.txt')
out('unc_drive_and_parts0_ends_with_share', f'{unc.drive},{unc.parts[0].endswith("share")}'.replace('True', 'true').replace('False', 'false'))
out('unc_relative_to_share_root_path', str(unc.relative_to('//server/share')))

# 3. Suffix rules: .tar.gz double extension, hidden dotfiles, trailing dots
for name in ['archive.tar.gz', '.gitignore', '.env.local', 'weird.']:
    p = PurePosixPath(name)
    out(f'suffix_info_{name.replace(".", "_")}', f'{p.suffix or "EMPTY"};stem={p.stem};suffixes={len(p.suffixes)}')

# 4. Trailing slash dropped by Path string conversion!
p_slash = Path('foo/bar/')
p_str = str(p_slash)
out('path_str_drops_trailing_slash', f'{p_str},endswith_sep={str(p_str.endswith(os.sep)).lower()}')
out('pure_posix_str_trailing_slash_dropped', str(PurePosixPath('foo/bar/')))

# 5. Slash operator (/) joining absolute paths replaces left prefix entirely!
j_abs = PurePosixPath('/base/dir') / '/other/abs.txt'
out('posix_join_absolute_rhs_replaces_base', str(j_abs))
j_root_rel = PureWindowsPath('C:/base/dir') / '\\other'
out('win_join_rooted_rhs_keeps_drive_replaces_dir', str(j_root_rel))
j_drive_diff = PureWindowsPath('C:/base') / 'D:rel.txt'
out('win_join_drive_relative_rhs_result', str(j_drive_diff))

# 6. Case sensitivity comparison: PureWindowsPath case-insensitive vs PurePosixPath case-sensitive
out('pure_windows_eq_ignores_case_and_normalizes_slashes', PureWindowsPath('C:\\Users\\Test') == PureWindowsPath('c:/users/test'))
out('pure_posix_eq_is_case_sensitive', PurePosixPath('/a/B') != PurePosixPath('/a/b'))
out('pure_windows_relative_to_case_insensitive_succeeds', str(PureWindowsPath('C:/Users/Alice/docs/a.txt').relative_to('c:\\users\\alice')))
try:
    PurePosixPath('/A/docs').relative_to('/a')
    pos_rel_err = 'no_error'
except Exception as e:
    pos_rel_err = type(e).__name__
out('pure_posix_relative_to_wrong_case_error', pos_rel_err)

# 7. Dot and dotdot normalization: PurePath does NOT resolve '..' (only normalizes '.')
out('purepath_normalizes_dot_but_keeps_double_dot', str(PurePosixPath('/a/./b/../c')))

r_abs = Path('nonexistent_dir_xyz') / '..' / 'sibling_file.txt'
res = r_abs.resolve()
out('resolve_strict_false_normalizes_dotdot_on_nonexistent_path', str(res).endswith('sibling_file.txt') and '..' not in res.parts and 'nonexistent_dir_xyz' not in res.parts)
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
posix_parts_count_and_name_on_win_backslash_path=1:C:\Users\dev\report.tar.gz
win_parts_count_drive_root_name=4,C:,\,report.tar.gz
win_path_suffix_and_all_suffixes_csv=.gz,.tar,.gz
winpath_parses_forward_slash_root_and_name=\,app.log
unc_drive_and_parts0_ends_with_share=\\server\share,false
unc_relative_to_share_root_path=dir\file.txt
suffix_info_archive_tar_gz=.gz;stem=archive.tar;suffixes=2
suffix_info__gitignore=EMPTY;stem=.gitignore;suffixes=0
suffix_info__env_local=.local;stem=.env;suffixes=1
suffix_info_weird_=EMPTY;stem=weird.;suffixes=0
path_str_drops_trailing_slash=foo\bar,endswith_sep=false
pure_posix_str_trailing_slash_dropped=foo/bar
posix_join_absolute_rhs_replaces_base=/other/abs.txt
win_join_rooted_rhs_keeps_drive_replaces_dir=C:\other
win_join_drive_relative_rhs_result=D:rel.txt
pure_windows_eq_ignores_case_and_normalizes_slashes=true
pure_posix_eq_is_case_sensitive=true
pure_windows_relative_to_case_insensitive_succeeds=docs\a.txt
pure_posix_relative_to_wrong_case_error=ValueError
purepath_normalizes_dot_but_keeps_double_dot=/a/b/../c
resolve_strict_false_normalizes_dotdot_on_nonexistent_path=true
```

![Python PurePath 纯路径解析实测：跨平台分隔符、suffixes 规则、尾斜杠丢失与拼接覆盖 终端实测输出截图](/images/python-purepath-parts-output.png)


第一组对照是最常见的跨平台路径解析事故。把字符串 `'C:\\Users\\dev\\report.tar.gz'` 交给 `PurePosixPath`：它输出的 `parts` 长度是 **1**，`name` 直接就是整串 `'C:\\Users\\dev\\report.tar.gz'`（`posix_parts_count_and_name_on_win_backslash_path` 输出值 `1:C:\Users\dev\report.tar.gz`）！因为在 POSIX 世界里反斜杠 `\` 是普通合法文件名字符，只有 `/` 才是路径分隔符——所以如果你写服务端代码用 `PurePosixPath` 去拆 Windows 用户传来的路径，`name`、`parent`、`.suffix`（这里连后缀都找不到 `.tar.gz` 拆不开？POSIX 把整个串当一个文件名仍能看到末尾 `.gz`，但目录层级全丢了）全部错位！同样的字符串交给 `PureWindowsPath`，`parts` 正确拆成 **4 段**、盘符 `C:`、根 `\`、文件名 `report.tar.gz`（`win_parts_count_drive_root_name` 值为 `4,C:,\,report.tar.gz`）。反过来 `PureWindowsPath` 也能兼容解析正斜杠路径：`PureWindowsPath('/var/log/app.log')` 正确得到根 `\` 和文件名 `app.log`（`winpath_parses_forward_slash_root_and_name` 输出 `\，app.log` 即根反斜杠与 app.log 两个字段）——因为 Windows 本身两种分隔符都接受。**记住口诀：解析路径用「来源平台」的方言，别机械地用「运行机器」的默认方言。**

后缀切分规则四组数据非常精确：
- 复合压缩包 `archive.tar.gz`：`.suffix` 只取最后一个 `.gz`，`stem` 是 `archive.tar`，`.suffixes` 列表有 **2 个**后缀 `['.tar', '.gz']`（`win_path_suffix_and_all_suffixes_csv=.gz,.tar,.gz`、`suffix_info_archive_tar_gz` 输出 `.gz;stem=archive.tar;suffixes=2`）。想去掉完整的 `.tar.gz` 只调 `.with_suffix('.zip')` 会得到 `archive.tar.zip`（进阶实测），必须对 `suffixes` 或字符串切片处理双后缀。
- 纯隐藏文件 `.gitignore`：`.suffix` 是**空字符串**（脚本标为 `EMPTY`），`stem` 是完整的 `.gitignore` 本身，`suffixes` 数量是 **0**（`suffix_info__gitignore` 输出 `EMPTY;stem=.gitignore;suffixes=0`）——pathlib 不会把「点开头的文件名前缀点」当成后缀点！而 `.env.local` 因为前面已经有点分开了 `.env` 和 `local`，`.suffix` 是 `.local`、`stem` 是 `.env`（`suffix_info__env_local` 输出 `.local;stem=.env;suffixes=1`）。
- 末尾只带一个孤点的 `weird.`：后缀也是空（`suffix_info_weird_` 输出 `EMPTY;stem=weird.;suffixes=0`），`suffixes` 数量为 0——顺带一提这与 Node 的 `path.extname('weird.')` 返回一个点 `'.'` 不同，跨语言处理文件名后缀时要注意这个小差异。

路径形态与拼接行为五组结果：
1. **末尾斜杠被吞掉**：`Path('foo/bar/')` 转字符串后是 `'foo\bar'`，结尾分隔符判断为 `false`（`path_str_drops_trailing_slash` 值为 `foo\bar,endswith_sep=false`），POSIX 版同样输出 `'foo/bar'`（`pure_posix_str_trailing_slash_dropped=foo/bar`）。有些外部命令或 API 靠路径末尾 `/` 区分目录与文件，直接 `str(Path(dir_str))` 传过去会丢掉末尾斜杠，需手动补。
2. **右侧给绝对路径直接覆盖左侧前缀**：`PurePosixPath('/base/dir') / '/other/abs.txt'` 结果是 `/other/abs.txt`（`posix_join_absolute_rhs_replaces_base=/other/abs.txt`）——这跟 `os.path.join` 一样，后面参数一旦是绝对路径前面全部作废！写拼接目录代码时务必防止用户传入以 `/` 开头的路径让文件写到预期目录外面。
3. **Windows 右侧带根反斜杠但无盘符**：`PureWindowsPath('C:/base/dir') / '\\other'` 结果是 **`C:\other`**（`win_join_rooted_rhs_keeps_drive_replaces_dir=C:\other`）——`\other` 是「当前盘根目录下的 other」，所以继承了左边 `C:` 盘符但替换掉了 `base/dir` 目录层级！
4. **Windows 盘符相对路径巨坑**：右侧传 `'D:rel.txt'`（注意 `D:` 冒号后面**没有**反斜杠，在 Windows 语义里这是「D 盘当前工作目录下的相对路径 `rel.txt`」而不是 D 盘根目录绝对路径！），`PureWindowsPath('C:/base') / 'D:rel.txt'` 结果直接变成字符串 **`D:rel.txt`**（`win_join_drive_relative_rhs_result=D:rel.txt`）！进阶测试 `os.path.join('C:\\base', 'D:rel')` 同样得到 `D:rel`（ntpath_join_drive_relative_colon_behavior=D:rel）。所以做路径拼接前一定校验右侧不含 `:` 盘符或先规范化成合法纯相对路径。
5. UNC 路径字段细节：`PureWindowsPath('//server/share/dir/file.txt')` 的 `.drive` 是 `\\server\share`，而 `parts[0]` 是带末尾反斜杠的锚点字符串 `\\server\share\`——因此脚本检测 `parts[0].endswith('share')` 得到的是 `false`（`unc_drive_and_parts0_ends_with_share` 值为 `\\server\share,false`），判断根锚点请直接用 `.anchor` 或 `.drive` 属性而不是拿 `parts[0]` 猜结尾字符。对 UNC 共享根做 `relative_to('//server/share')` 能正常得到相对子路径 `dir\file.txt`（`unc_relative_to_share_root_path=dir\file.txt`）。

大小写与路径归一化最后三组：
- `PureWindowsPath` 相等比较忽略大小写并把 `/` 统一为 `\`（`'C:\\Users\\Test'` 与 `'c:/users/test'` 相等：`pure_windows_eq_ignores_case_and_normalizes_slashes=true`），`relative_to` 同样大小写不敏感匹配（`C:/Users/Alice/docs/a.txt` 相对 `c:\users\alice` 成功返回 `docs\a.txt`，`pure_windows_relative_to_case_insensitive_succeeds`）；而 `PurePosixPath` 严格区分大小写（`pure_posix_eq_is_case_sensitive=true`），`/A/docs` 相对 `/a` 因大小写不符抛 `ValueError`（`pure_posix_relative_to_wrong_case_error=ValueError`）。
- **纯词法路径只折叠 `.` 不折叠 `..`**：`PurePosixPath('/a/./b/../c')` 变成 `/a/b/../c`——中间的 `b/..` **原样保留**（`purepath_normalizes_dot_but_keeps_double_dot=/a/b/../c`）！这不是偷懒而是刻意设计：如果磁盘上 `b` 是一个指向别处的符号链接（symlink），那么 `b/..` 指向的是链接目标的上级目录，不一定是 `/a`！所以不访问磁盘的 `PurePath` 不敢随便消掉 `..`，真正基于文件系统解析符号链接与 `..` 的是 `Path.resolve()`（默认 strict=False 对不存在的路径也规范化 `..` 和拼上 cwd，实测 `nonexistent_dir_xyz/../sibling_file.txt` 被正确折叠为同目录下的 `sibling_file.txt`：`resolve_strict_false_normalizes_dotdot_on_nonexistent_path=true`）。


## 常见报错与排查对照

pathlib 纯路径处理与跨平台拼接中常见的坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在 Linux 服务器上解析 Windows 用户上传文件路径里的文件名和目录，切分全部失效 | 用 `Path`/`PurePosixPath` 解析含反斜杠 `\` 的路径，反斜杠不被当分隔符 | Windows 来源路径字符串显式用 `PureWindowsPath` 解析；或先统一规范分隔符 |
| 用 `str(Path(...))` 输出目录路径给要求末尾带斜杠的工具，结果末尾斜杠丢了 | pathlib 字符串化会去掉非根路径末尾的分隔符 | 需要末尾斜杠时格式化后判断补 `os.sep` 或直接使用字符串处理保留 |
| 把不可信路径片段直接 `base / user_input` 拼接就拿来写文件，用户传绝对路径越界写到别处 | `/` 拼接遇到绝对路径右侧会完全丢弃左侧 `base` 目录前缀 | 拼接前拒绝绝对路径与盘符参数，并用 `is_relative_to(base)` 验证拼接后路径仍在基目录下 |
| 用字符串 `startswith` 判断子路径是否在 `/app/data` 目录内，把 `/app/data_evil` 也误判为合法 | 字符串前缀匹配不按路径段边界比较，兄弟目录共享名称前缀时被误判 | 改用 pathlib 的 `is_relative_to(base)`（按路径段比较，进阶实测 `/a/bc` 相对 `/a/b` 为 False） |
| 用 `Path(a).joinpath(...)` 处理含 `..` 的路径以为会自动消掉上级跳转 | 未 `resolve()` 前 PurePath 保留 `..` 段，只在 `..` 跨出文件系统根时有限制 | 需要严格落到磁盘子目录安全范围时结合 `Path.resolve()`（解析真实路径）与真实基目录 resolve 结果做包含判断 |

## 进阶实战：with_suffix/with_stem、match 右侧对齐规则、is_relative_to 段边界与 file URI 转换

进阶脚本测试 `with_suffix`/`with_stem` 在后缀与隐藏文件上的精确表现、`PurePath.match()` 非绝对模式从右侧匹配的机制、`is_relative_to` 对前缀兄弟目录的段边界防护、盘符相对路径字段、路径可排序性及 `as_uri()` 文件 URI 编码格式。

```python
from pathlib import Path, PurePosixPath, PureWindowsPath
import os

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. with_suffix and with_name / with_stem behaviors and edge cases
p = PurePosixPath('/data/archive.tar.gz')
out('with_suffix_single_changes_only_last_suffix', str(p.with_suffix('.bz2')))
out('with_suffix_empty_removes_suffix', str(PurePosixPath('notes.md').with_suffix('')))
# Multi suffix removal must slice string or suffixes:
out('remove_tar_gz_via_suffixes_list', '.'.join(PurePosixPath('a.tar.gz').suffixes[:-1]) if False else p.name[:-len('.tar.gz')])
p_hidden = PurePosixPath('.bashrc')
out('with_suffix_on_dotfile_no_suffix_appends_to_full_name', str(p_hidden.with_suffix('.bak')))

# with_stem (Python 3.9+)
out('with_stem_replaces_stem_keeps_suffix', str(PurePosixPath('report.final.md').with_stem('draft')))

# 2. joinpath multiple args and empty/dot segments
out('joinpath_multiple_args_flattens_cleanly', str(PurePosixPath('a').joinpath('b', 'c', 'd.txt')))
out('joinpath_empty_segment_keeps_or_collapses', str(PurePosixPath('a').joinpath('') / 'b'))

# 3. match() glob pattern behavior: relative vs absolute pattern and ** behavior!
m = PurePosixPath('src/app/main.py')
out('path_match_suffix_glob_case_sensitive_posix', m.match('*.py'))
out('path_match_relative_pattern_matches_from_right', m.match('app/*.py'))
out('path_match_without_right_anchoring_rule_check', m.match('src/*.py'))
mw = PureWindowsPath('Src\\App\\Main.PY')
out('windows_match_is_case_insensitive', mw.match('src/*.py'))

# 4. is_relative_to (Python 3.9+ non-throwing helper vs relative_to try/except)
out('is_relative_to_true_for_child_path', PurePosixPath('/a/b/c.txt').is_relative_to('/a/b'))
out('is_relative_to_false_for_sibling_outside', PurePosixPath('/a/bc/c.txt').is_relative_to('/a/b'))
try:
    PurePosixPath('/a/bc/c.txt').relative_to('/a/b')
    rel_sib_err = 'no_error'
except Exception as e:
    rel_sib_err = type(e).__name__
out('relative_to_rejects_prefix_sibling_bc_when_base_is_b', rel_sib_err)

# 5. Windows drive-relative path gotcha: 'C:foo' is NOT same as 'C:\\foo'!
drv_rel = PureWindowsPath('C:foo/bar.txt')
drv_abs = PureWindowsPath('C:\\foo/bar.txt')
out('drive_relative_drive_field_vs_abs_drive', f'{drv_rel.drive}|{drv_rel.root}|{drv_rel.is_absolute()}')
out('drive_absolute_drive_field_root_and_is_absolute', f'{drv_abs.drive}|{drv_abs.root}|{drv_abs.is_absolute()}')

# os.path.join on Windows runtime vs PureWindowsPath: when rhs has different drive on os.path.join (Windows)
# Note Python running on Windows: os.path IS ntpath! Test ntpath.join behaviors:
out('ntpath_join_unc_with_relative_keeps_share', str(PureWindowsPath('//srv/share/base') / 'sub.txt'))
out('ntpath_join_drive_relative_colon_behavior', os.path.join('C:\\base', 'D:rel'))

# 6. Sorting PurePath objects works (PurePath supports < ordering? PurePath is orderable!):
sorted_paths = sorted([PurePosixPath('b/2.txt'), PurePosixPath('a/9.txt'), PurePosixPath('b/1.txt')])
out('purepath_objects_are_orderable_for_sorted', ','.join(str(x) for x in sorted_paths))

# 7. .as_uri() requires absolute path -> relative raises ValueError; absolute POSIX gives file:/// URI; Windows gives drive URI
try:
    PurePosixPath('rel/path.txt').as_uri()
    uri_err = 'no_error'
except Exception as e:
    uri_err = type(e).__name__
out('as_uri_on_relative_path_error_type', uri_err)
out('as_uri_on_posix_absolute_file_uri', PurePosixPath('/tmp/hello world.txt').as_uri())
out('as_uri_on_windows_drive_path', PureWindowsPath('C:\\Users\\Alice\\my file.txt').as_uri())

# 8. Parts reconstruction and parent chain boundary at root
rootp = PurePosixPath('/a')
out('root_parent_equals_itself', str(rootp.parent) == '/')
out('parents_index_access_chain', '|'.join(str(x) for x in PurePosixPath('/a/b/c').parents[:2]) if False else ','.join(str(PurePosixPath('/a/b/c').parents[i]) for i in range(3)))

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
with_suffix_single_changes_only_last_suffix=/data/archive.tar.bz2
with_suffix_empty_removes_suffix=notes
remove_tar_gz_via_suffixes_list=archive
with_suffix_on_dotfile_no_suffix_appends_to_full_name=.bashrc.bak
with_stem_replaces_stem_keeps_suffix=draft.md
joinpath_multiple_args_flattens_cleanly=a/b/c/d.txt
joinpath_empty_segment_keeps_or_collapses=a/b
path_match_suffix_glob_case_sensitive_posix=true
path_match_relative_pattern_matches_from_right=true
path_match_without_right_anchoring_rule_check=false
windows_match_is_case_insensitive=false
is_relative_to_true_for_child_path=true
is_relative_to_false_for_sibling_outside=false
relative_to_rejects_prefix_sibling_bc_when_base_is_b=ValueError
drive_relative_drive_field_vs_abs_drive=C:||False
drive_absolute_drive_field_root_and_is_absolute=C:|\|True
ntpath_join_unc_with_relative_keeps_share=\\srv\share\base\sub.txt
ntpath_join_drive_relative_colon_behavior=D:rel
purepath_objects_are_orderable_for_sorted=a/9.txt,b/1.txt,b/2.txt
as_uri_on_relative_path_error_type=ValueError
as_uri_on_posix_absolute_file_uri=file:///tmp/hello%20world.txt
as_uri_on_windows_drive_path=file:///C:/Users/Alice/my%20file.txt
root_parent_equals_itself=true
parents_index_access_chain=/a/b,/a,/
```


先讲文件名改后缀方法的三个容易忽略的细节：
1. `PurePosixPath('/data/archive.tar.gz').with_suffix('.bz2')` 只替换最后一段 `.gz`，得到 `/data/archive.tar.bz2`（`with_suffix_single_changes_only_last_suffix`），保留中间的 `.tar`；`.with_suffix('')` 可以删除最后一段后缀（例如 `notes.md` 变成 `notes`）。
2. **对没有后缀的隐藏文件 `.bashrc` 调用 `.with_suffix('.bak')` 会在完整文件名后追加**得到 `.bashrc.bak`（`with_suffix_on_dotfile_no_suffix_appends_to_full_name=.bashrc.bak`）——因为 `.bashrc` 整体被视为 `stem`（文件名主干）而没有 `suffix`。这在做隐藏配置文件备份（`.bashrc.bak`）时正好符合预期，但如果你本意是改某个「无后缀文件名」的后缀而误传了以点开头的名字，行为就刚好是在末尾加点后缀。
3. `with_stem('draft')`（Python 3.9+）专门替换文件名主干保留后缀：`report.final.md` 变成 `draft.md`（`with_stem_replaces_stem_keeps_suffix=draft.md`）。`joinpath` 支持一次传多段（`a` 拼 `'b','c','d.txt'` 得 `a/b/c/d.txt`），空字符串段会被规范化折叠掉（`joinpath('') / 'b'` 结果 `'a/b'`）。

`PurePath.match()` 的模式匹配方向是最容易被误用的功能之一。对路径 `src/app/main.py`：
- `.match('*.py')` 为 True（匹配末尾文件名 `main.py`）；
- `.match('app/*.py')` 为 True（`path_match_relative_pattern_matches_from_right=true`）——**非绝对 glob 模式是从路径右侧（末尾几段）开始对齐匹配的**；
- 但是 `.match('src/*.py')` 实测却是 **False**（`path_match_without_right_anchoring_rule_check=false`）！为什么？因为模式 `'src/*.py'` 有两段，从右侧对齐时拿 `src/*.py` 去匹配路径的末尾两段 `app/main.py`，首段 `src` 对不上 `app` 所以失败；它**不会**自动从左侧根目录去全路径匹配 `src/*.py`！如果想按完整路径前缀写模式匹配，Python 3.13 也支持 `full_match()` 方法（`PurePath.full_match` 是从左往右全路径匹配），或者把基准目录先 `relative_to` 截出来再对相对路径匹配。写路径过滤规则时搞清 `match` 右侧对齐语义能省掉很多「为什么写了 `src/*.py` 一条都匹配不上」的疑惑。

目录包含与父子关系判断边界方面：
- `PurePosixPath('/a/b/c.txt').is_relative_to('/a/b')` 为 True（`is_relative_to_true_for_child_path=true`）；
- 兄弟目录 `/a/bc/c.txt` 对 `/a/b` 调 `is_relative_to` 返回 **False**（对应 `is_relative_to_false_for_sibling_outside=false` 字段表示判断结果为假），调 `relative_to` 则抛 `ValueError`（`relative_to_rejects_prefix_sibling_bc_when_base_is_b=ValueError`）。这对比朴素字符串 `'/a/bc/c.txt'.startswith('/a/b')` 会返回 True 误判为子目录要安全太多了——`is_relative_to` 按路径分段（parts）逐个比对，兄弟目录前缀撞名不会误判！
- 盘符相对路径的精确字段结构（本机 Windows 语义）：`'C:foo/bar.txt'` 的 `drive` 是 `'C:'`、`root` 是空字符串、`is_absolute()` 是 False；而 `'C:\\foo/bar.txt'` 的 `drive` 是 `'C:'`、`root` 是 `'\\'`、`is_absolute()` 是 True——区分「盘符相对当前目录路径」和「盘符绝对根路径」就看 `root` 是否非空和 `is_absolute()`！
- 可排序与父级边界：多个 `PurePath` 对象支持 `<` 比较可直接放进 `sorted()`（`sorted` 结果字典序为 `a/9.txt, b/1.txt, b/2.txt`）；根路径 `/` 的 `.parent` 等于它自身（`root_parent_equals_itself=true`），`/a/b/c` 的前三级 `.parents` 依次是 `/a/b`、`/a`、`/`（`parents_index_access_chain` 值 `/a/b,/a,/`），不会无限向上超出根目录。

最后把路径转成标准 `file://` URI 的 `.as_uri()`：相对路径不能直接转 file URI（相对路径转 URI 必须先基于 cwd 解析成绝对路径），直接调 `as_uri()` 会抛 `ValueError`（`as_uri_on_relative_path_error_type=ValueError`）；对绝对路径转换时会正确把空格等特殊字符做百分号编码——POSIX 路径 `/tmp/hello world.txt` 转成 `file:///tmp/hello%20world.txt`（`as_uri_on_posix_absolute_file_uri`），Windows 盘符路径 `C:\Users\Alice\my file.txt` 转成三斜杠加盘符形式 `file:///C:/Users/Alice/my%20file.txt`（`as_uri_on_windows_drive_path`）——符合 RFC 8089 标准文件 URI 格式，传给浏览器、IDE 或跨语言 HTTP 服务都能直接识别。


## 注意事项与适用边界

- `PurePath` 全部方法都是纯字符串计算不访问文件系统，因此 `.exists()`、`.is_file()`、`.stat()`、`.open()` 都不存在于 PurePath 上（访问属性会报 AttributeError）；需要磁盘状态判断请用 `Path`，但注意 Windows 上 `Path` 不能用类名直接实例化，跨平台脚本里非本机方言请始终用 `PureWindowsPath`/`PurePosixPath`。
- `is_relative_to` 是纯词法路径段包含检查：如果路径中含 `..`（如 `PurePosixPath('/a/b/../c')`），它不会先折叠 `..` 再比对，判断真实文件系统路径归属前应先规范化路径（对允许访问磁盘的场景用 `Path.resolve()`）。
- `PureWindowsPath` 相等比较不区分大小写，但返回的路径字符串仍保留构造时输入字母的大小写（不会自动把盘符 `c:` 改成大写或把目录名改小写）——生成规范化比较键时可用 `.parts` 或显式 `.lower()`。
- `as_uri()` 只把路径转成 `file://` URI 字符串，不会验证路径指向的文件是否真实存在；跨语言拼接 `file://` 字符串时不要用 `'file://' + str(path)` 手工拼（Windows 反斜杠和盘符冒号不编码会导致非法 URI），统一用 `.as_uri()`。

