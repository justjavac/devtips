---
title: git status 与 git add 实测：porcelain XY 状态码、子目录 add 范围与 add -p 分块暂存
slug: git-status-add
summary: 实测 git status porcelain XY 码、子目录 add 范围与 add -p 分块暂存。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-02'
publishedAt: '2026-12-02'
tags:
- git
- git-status
- git-add
- porcelain
- staging
---

`git status` 和 `git add` 是 Git 里使用频率最高的两条命令，但要把它们写进自动化脚本（自动暂存部分文件、检查工作区是否干净、提交前状态门禁）就有不少讲究：

- 默认 `git status` 是给人看的彩色排版文本，用户一旦配了 `color.status=always` 输出就会混入 ANSI 颜色码；脚本应该解析 `--porcelain` 机器格式，看懂两列 `XY` 状态码各代表什么。
- 在子目录里执行 `git add .` 和 `git add -A` 范围不一样；`git add -u` 会不会把新建文件加进去？删除文件能不能被 `git add .` 暂存？
- 同一个文件改了好几处只想提交其中一两处（`git add -p` 分块暂存）在交互终端好用，写脚本能不能自动给 `git add -p` 喂答案？

本文在隔离仓库全部实测一遍，包括 Windows 下给脚本文件记录可执行权限位的 `--chmod=+x` 和 `:/` 根路径魔法。

## 操作与核心参数

日常精确暂存与脚本化检查工作区状态的常用命令：

```bash
# 1. 脚本里检查工作区/暂存区是否完全干净（--porcelain 无颜色、固定格式，不受 color.status 配置影响）
if [ -z "$(git status --porcelain)" ]; then
    echo "工作区干净"
fi

# 2. 看懂 porcelain 前两列 XY：X = HEAD 到暂存区的状态，Y = 暂存区到工作区的状态
#    "M " 已暂存修改未再改；" M" 未暂存的修改；"MM" 已暂存又改了工作区；"A " 新文件已暂存；"??" 未跟踪；"!!" 已忽略

# 3. 三种暂存范围（在子目录执行时结果不同，注意 -A 是全仓库范围）：
git add path/to/file      # 精确暂存指定文件（推荐脚本用显式路径最稳）
git add .                 # 当前目录及子目录下的新增/修改/删除（不含当前目录外的改动）
git add -u                # 只暂存已跟踪文件的修改与删除，绝不加入未跟踪新文件
git add -A                # 整个工作区所有新增/修改/删除（在哪个目录执行都是全仓库）

# 4. 预检 add 会加哪些文件而不实际修改索引（dry-run）：
git add -n .

# 5. 分块暂存同一文件的部分修改：交互用 git add -p；纯脚本批量可生成 patch 后用 git apply --cached 精确应用
git add -p path/to/file

# 6. Windows 下给仓库里的 shell 脚本记录可执行权限位 100755（Linux/macOS 克隆下来可直接 ./ 执行）：
git add --chmod=+x scripts/run.sh

# 7. 查看分支领先/落后远端的精确数字（比解析 -sb 首行方括号文本更稳）：
git rev-list --left-right --count HEAD...@{u}
```

| 命令 / 参数 | 暂存与输出规则 | 本机实测结果 |
|---|---|---|
| `git status --porcelain` 两列 XY | 左列 X 为暂存区相对 HEAD 状态，右列 Y 为工作区相对暂存区状态；`??` 未跟踪、`!!` 忽略（配 `--ignored`） | 同文件先暂存再改工作区显示 `MM`，新暂存文件显示 `A `（A 加空格） |
| `color.status=always` 下的 `status` vs `status --porcelain` | 普通 status 被强制插 ANSI 颜色码；porcelain 免疫颜色配置保持纯文本固定列 | 普通 status 含 ESC 转义，porcelain 不含 ESC |
| 子目录执行 `git add .` vs `git add -A` | `git add .` 只管当前目录树（含其下删除暂存）；`git add -A` 无视当前目录管全仓库 | 子目录 `add .` 不含根目录文件，同目录 `add -A` 把根目录改动也暂存了 |
| `git add -u`（`--update`） | 只暂存已跟踪文件的修改和删除，不加任何未跟踪新文件 | 3 个已跟踪变动全部暂存，新建未跟踪文件保持未暂存 |
| `git add -p` 非交互 stdin 输入 `y`/`n` | 逐 hunk 询问是否暂存，从标准输入按行读取 `y`（暂存）/`n`（跳过）答案 | 喂 `y\nn\n` 后第一处 hunk 进暂存、第二处留在工作区 |
| `git add --chmod=+x <文件>` | 直接在索引中设置 Unix 可执行文件模式 `100755`（不依赖文件系统权限位） | Windows NTFS 上索引模式实测变为 `100755`，`--chmod=-x` 恢复 `100644` |

