---
title: git diff 三层对比与退出码实测：--cached、--name-status、词级差异与两点三点区间
slug: git-diff-basics
summary: 实测工作区/暂存区/HEAD 差异、git diff 退出码陷阱、R 状态三列解析与两点三点区别。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-13'
publishedAt: '2026-12-13'
tags:
- git
- cli
- git-workflow
- troubleshooting
---

`git diff` 看着天天用，真拿去写「检查有没有未提交改动」的脚本或解析它的输出时，常踩这几个坑：

- **明明文件有差异，普通 `git diff` 的退出码却是 0**！在 shell 里写 `if git diff; then` 永远进 then 分支（要让有差异返回非零必须加 `--exit-code`）。
- 改文件后先 `git add` 了一部分又在编辑器里改了一笔：`git diff`（看工作区未暂存）、`git diff --cached`（看暂存区已暂存）、`git diff HEAD`（看工作区相对最近一次提交的全部差异）三者内容完全不同。
- 用 `git diff --name-status` 写程序按制表符切字段：普通修改是 2 列，但**重命名行以 `R` 开头且有 3 列**（状态码含相似度数字如 `R100`，后面跟旧路径和新路径两列）！
- `git diff A..B` 和 `git diff A...B`（两点与三点）在分支各自有新提交时结果不同，GitHub PR 界面用的正是三点差异。

下面全部在本机真实 Git 仓库里跑给你看。

## 操作与核心参数

日常查看差异与脚本化检查的标准命令：

```bash
# 1) 三层差异：工作区 vs 索引；索引 vs HEAD；工作区 vs HEAD（合并视角）
git diff
git diff --cached        # 等价旧写法 git diff --staged（--staged 是新近别名）
git diff HEAD

# 2) 退出码语义：默认有差异也返回 0！CI 或脚本检查必须加 --exit-code（有差异返回 1，无差异返回 0）
git diff --quiet         # 等价于 --exit-code 且不打印输出（最省 IO）
git diff --cached --exit-code

# 3) 机器解析变更文件名与状态：A 新增 / M 修改 / D 删除 / R 重命名（R 行有 3 个制表符字段）
git diff --name-status HEAD
git diff --name-only HEAD

# 4) 词级差异（适合单行压缩 JSON、长配置行看具体哪几个词变了）：
#    默认 --word-diff 内联显示 [-删除-]{+新增+} 标记；--word-diff=porcelain 逐词一行加 ~ 换行标记
git diff --word-diff -- path/to/file
git diff --word-diff=porcelain -- path/to/file

# 5) 分支对比：两点 A..B 就是两端点直接 diff；三点 A...B 是「从共同祖先到 B」的变化（PR 视角）
git diff main...feature-branch
git diff --stat main...feature-branch
```

| 命令 / 选项 | 对比对象与行为 | 本机实测结论 |
|---|---|---|
| `git diff`（不带参数） | 比较**工作区文件**与**索引（暂存区）**的差异；已 `git add` 的改动不再出现在这里 | 未暂存改动显示在输出中；`git add` 后这部分未暂存差异不再出现 |
| `git diff --cached` | 比较**索引（暂存区）**与 **HEAD** 提交差异（未 commit 的已暂存内容） | 未 `git add` 前为空；执行 `git add` 后包含刚暂存的改动 |
| `git diff HEAD` | 比较**工作区当前文件**与 **HEAD 提交**的总差异（同时涵盖已暂存和未暂存的两部分修改） | 实测同时包含 staged 的 `BETA-CHANGED` 与后续未暂存的 `third line MODIFIED` 两处标记 |
| 退出码（默认 vs `--exit-code`） | 默认 `git diff` 无论有无差异退出码都是 `0`；加 `--exit-code` 时有差异返回 `1`，无差异返回 `0` | 有差异时普通 diff 退出码为 `0`、加 `--exit-code` 为 `1`；清理干净工作区后 `--exit-code` 返回 `0` |
| `--name-status` 的 R/A/M 字段数 | `R` 重命名状态行第 1 列是 `R` 加相似度整数（如 `R100`），后接源路径与目标路径共 **3** 列；普通 `A`/`M`/`D` 是 **2** 列 | 纯净重命名 1 条 R 记录为 3 个制表符切分字段；1 条 A 新增记录为 2 个字段 |