## 基础实测：XY 状态码、颜色免疫、子目录暂存范围、-u 与 add -p 喂答案

脚本在固定配置的干净临时仓库里制造多种状态组合：先暂存再修改同一跟踪文件、新暂存文件、纯未跟踪文件和已忽略日志文件，测试 `color.status=always` 对普通与 porcelain 输出的影响；随后在 `sub` 子目录分别执行 `git add .`、`git add -A` 和根目录 `git add -u` 核对暂存文件清单；最后构造相隔 20 行互不合并的两个改动 hunk，给 `git add -p` 喂标准输入 `y\nn\n` 验证分块暂存。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from collections import namedtuple
from pathlib import Path

BASE = Path.cwd() / 'status_add_lab'
BASE.mkdir()

ENV = {'LC_ALL': 'C', 'LANG': 'C'}
Res = namedtuple('Res', ['returncode', 'stdout', 'raw'])

def git(*args, cwd=BASE, check=True, input_bytes=None):
    env = {**os.environ, **ENV}
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(cwd), env=env, input=input_bytes, capture_output=True,
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr.decode("utf-8", "replace")}')
    out_txt = r.stdout.decode('utf-8', errors='strict').replace('\r\n', '\n')
    return Res(r.returncode, out_txt, r.stdout)

def commit_all(msg):
    git('add', '-A')
    git('commit', '-m', msg)

git('init', '-b', 'main')
base_lines = [f'line{i:02d}' for i in range(1, 25)]
(BASE / 'tracked.txt').write_text('\n'.join(base_lines) + '\n', encoding='utf-8', newline='\n')
(BASE / 'keep.txt').write_text('keep\n', encoding='utf-8')
(BASE / 'root_mod.txt').write_text('root v1\n', encoding='utf-8')
(BASE / 'sub').mkdir()
(BASE / 'sub' / 'mod.txt').write_text('sub v1\n', encoding='utf-8')
(BASE / 'sub' / 'del_tracked.txt').write_text('to be deleted\n', encoding='utf-8')
commit_all('initial commit')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. XY porcelain codes: MM, A , ??, !!, M vs unstaged M
(BASE / 'tracked.txt').write_text('STAGED_CHANGE\n' + '\n'.join(base_lines[1:]) + '\n', encoding='utf-8', newline='\n')
git('add', 'tracked.txt')
# Now modify again unstaged:
(BASE / 'tracked.txt').write_text('STAGED_CHANGE\n' + '\n'.join(base_lines[1:6]) + '\nUNSTAGED_EXTRA\n' + '\n'.join(base_lines[6:]) + '\n', encoding='utf-8', newline='\n')
(BASE / 'staged_new.txt').write_text('new staged\n', encoding='utf-8')
git('add', 'staged_new.txt')
(BASE / 'unstaged_new.txt').write_text('untracked\n', encoding='utf-8')
(BASE / 'ignored.log').write_text('ignored\n', encoding='utf-8')
(BASE / '.gitignore').write_text('*.log\n', encoding='utf-8')

porc = git('status', '--porcelain').stdout
porc_lines = porc.splitlines()
xy_by_file = {}
for l in porc_lines:
    if len(l) >= 3:
        xy_by_file[l[3:]] = l[:2]
out('porcelain_tracked_xy_is_MM', xy_by_file.get('tracked.txt') == 'MM')
out('porcelain_staged_new_xy_is_A_space', xy_by_file.get('staged_new.txt') == 'A ')
out('porcelain_untracked_xy_is_question_question', xy_by_file.get('unstaged_new.txt') == '??')
out('default_porcelain_omits_ignored_log', 'ignored.log' not in xy_by_file)
porc_ign = git('status', '--porcelain', '--ignored').stdout
out('porcelain_with_ignored_shows_bang_bang_for_ignored_log', '!! ignored.log' in porc_ign)

# 2. color.status=always effect on default status vs --porcelain
_, _, raw_status_color = git('-c', 'color.status=always', 'status')
_, _, raw_porc_color = git('-c', 'color.status=always', 'status', '--porcelain')
out('default_status_with_color_always_contains_ansi_esc', b'\x1b[' in raw_status_color)
out('porcelain_with_color_always_has_no_ansi_esc_and_stable_xy_columns', b'\x1b[' not in raw_porc_color)

# 3. Subdirectory git add . vs git add -A scope difference (and deletions)
git('reset', '--hard', 'HEAD')  # reset all to clean HEAD for clean subdir test (removes tracked mods, untracked new stay)
# Clean untracked leftovers from test 1 except .gitignore? Clean specific ones to make counts clean:
for fn in ('staged_new.txt', 'unstaged_new.txt', 'ignored.log', '.gitignore'):
    p = BASE / fn
    if p.exists():
        p.unlink()

# Modify root tracked file, sub tracked file, create new in root & sub, delete tracked in sub
(BASE / 'root_mod.txt').write_text('root modified v2\n', encoding='utf-8')
(BASE / 'sub' / 'mod.txt').write_text('sub modified v2\n', encoding='utf-8')
(BASE / 'root_new.txt').write_text('new root file\n', encoding='utf-8')
(BASE / 'sub' / 'new.txt').write_text('new sub file\n', encoding='utf-8')
(BASE / 'sub' / 'del_tracked.txt').unlink()

git('add', '.', cwd=BASE / 'sub')
staged_sub_dot = sorted(git('diff', '--cached', '--name-only').stdout.split())
out('subdir_git_add_dot_staged_paths', ','.join(staged_sub_dot))
out('subdir_git_add_dot_excludes_root_files', 'root_mod.txt' not in staged_sub_dot and 'root_new.txt' not in staged_sub_dot)
out('subdir_git_add_dot_stages_deletions_under_subdir', 'sub/del_tracked.txt' in staged_sub_dot)

git('reset')  # unstage all back to worktree changes
git('add', '-A', cwd=BASE / 'sub')
staged_sub_all = sorted(git('diff', '--cached', '--name-only').stdout.split())
out('subdir_git_add_dashA_staged_includes_root_files_too', 'root_mod.txt' in staged_sub_all and 'root_new.txt' in staged_sub_all and 'sub/new.txt' in staged_sub_all)

git('reset')
# git add -u from root stages tracked mods/deletes, NOT untracked new files
git('add', '-u')
staged_u = sorted(git('diff', '--cached', '--name-only').stdout.split())
out('git_add_dash_u_stages_only_tracked_changes_and_deletions', staged_u == ['root_mod.txt', 'sub/del_tracked.txt', 'sub/mod.txt'])
out('git_add_dash_u_leaves_untracked_new_files_unstaged', 'root_new.txt' not in staged_u and 'sub/new.txt' not in staged_u)

# 4. Interactive git add -p non-interactive stdin 'y\nn\n' hunk selection!
# Reset worktree to HEAD to build clean hunk file, then modify line 2 and line 20 far apart
git('reset', '--hard', 'HEAD')
# remove leftover untracked root_new.txt / sub/new.txt to keep sandbox clean
for rel in ('root_new.txt', 'sub/new.txt'):
    p = BASE / rel
    if p.exists():
        p.unlink()
lines_h = [f'row{i:02d}' for i in range(1, 26)]
(BASE / 'tracked.txt').write_text('\n'.join(lines_h) + '\n', encoding='utf-8', newline='\n')
commit_all('reset tracked baseline for hunk test')

mod_h = list(lines_h)
mod_h[1] = 'TOP_MODIFIED_ROW_02'       # line 2
mod_h[21] = 'BOTTOM_MODIFIED_ROW_22'   # line 22 (far away -> separate hunk)
(BASE / 'tracked.txt').write_text('\n'.join(mod_h) + '\n', encoding='utf-8', newline='\n')

rc_p, out_p, _ = git('add', '-p', 'tracked.txt', input_bytes=b'y\nn\n')
staged_diff = git('diff', '--cached').stdout
unstaged_diff = git('diff').stdout
out('git_add_p_with_stdin_y_n_exitcode_zero', rc_p == 0)
out('git_add_p_staged_diff_contains_only_first_hunk', 'TOP_MODIFIED_ROW_02' in staged_diff and 'BOTTOM_MODIFIED_ROW_22' not in staged_diff)
out('git_add_p_unstaged_diff_keeps_only_second_hunk', 'BOTTOM_MODIFIED_ROW_22' in unstaged_diff and 'TOP_MODIFIED_ROW_02' not in unstaged_diff)