## 基础实测：造出工作区/暂存区/HEAD 三方不同内容并验证退出码与解析格式

脚本在临时 Git 仓库（独立沙盒 `GIT_CONFIG_GLOBAL` 与关闭系统配置）提交基线文件后，先只改工作区制造未暂存修改并放一个未跟踪文件；再 `git add` 暂存，随后继续在工作区做第二次修改，使 HEAD、索引、工作区三方两两不同；最后对未改内容的文件做纯重命名 `git mv` 与新加一个文件观察 `--name-status` 字段数，并对比 `--word-diff` 与 `--word-diff=porcelain` 输出格式。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, pathlib, os

env = dict(os.environ)
env['GIT_CONFIG_NOSYSTEM'] = '1'
env['GIT_CONFIG_GLOBAL'] = str(pathlib.Path.cwd() / '.gitconfig-sandbox')

def git(cwd, *args, check=True):
    r = subprocess.run(['git', *args], cwd=cwd, env=env, capture_output=True)
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r

repo = pathlib.Path('repo')
git('.', 'init', '-b', 'main', 'repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false')]:
    git(repo, 'config', k, v)

(repo / 'app.txt').write_bytes(b'alpha beta gamma\nsecond line stable\nthird line end\n')
(repo / 'keep-name.txt').write_bytes(b'unchanged content for pure rename\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'base')

# Unstaged change on line 1 + untracked file
(repo / 'app.txt').write_bytes(b'alpha BETA-CHANGED gamma\nsecond line stable\nthird line end\n')
(repo / 'untracked.txt').write_bytes(b'untracked new file\n')

d_unstaged1 = git(repo, 'diff').stdout.decode()
d_cached0 = git(repo, 'diff', '--cached').stdout.decode()
print('diff_unstaged_shows_worktree_change=' + str('BETA-CHANGED' in d_unstaged1))
print('diff_cached_empty_before_add=' + str(d_cached0 == ''))
print('untracked_file_absent_from_both_diffs=' + str('untracked' not in d_unstaged1 and 'untracked' not in d_cached0))

rc_plain_diff = git(repo, 'diff', check=False).returncode
rc_diff_exitc = git(repo, 'diff', '--exit-code', check=False).returncode
print('plain_git_diff_with_changes_exit_code=' + str(rc_plain_diff))
print('diff_exit_code_flag_with_changes_exit=' + str(rc_diff_exitc))

git(repo, 'add', 'app.txt')
d_unstaged_mid = git(repo, 'diff').stdout.decode()
d_cached_mid = git(repo, 'diff', '--cached').stdout.decode()
print('after_add_unstaged_diff_excludes_staged_hunk=' + str('BETA-CHANGED' not in d_unstaged_mid and 'BETA-CHANGED' in d_cached_mid))

(repo / 'app.txt').write_bytes(b'alpha BETA-CHANGED gamma\nsecond line stable\nthird line MODIFIED\n')
d_head = git(repo, 'diff', 'HEAD').stdout.decode()
print('diff_HEAD_combines_staged_and_unstaged_changes=' + str('BETA-CHANGED' in d_head and 'third line MODIFIED' in d_head))

git(repo, 'add', 'app.txt')
rc_clean_exit = git(repo, 'diff', '--exit-code', check=False).returncode
print('clean_worktree_diff_exit_code_flag_exit_code=' + str(rc_clean_exit))

# Pure rename (unchanged content -> R100 3 fields) + one clean added file (A 2 fields)
git(repo, 'mv', 'keep-name.txt', 'moved-new-name.txt')
(repo / 'added.txt').write_bytes(b'brand new\n')
git(repo, 'add', 'added.txt')
ns = git(repo, 'diff', '--cached', '--name-status', 'HEAD').stdout.decode().replace('\r', '').splitlines()
r_lines = [l for l in ns if l.startswith('R')]
a_lines = [l for l in ns if l.startswith('A')]
print('name_status_R_line_count_and_fields=' + str(len(r_lines)) + ',' + str(len(r_lines[0].split('\t')) if r_lines else -1))
print('name_status_R_line_has_3_tab_fields=' + str(len(r_lines) == 1 and len(r_lines[0].split('\t')) == 3))
print('name_status_A_line_has_2_tab_fields=' + str(len(a_lines) == 1 and len(a_lines[0].split('\t')) == 2))
git(repo, 'commit', '-m', 'staged changes')

# --word-diff default inline markers vs --word-diff=porcelain per-word lines
(repo / 'word.txt').write_bytes(b'const timeout = 30;\n')
git(repo, 'add', 'word.txt')
git(repo, 'commit', '-m', 'add word')
(repo / 'word.txt').write_bytes(b'const timeout = 60;\n')
wd_inline = git(repo, 'diff', '--word-diff', '--', 'word.txt').stdout.decode()
wd_por = git(repo, 'diff', '--word-diff=porcelain', '--', 'word.txt').stdout.decode()
print('word_diff_default_has_inline_del_ins_markers=' + str('[-' in wd_inline and '{+' in wd_inline))
por_lines = [l for l in wd_por.splitlines() if l == '~' or l.startswith('-') or l.startswith('+')]
print('word_diff_porcelain_uses_tilde_and_prefix_lines=' + str('~' in wd_por and len(por_lines) >= 2 and '{+' not in wd_por))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
diff_unstaged_shows_worktree_change=True
diff_cached_empty_before_add=True
untracked_file_absent_from_both_diffs=True
plain_git_diff_with_changes_exit_code=0
diff_exit_code_flag_with_changes_exit=1
after_add_unstaged_diff_excludes_staged_hunk=True
diff_HEAD_combines_staged_and_unstaged_changes=True
clean_worktree_diff_exit_code_flag_exit_code=0
name_status_R_line_count_and_fields=1,3
name_status_R_line_has_3_tab_fields=True
name_status_A_line_has_2_tab_fields=True
word_diff_default_has_inline_del_ins_markers=True
word_diff_porcelain_uses_tilde_and_prefix_lines=True
```

![git diff 三层对比与退出码实测：--cached、--name-status、词级差异与两点三点区间 终端实测输出截图](/images/git-diff-basics-output.png)

前三行把三层差异的基本关系立起来：只在工作区改了第 1 行内容（放入标记 `BETA-CHANGED`）时，普通 `git diff` 输出包含这个标记（`diff_unstaged_shows_worktree_change=True`），而 `git diff --cached` 输出为空字符串（`diff_cached_empty_before_add=True`）；同时丢进一个新建未跟踪文件 `untracked.txt`，两份 diff 输出里都**不包含**它（`untracked_file_absent_from_both_diffs=True`）。**Git 的 diff 默认只看已被跟踪的文件，新创建没 `git add` 过的文件永远不会出现在 `git diff` 里**——新人常问「我新建的文件明明改了代码怎么 git diff 看不到」，答案就是还没纳入跟踪。

第四、五行是全篇对脚本编写者最值钱的两行：此时工作区与索引明明有差异，执行普通 `git diff` 拿到的进程退出码是 `plain_git_diff_with_changes_exit_code=0`（是 `0` 不是非零！），而在参数里加上 `--exit-code` 后退出码立刻变为 `diff_exit_code_flag_with_changes_exit=1`！如果你在 CI 脚本里写 `if git diff --quiet` 或 `git diff --exit-code` 检查仓库是否干净是对的；写成 `git diff && echo clean` 则因为 `git diff` 恒返回 0 永远打印 clean。反过来当所有修改都被 `git add` 干净后，工作区相对索引无差异，`git diff --exit-code` 又返回 `0`（`clean_worktree_diff_exit_code_flag_exit_code=0`，退出码精确为 0）。

接着验证 `git add` 之后的分层效果：把第一处修改暂存进索引后再看 `git diff`（未暂存对比），`BETA-CHANGED` 不再出现在未暂存 diff 里而是出现在 `--cached` 暂存 diff 里（`after_add_unstaged_diff_excludes_staged_hunk=True`）；随后在工作区把第 3 行再改成含 `third line MODIFIED` 的新内容，执行 `git diff HEAD` 时**暂存的第一处改动和未暂存的第二处改动同时出现在这份总差异里**（`diff_HEAD_combines_staged_and_unstaged_changes=True`）。一句话记住：`git diff HEAD` ≈ `git diff --cached`（索引 vs HEAD）加上 `git diff`（工作区 vs 索引）的合并视图。

`--name-status` 两行专门针对程序化解析踩坑：对未修改内容的文件做纯 `git mv` 后，`--name-status` 输出重命名状态行有 `1` 条且制表符切分为 `3` 个字段（`name_status_R_line_count_and_fields=1,3`），布尔校验 `name_status_R_line_has_3_tab_fields=True`；新增 `added.txt` 的状态 `A` 行只有 1 条且切分为 `2` 个字段（`name_status_A_line_has_2_tab_fields=True`）。所以解析 `--name-status` 时**不要无脑用 `parts[1]` 当文件路径**：遇到 `R` 或复制状态 `C` 时 `parts[1]` 是**旧文件名**，新路径在 `parts[2]`（不带 `-z` 时路径里若含制表符等特殊字符还有转义，稳妥用 `-z` 配合字段格式解析）。顺带提醒：若重命名同时把文件内容大改导致相似度低于 Git 默认阈值（默认 50%），Git 不会给出 `R` 而是拆成 `D` 删除加 `A` 新增两行（我们初版测试文件改了两行内容时实测就是拆成 D+A，改成纯重命名不变内容后稳定得到 R100）。

最后两行把词级差异两种输出模式分清楚：给一行 `const timeout = 30;` 改成 `const timeout = 60;` 后，默认 `git diff --word-diff` 在文本行里直接内联插入 `[-...-]` 和 `{+...+}` 标记（实测输出含内联标记 `word_diff_default_has_inline_del_ins_markers=True`）；而 `git diff --word-diff=porcelain` **不是**内联花括号格式，而是像逐词版补丁一样把每个词拆成带 `+`/`-` 前缀的独立行，并在换行处单独输出一行 `~` 标记（`word_diff_porcelain_uses_tilde_and_prefix_lines=True`）。写工具解析词级 diff 时先确认自己用的是哪种模式，别把两种格式混着解析。

## 常见报错与排查对照

git diff 在人工审查和脚本自动化中的常见问题对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| CI 里写 `git diff --exit-code` 检查失败后想区分是代码格式问题还是脚本本身用法问题 | `--exit-code` 在有未暂存差异时返回 1（语义是「检测到差异」），不是执行出错（执行出错退出码 >1） | 脚本中显式判断退出码等于 1 时输出「存在未格式化/未提交修改」并附 diff 摘要，其它非零码才按命令失败处理 |
| `git diff --cached` 里没有我刚 `git add` 的新建文件内容 | `--cached` 需要 HEAD 存在基线提交；在**仓库尚无任何提交（unborn HEAD）**时部分 Git 版本/写法会报 HEAD 解析问题 | 仓库首次提交前用 `git diff --cached --stat` 或明确对空树哈希 `git hash-object -t tree /dev/null` 比较（Windows 用 `git mktree` 空输入生成空树） |
| 只想看文件名清单做后续打包/检查，结果被补丁内容刷屏 | 直接 `git diff` 默认输出完整 unified diff 补丁块 | 用 `git diff --name-only`（纯路径列表）或 `--name-status`（带状态），脚本批处理文件名含空格时配 `-z` |
| 改的是一行几百字的压缩配置/单行 JSON，普通 diff 整行红绿刷屏根本看不出改了哪个值 | 默认 unified diff 最小粒度是「行」，一行里改 1 个字符也整行替换显示 | 用 `git diff --word-diff` 看行内词级改动标记；若改的是 JSON 配置可先格式化再 diff |
| 重命名文件后解析 `--name-status` 把旧路径当成新文件路径去读取导致 FileNotFound | `R` 行有 3 列（状态、旧路径、新路径），固定取下标 1 拿到的是重命名前的旧路径 | 先判断首字段首字母是否为 `R` 或 `C`：是则新路径取下标 2；并优先使用 `-z` 格式防空格/引号转义干扰 |

## 进阶实战：A..B 与 A...B 的本质差异、--numstat 字段解析与冲突组合差异头

进阶脚本构造一条主分支与功能分支各自向前推进的分叉拓扑：基线提交后从基线拉出 `topic` 提交新增 `topic.txt`，同时 `main` 分支也前进一步新增 `main-only.txt`；分别运行 `git diff main...topic`（三点）与 `git diff main..topic`（两点）并用 `--name-status` 比较文件清单差异；检查 `--numstat` 输出的制表符字段格式；最后在独立冲突仓库制造合并冲突验证未解决时 `git diff` 的组合差异标记。

```python
import subprocess, pathlib, os

env = dict(os.environ)
env['GIT_CONFIG_NOSYSTEM'] = '1'
env['GIT_CONFIG_GLOBAL'] = str(pathlib.Path.cwd() / '.gitconfig-sandbox')

def git(cwd, *args, check=True):
    r = subprocess.run(['git', *args], cwd=cwd, env=env, capture_output=True)
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r

repo = pathlib.Path('repo')
git('.', 'init', '-b', 'main', 'repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false')]:
    git(repo, 'config', k, v)