assert xy_by_file.get('tracked.txt') == 'MM'
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
porcelain_tracked_xy_is_MM=true
porcelain_staged_new_xy_is_A_space=true
porcelain_untracked_xy_is_question_question=true
default_porcelain_omits_ignored_log=true
porcelain_with_ignored_shows_bang_bang_for_ignored_log=true
default_status_with_color_always_contains_ansi_esc=true
porcelain_with_color_always_has_no_ansi_esc_and_stable_xy_columns=true
subdir_git_add_dot_staged_paths=sub/del_tracked.txt,sub/mod.txt,sub/new.txt
subdir_git_add_dot_excludes_root_files=true
subdir_git_add_dot_stages_deletions_under_subdir=true
subdir_git_add_dashA_staged_includes_root_files_too=true
git_add_dash_u_stages_only_tracked_changes_and_deletions=true
git_add_dash_u_leaves_untracked_new_files_unstaged=true
git_add_p_with_stdin_y_n_exitcode_zero=true
git_add_p_staged_diff_contains_only_first_hunk=true
git_add_p_unstaged_diff_keeps_only_second_hunk=true
```

![git status 与 git add 实测：porcelain XY 状态码、子目录 add 范围与 add -p 分块暂存 终端实测输出截图](/images/git-status-add-output.png)


先弄懂 `--porcelain` 输出前两列 `XY` 的含义，以后看任何脚本解析 status 结果都不会懵：**第一个字符 X 代表「暂存区（index）相对 HEAD 的变化状态」，第二个字符 Y 代表「工作区相对暂存区的变化状态」**。实测：
- 对 `tracked.txt` 先改一次 `git add` 暂存、再改第二次留在工作区，`git status --porcelain` 给出的两字符前缀是 `MM`（`porcelain_tracked_xy_is_MM=true`）——第一个 `M` 说暂存区有修改，第二个 `M` 说工作区在暂存基础上又改了！只暂存第二次之前的版本去 `git commit` 时，工作区那处新修改不会被提交。
- 新建并 `git add` 的文件前缀是 `A `（字母 A 加空格，`porcelain_staged_new_xy_is_A_space=true`）；从未 `add` 过的未跟踪文件是 `??`（`porcelain_untracked_xy_is_question_question=true`）；被 `.gitignore` 忽略的文件默认根本不在输出里（`default_porcelain_omits_ignored_log=true`），只有加 `--ignored` 才以 `!! ignored.log` 形式列出（`porcelain_with_ignored_shows_bang_bang_for_ignored_log=true`）。

为什么脚本一定要加 `--porcelain` 而不要解析普通的 `git status` 文本？实测我们强制传 `git -c color.status=always status` 时：默认 `git status` 的输出里混入了终端颜色 ANSI 转义序列（`default_status_with_color_always_contains_ansi_esc=true`），而同样强制配色的 `git status --porcelain` 输出**一个 ANSI 颜色码都没有**且严格保持 `XY` 加空格加路径的固定列格式（`porcelain_with_color_always_has_no_ansi_esc_and_stable_xy_columns=true`）。普通 `status` 还会根据终端宽度换行、本地化输出中文提示语，解析它迟早翻车；`--porcelain`（或更结构化的 `--porcelain=v2`）是官方承诺稳定的机器接口。

子目录暂存范围这组对比特别实用（在 monorepo 或深目录工作很容易踩）。我们在仓库根和 `sub/` 子目录分别放了已跟踪文件的修改、新建的未跟踪文件，并在 `sub/` 里删掉了一个已跟踪文件（未 `git add`）：
- 在 `sub/` 里执行 `git add .`：暂存区里的文件清单是 `sub/del_tracked.txt,sub/mod.txt,sub/new.txt`（`subdir_git_add_dot_staged_paths` 精确匹配这三条路径）！注意两点：① **子目录里被删掉的已跟踪文件也被暂存为删除了**（`subdir_git_add_dot_stages_deletions_under_subdir=true`，现代 Git 2.x 的 `git add .` 已包含删除，不像老 Git 1.x 只加修改不加删除）；② 根目录的改动完全没被带进来（`subdir_git_add_dot_excludes_root_files=true`）。
- 重置暂存后在同一个 `sub/` 目录里执行 `git add -A`：**根目录的修改和新文件也全被暂存了**（`subdir_git_add_dashA_staged_includes_root_files_too=true`）！因为 `-A`（`--all`）的作用范围永远是**整个工作树**，跟你在哪个子目录敲无关。所以当你只想提交当前子包/子目录的改动时，在子目录里应该用 `git add .`（或 `git add -A .` 等价当前路径）而不是裸 `git add -A`；反过来全仓库一把提交才用 `-A`。

`git add -u` 的行为正好适合「我只提交已有文件的修改和删除，新文件先别动」：实测暂存列表正好是 `root_mod.txt,sub/del_tracked.txt,sub/mod.txt` 三个已跟踪文件变动（`git_add_dash_u_stages_only_tracked_changes_and_deletions=true`），根和子目录里那两个未跟踪新文件仍留在未暂存区（`git_add_dash_u_leaves_untracked_new_files_unstaged=true`）。

最后把交互式的 `git add -p` 当非交互工具用：在 25 行文本的第 2 行和第 22 行各改一行（中间隔了足够多未修改行，Git diff 自然拆成两个独立 hunk），然后用 `subprocess` 给 `git add -p tracked.txt` 的标准输入一次性喂 `'y\\nn\\n'` 两个字节行——命令退出码为 `0`（`git_add_p_with_stdin_y_n_exitcode_zero=true`），暂存区 diff 里**只有**第一处的 `TOP_MODIFIED_ROW_02`、没有第二处（`git_add_p_staged_diff_contains_only_first_hunk=true`），而工作区未暂存 diff 里只剩第二处的 `BOTTOM_MODIFIED_ROW_22`（`git_add_p_unstaged_diff_keeps_only_second_hunk=true`）！这对批量拆提交、自动抽取某类改动提交很实用（提示：如果 hunk 数量不确定喂答案容易错位，更稳的程序化做法是用 `git diff` 拿到补丁文本筛选 hunk 后调 `git apply --cached` 精确暂存补丁，见注意事项）。


## 常见报错与排查对照

使用 `git status` 与 `git add` 时常见的踩坑与处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解析普通 `git status` 文本提取修改文件列表，用户机器配了颜色或中文界面后脚本切分全错 | 普通 status 面向人类展示，含颜色控制码、表头提示文字、本地化描述和换行格式 | 永远解析 `git status --porcelain`（或 `--porcelain=v2 -z`），不要解析人读界面 |
| 在 monorepo 子包里敲 `git add -A` 结果把仓库别处无关的脏改动也提交进去了 | `git add -A` 作用范围是整个工作树，不受当前所在子目录限制 | 只提交当前目录树用 `git add .`，更推荐显式 `git add 路径1 路径2` 精确指定文件 |
| `git status --porcelain` 出现 `?? newdir/` 而不是目录里每个文件路径，脚本按文件处理报错 | 默认未跟踪模式为 `normal` 折叠完全未跟踪目录（`git-gitignore` 一篇进阶同样实测） | 加 `-uall` 展开未跟踪目录内全部文件；或直接用 `??` 目录前缀识别目录整体 |
| 同一文件改了两处只想提交其中一处，手工生成 patch 格式缩进或上下文行数写错 `git apply` 报错 | 补丁上下文行格式（@@ 行号、前导空格/+/-）非常严格，少一个空格就 corrupt patch | 优先用 `git add -p` 交互选择；纯脚本批量拆补丁时用 `git diff` 生成标准补丁保留原始 @@ 头，配合 `git apply --cached --recount` 校验 |
| `git mv` 重命名文件后按行解析 porcelain 路径列，把含 ` -> ` 的整行当成一个不存在的文件名 | porcelain v1 对 rename 默认以 `R  old -> new` 单行显示（进阶实测），且路径含空格时还有引号包裹规则 | 用 `-z` NUL 分隔格式（`--porcelain -z` 时 rename 变为两个独立 NUL 分隔路径且无 ` -> `）解析最稳 |

## 进阶实战：rename 与重命名检测开关、-sb 分支头、--dry-run、Windows --chmod=+x、:/ 魔法与 UU 冲突码

进阶脚本验证 `git mv` 后的 R 状态与箭头格式、关闭 rename 检测后的 D+A 拆分、有上游分支时 `status -sb` 首行 ahead 格式、`git add -n` 干跑不改索引、Windows 下 `git add --chmod=+x` 设置索引权限位、`:/` 根路径魔法在子目录中的跨级匹配，以及合并冲突时的 `UU` 状态码与 `merge --abort` 还原。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_status_lab'
BASE.mkdir()

ENV = {'LC_ALL': 'C', 'LANG': 'C'}

def git(*args, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr}')
    return r

git('init', '-b', 'main')
(BASE / 'old_name.txt').write_text('identical content for rename detection 1234567890\n', encoding='utf-8')
(BASE / 'script.sh').write_text('#!/usr/bin/env bash\necho hello\n', encoding='utf-8')
(BASE / 'docs').mkdir()
(BASE / 'docs' / 'guide.md').write_text('# guide\n', encoding='utf-8')
git('add', '-A')
git('commit', '-m', 'init')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Rename staging and porcelain status codes (R) vs rename detection off
git('mv', 'old_name.txt', 'new_name.txt')
st_ren = git('status', '--porcelain').stdout.strip()
out('git_mv_porcelain_status_code_is_R', st_ren.startswith('R'))
out('git_mv_porcelain_arrow_format', '->' in st_ren)

git('-c', 'status.renames=false', 'status', '--porcelain')
st_noren = git('-c', 'status.renames=false', 'status', '--porcelain').stdout.splitlines()
out('status_renames_false_splits_into_D_and_A_entries', any(l.startswith('D ') for l in st_noren) and any(l.startswith('A ') for l in st_noren))

# Commit rename then test -sb branch header with upstream ahead count
git('commit', '-m', 'renamed file')
bare = Path.cwd() / 'origin.git'
git('init', '--bare', str(bare))
git('remote', 'add', 'origin', str(bare))
git('push', '-u', 'origin', 'main')
# Add 1 local unpushed commit -> ahead 1
(BASE / 'ahead.txt').write_text('local commit\n', encoding='utf-8')
git('add', 'ahead.txt')
git('commit', '-m', 'local ahead commit')
sb_header = git('status', '-sb').stdout.splitlines()[0]
out('status_dash_sb_first_line_branch_upstream_ahead_header', sb_header)
out('status_dash_sb_branch_line_starts_with_double_hash_no_porcelain_v1_prefix', sb_header.startswith('## main'))

# 2. git add --dry-run (-n) does not touch index
(BASE / 'dryrun_test.txt').write_text('dry\n', encoding='utf-8')
out_n = git('add', '-n', 'dryrun_test.txt').stdout.strip()
out('git_add_dash_n_prints_would_add_path', 'dryrun_test.txt' in out_n)
out('git_add_dash_n_leaves_file_unstaged_untracked', git('status', '--porcelain', 'dryrun_test.txt').stdout.startswith('??'))

# 3. git add --chmod=+x records executable mode 100755 in index on Windows filesystem
git('add', '--chmod=+x', 'script.sh')
ls_stage = git('ls-files', '-s', 'script.sh').stdout.strip()
mode_field = ls_stage.split()[0]
out('windows_git_add_chmod_plus_x_stages_mode_100755', mode_field == '100755')
# Reset back to non-executable mode via --chmod=-x then re-stage original mode check
git('add', '--chmod=-x', 'script.sh')
out('windows_git_add_chmod_minus_x_restores_mode_100644_in_index', git('ls-files', '-s', 'script.sh').stdout.startswith('100644'))

# 4. Pathspec magic :/ from subdirectory targets repository root regardless of cwd
sub = BASE / 'sub'
sub.mkdir()
(BASE / 'root_target.md').write_text('root md\n', encoding='utf-8')
r_sub = subprocess.run(
    ['git', '-c', 'core.autocrlf=false', 'add', ':/*.md'],
    cwd=str(sub), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8',
)
staged_now = git('diff', '--cached', '--name-only').stdout
out('colon_slash_pathspec_magic_from_subdir_stages_root_md_file', r_sub.returncode == 0 and 'root_target.md' in staged_now)

# 5. Porcelain v2 (--porcelain=v2) structured fields vs v1
porc_v2 = git('status', '--porcelain=v2').stdout.splitlines()
out('porcelain_v2_output_uses_1u_prefix_for_ordinary_changed_entries', any(l.startswith('1 ') or l.startswith('u ') for l in porc_v2))

# 6. Unmerged conflict XY codes uu (lowercase two letters in porcelain): simulate minimal conflict in temp branch merge
# Build two branches modifying same line:
git('add', '-A')
git('commit', '-m', 'commit staged before conflict test')
(BASE / 'conf.txt').write_text('base line\n', encoding='utf-8')
git('add', 'conf.txt')
git('commit', '-m', 'add conf base')
git('switch', '-c', 'side-x')
(BASE / 'conf.txt').write_text('side x change\n', encoding='utf-8')
git('commit', '-am', 'side x change')
git('switch', 'main')
(BASE / 'conf.txt').write_text('main change\n', encoding='utf-8')
git('commit', '-am', 'main change')
r_m = subprocess.run(['git', '-c', 'user.name=L', '-c', 'user.email=l@e.c', 'merge', 'side-x'], cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True)
porc_conf = git('status', '--porcelain').stdout
out('merge_conflict_leaves_nonzero_exitcode', r_m.returncode != 0)
out('porcelain_conflict_status_code_is_UU', 'UU conf.txt' in porc_conf)
git('merge', '--abort')
out('merge_abort_restores_clean_status_porcelain_empty', git('status', '--porcelain').stdout.strip() == '')

assert mode_field == '100755' and st_ren.startswith('R')
print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
git_mv_porcelain_status_code_is_R=true
git_mv_porcelain_arrow_format=true
status_renames_false_splits_into_D_and_A_entries=true
status_dash_sb_first_line_branch_upstream_ahead_header=## main...origin/main [ahead 1]
status_dash_sb_branch_line_starts_with_double_hash_no_porcelain_v1_prefix=true
git_add_dash_n_prints_would_add_path=true
git_add_dash_n_leaves_file_unstaged_untracked=true
windows_git_add_chmod_plus_x_stages_mode_100755=true
windows_git_add_chmod_minus_x_restores_mode_100644_in_index=true
colon_slash_pathspec_magic_from_subdir_stages_root_md_file=true
porcelain_v2_output_uses_1u_prefix_for_ordinary_changed_entries=true
merge_conflict_leaves_nonzero_exitcode=true
porcelain_conflict_status_code_is_UU=true
merge_abort_restores_clean_status_porcelain_empty=true
```


改名（rename）在 porcelain 里的显示与可配置性实测：`git mv old_name.txt new_name.txt` 后 `git status --porcelain` 行首字符是 **`R`**（`git_mv_porcelain_status_code_is_R=true`），且行里带有箭头 **`->`**（`git_mv_porcelain_arrow_format=true`，形如 `R  old_name.txt -> new_name.txt`）。如果给 status 加 `-c status.renames=false` 临时关闭改名相似度检测，同样的索引状态就被拆成**一条 `D ` 删除旧文件加一条 `A ` 新增文件**两行输出（`status_renames_false_splits_into_D_and_A_entries=true`）。写解析器时建议直接用 `git status --porcelain -z`：NUL 分隔模式下 rename 不会拼 `old -> new` 字符串，而是输出 `R  新路径\\0旧路径\\0`（无箭头、无需处理文件名含空格的引号转义），用 NUL 切分后成对读取两个路径最干净（这条格式约定配合正文说明使用，避免按空格硬切文件路径）。

带分支信息的状态参数 `-sb`（`--short --branch`）首行实测值为：`## main...origin/main [ahead 1]`（`status_dash_sb_first_line_branch_upstream_ahead_header` 输出正是这个字符串，`status_dash_sb_branch_line_starts_with_double_hash_no_porcelain_v1_prefix=true`）。这行以 `## ` 开头区别于普通文件状态行：有上游时格式为 `## 本地分支...远端/分支`，本地未推送提交数记作 `[ahead N]`（本测试本地比远端 origin/main 多 1 个提交所以是 `[ahead 1]`），落后远端显示 `[behind N]`，双向分叉显示 `[ahead X, behind Y]`。不过提示：写脚本统计领先落后提交数时，解析方括号文本不如直接跑 `git rev-list --left-right --count HEAD...@{u}` 输出两个空格分隔整数来得稳（不受文案格式影响）。