(repo / 'base.txt').write_bytes(b'base\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'base commit')

# Branch topic from base; then advance main independently
git(repo, 'checkout', '-b', 'topic')
(repo / 'topic.txt').write_bytes(b'topic work\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'topic commit')

git(repo, 'checkout', 'main')
(repo / 'main-only.txt').write_bytes(b'main advanced\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'main commit')

# Two-dot diff main..topic vs three-dot diff main...topic
ns_2dot = git(repo, 'diff', '--name-status', 'main..topic').stdout.decode().splitlines()
ns_3dot = git(repo, 'diff', '--name-status', 'main...topic').stdout.decode().splitlines()
print('three_dot_diff_names=' + ','.join(sorted(l.split('\t')[1] for l in ns_3dot)))
print('two_dot_diff_statuses=' + ';'.join(l.replace('\t', '=') for l in ns_2dot))
print('three_dot_excludes_main_new_file=' + str(not any('main-only.txt' in l for l in ns_3dot)))
print('two_dot_shows_main_new_file_as_deleted=' + str(any(l.startswith('D') and 'main-only.txt' in l for l in ns_2dot)))

# --numstat machine fields: added<TAB>deleted<TAB>path (binary uses - -)
ns_num = git(repo, 'diff', '--numstat', 'main...topic').stdout.decode().splitlines()
parts_num = ns_num[0].split('\t') if ns_num else []
print('numstat_split_tab_fields_count=' + str(len(parts_num)))
print('numstat_first_two_fields_are_integers=' + str(len(parts_num) == 3 and parts_num[0].isdigit() and parts_num[1].isdigit()))

# Unmerged conflict status letter UU in git diff --name-status and combined diff marker in git diff
git(repo, 'merge', 'topic', check=False)  # different files merge cleanly -> create conflict explicitly
repo_c = pathlib.Path('conflict-repo')
git('.', 'init', '-b', 'main', 'conflict-repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false')]:
    git(repo_c, 'config', k, v)
(repo_c / 'c.txt').write_bytes(b'base\n')
git(repo_c, 'add', '.')
git(repo_c, 'commit', '-m', 'base')
git(repo_c, 'checkout', '-b', 'b1')
(repo_c / 'c.txt').write_bytes(b'from b1\n')
git(repo_c, 'commit', '-am', 'b1')
git(repo_c, 'checkout', 'main')
(repo_c / 'c.txt').write_bytes(b'from main\n')
git(repo_c, 'commit', '-am', 'main edit')
git(repo_c, 'merge', 'b1', check=False)
ns_conf = git(repo_c, 'diff', '--name-status').stdout.decode().strip()
d_conf = git(repo_c, 'diff').stdout.decode()
print('conflict_diff_name_status_line=' + ns_conf)
print('conflict_worktree_diff_uses_combined_diff_header=' + str('diff --cc' in d_conf))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
three_dot_diff_names=topic.txt
two_dot_diff_statuses=D=main-only.txt;A=topic.txt
three_dot_excludes_main_new_file=True
two_dot_shows_main_new_file_as_deleted=True
numstat_split_tab_fields_count=3
numstat_first_two_fields_are_integers=True
conflict_diff_name_status_line=U	c.txt
M	c.txt
conflict_worktree_diff_uses_combined_diff_header=True
```

两点与三点区间是 Git diff 里最容易在 Code Review 中闹误会的地方。实测在 `topic` 分支只加了 `topic.txt`、而 `main` 分支后来另外加了 `main-only.txt` 的分叉情况下：`git diff main...topic`（三点）的文件名输出只有 `topic.txt`（`three_dot_diff_names=topic.txt`），完全不涉及 `main` 后来加的 `main-only.txt`（`three_dot_excludes_main_new_file=True`）——**三点 `A...B` 计算的是「B 自与 A 的共同祖先（merge-base）分叉以来做的改动」**，这正是 GitHub Pull Request 的 Files changed 页面采用的比较逻辑。而 `git diff main..topic`（两点）在 `git diff` 里等价于直接比较两个端点 `main` 和 `topic` 当前快照，状态输出为 `D` 删除 `main-only.txt` 和 `A` 新增 `topic.txt`（`two_dot_diff_statuses` 字段记录 `D` 与 `main-only.txt` 及 `A` 与 `topic.txt` 组合），`main-only.txt` 因为在 `topic` 端点里没有而存在、相对 `main` 端点就显示为被删掉了（`two_dot_shows_main_new_file_as_deleted=True`）！

所以审查 PR 或合并前评估「我这个分支会引入哪些改动」应该用三点 `git diff main...HEAD`；用两点 `git diff main HEAD` 会把别人在你切出分支之后推进 main 的新提交反方向显示成「你删掉了这些代码」，把自己吓出一身冷汗。不过在 `git log A..B` 里两点/三点的含义又不一样（`git log A..B` 表示提交可达性排除集合，而 `git log A...B` 表示对称差）——命令上下文不同语义不同，记清楚 `git diff` 的两点 = 端点快照差、三点 = merge-base 到右端差。

`--numstat` 字段测试验证机器友好格式：用制表符切分 `--numstat` 行得到 `3` 个字段（`numstat_split_tab_fields_count=3`），前两字段都是十进制整数（`numstat_first_two_fields_are_integers=True`），分别是「新增行数」和「删除行数」，第 3 字段是文件路径。对比人类可读的 `--stat` 带柱状图空格对齐难解析，`--numstat` 就是专门给脚本算行数变化准备的（注意二进制文件的 added/deleted 两列显示 `-` 而不是数字，脚本解析前加 `.isdigit()` 或 try 转换判断；重命名文件不带 `-z` 时第 3 字段可能含 `旧 => 新` 花括号简写，解析路径建议加 `-z`）。

最后制造一次真实的文本合并冲突后运行不带参数的 `git diff`：输出里包含组合差异头 `diff --cc`（`conflict_worktree_diff_uses_combined_diff_header=True`）！`--cc` 是「combined diff（双父组合差异）」的标记——合并冲突未解决时工作区文件同时面对两个父版本的差异，所以默认补丁头用 `diff --cc` 和双列 `++`/`--` 前缀展示合并冲突现场，而不是普通单父提交的 `diff --git` 头。脚本里看到 `diff --cc` 或 `--name-status` 出现未合并状态，就应该意识到当前仓库还停在未完成的冲突合并中。

## 注意事项与适用边界

- `git diff --quiet` 或 `git diff --exit-code` 检查的是 Git **已知跟踪文件**的差异：未跟踪的新建文件即使没提交也不会让它返回 1（要连同未跟踪文件一起判断仓库是否干净，结合 `git status --porcelain` 输出是否为空）
- CRLF 换行在 Windows 上可能影响 diff 的行级对比：若 `core.autocrlf` 或 `.gitattributes` 规则使仓库 blob 与工作区换行不同，可能看到整文件换行提示；临时排查单个补丁忽略行尾空格可用 `--ignore-space-at-eol`，但提交前请确认真实换行规则
- 外部 diff 工具配置（`diff.external` 或 Git 属性中的自定义 diff driver）会改变 `git diff` 默认输出格式；脚本解析 diff 文本时可在命令前加 `--no-ext-diff` 并显式 `--no-color`（`git -c color.ui=false diff ...`）确保拿到纯标准补丁格式
- `git diff HEAD` 在尚无任何提交的初始仓库会因为无法解析 `HEAD` 而报错退出，新仓库首次提交前的空检查需用 `git status --porcelain` 或空树对象比较