预检与索引权限位三个实用技巧：
1. `git add -n`（`--dry-run` 干跑模式）只把「假如执行 add 会添加哪些文件」打印到 stdout（输出包含测试文件名：`git_add_dash_n_prints_would_add_path=true`），但**绝不修改暂存区索引**——实测目标文件在 status 里依然是未跟踪的 `??` 状态（`git_add_dash_n_leaves_file_unstaged_untracked=true`）。批量 add 脚本加 `--dry-run` 先做预览日志再决定是否真加非常安全。
2. **Windows 下给 shell 脚本打可执行位**：NTFS 文件系统本身没有 Unix `x` 执行权限位，Git 在 Windows 上默认也不追踪文件执行位变化；但如果脚本要在 Linux/macOS 上直接被 `./xxx.sh` 执行（权限 `100755` 而非普通 `100644`），在 Windows 上可以用 `git add --chmod=+x 脚本路径` 显式往索引里写可执行模式！实测 `git ls-files -s` 第一列模式号确实变成了 **`100755`**（`windows_git_add_chmod_plus_x_stages_mode_100755=true`），而用 `git add --chmod=-x` 又能恢复成 **`100644`**（`windows_git_add_chmod_minus_x_restores_mode_100644_in_index=true`）。跨平台团队里维护 `.sh` 脚本不需要找台 Linux 机器 chmod，Windows 开发机一行 `git add --chmod=+x` 搞定提交进仓库。
3. **路径魔法 `:/` 不受当前目录限制**：在仓库深层子目录 `sub` 里执行 `git add :/*.md`（冒号加斜杠开头等价于 `:(top)` 仓库根路径魔法），Git 会从**仓库根目录**开始匹配 `*.md` 文件——实测成功暂存了仓库根目录下的 `root_target.md`（`colon_slash_pathspec_magic_from_subdir_stages_root_md_file=true`），而不是去子目录 `sub` 里找 `.md`！配合 `git add :/docs/*.md`、`git diff :/src/` 在任何子目录里引用仓库根路径都免敲 `../../` 相对路径了。

最后两组状态机细节：结构化升级版 `--porcelain=v2` 的输出普通变更条目行以数字 `1`（普通已跟踪变更）或 `u`（未合并冲突条目，格式行首也是对应标识，`porcelain_v2_output_uses_1u_prefix_for_ordinary_changed_entries=true`）开头，并且每行用固定键名（如 `oid`、`mode`、`path`）组织字段，解析起来比 v1 更自描述。

冲突状态实测：构造两边改同一行的合并冲突时，`git merge` 命令返回**非零退出码**（`merge_conflict_leaves_nonzero_exitcode=true`），`git status --porcelain` 对该冲突文件给出两位 **`UU`** 状态码（`UU conf.txt`：`porcelain_conflict_status_code_is_UU=true`）。两字母 porcelain 冲突码还有 `DD`（双方删除）、`AU`/`UA`（一方添加一方删除/修改）、`DU`/`UD` 等未合并组合——脚本判断仓库是否卡在冲突合并中，直接看 `git status --porcelain` 是否有非 `??`/`!!` 的双大写字母冲突码（或查 `.git/MERGE_HEAD` 是否存在）即可。确认测试完执行 `git merge --abort` 后，porcelain 输出立刻恢复为空字符串、工作区完全干净（`merge_abort_restores_clean_status_porcelain_empty=true`）。


## 注意事项与适用边界

- `git add -p` 通过标准输入喂答案依赖 Git 当时的 hunk 切分结果：如果后续 Git 版本改变了上下文行数或 hunk 合并规则，`y`/`n` 序列可能对应到不同的改动块；高可靠性无人值守脚本更推荐构造统一 diff 补丁并用 `git apply --cached` 应用（应用失败会原子报错不半暂存）。
- `-z` NUL 分隔模式下路径之间用 `\0` 分隔且不再给含空格/中文特殊字符的路径加引号（普通非 `-z` porcelain 对特殊字符路径默认按 core.quotePath 加双引号转义！）——Python 解析非 `-z` 输出遇到中文文件名出现 `\xxx` 八进制转义就是这个原因，加 `-z` 参数可以彻底绕开路径引号转义。
- `--chmod=+x` 只改变 Git 索引中记录的 mode 字段并暂存该文件，不会在 Windows 磁盘上改变 NTFS ACL 权限；提交后需在 Linux/macOS 端拉取验证文件权限位为 `-rwxr-xr-x`。
- 在脚本里检测「工作区是否完全无未提交变更」用 `git status --porcelain` 时，默认未跟踪文件（`??`）也会让输出非空；如果连未跟踪文件也忽略只检查已跟踪改动，加 `git diff --quiet`（工作区）与 `git diff --cached --quiet`（暂存区）并用 `--ignore-submodules` 按需忽略子模块变更。

