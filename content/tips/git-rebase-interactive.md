---
title: git rebase -i 非交互自动化实测：GIT_SEQUENCE_EDITOR 改写待办单、reword/squash/drop
slug: git-rebase-interactive
summary: 实测用序列编辑器非交互执行 rebase 的合并改写与顺序调整。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-10'
publishedAt: '2026-12-10'
tags:
- git
- git-workflow
- cli
- troubleshooting
---

`git rebase -i`（交互式 rebase） normally 会弹出一个编辑器让你改一张待办清单（todo）：每行 `pick <短哈希> <提交说明>`，你可以把某行改成 `reword`（改说明）、`squash` / `fixup`（合并提交）、`drop`（删掉提交），或者调整行的先后顺序来重排提交顺序。

在人工终端里这当然好用，但在脚本、CI 或自动化工具里没人帮你敲编辑器保存退出，一跑 `git rebase -i` 就卡死在等待输入怎么办？答案是 Git 专门留给自动化的两个环境变量：
- `GIT_SEQUENCE_EDITOR`：控制「谁来编辑那张 rebase 待办清单（todo 文件）」。把它设成你自己的脚本，Git 会把 todo 文件路径作为参数传给你的脚本，脚本改完文件保存退出，Git 就按你改好的清单执行（不需要任何人工按键）。
- `GIT_EDITOR`：控制「遇到要编辑提交说明时弹哪个编辑器」（比如 `reword` 新说明、`squash` 合并说明文件）。

这篇全部在隔离临时仓库里用 Python 写好两个编辑器脚本，通过真实 `git rebase -i` 非交互地实测 `drop`、`fixup`、`reword`、`squash`、重排提交、`edit` 暂停后 amend 再继续，以及编辑器失败时的安全保护行为。所有验证都核对提交数、文件树和树对象哈希（Tree Hash），结果完全确定可复现。

## 操作与核心参数

非交互执行 git rebase -i 的原理与命令骨架（Windows / Linux 通用思路）：

```bash
# 核心机制：Git 调用 GIT_SEQUENCE_EDITOR 时形如执行 "你的编辑器命令" "git-rebase-todo文件路径"
# 只要这个命令把传入的最后一个参数（todo 文件）读出来修改后再原路径写回并退出码 0，Git 就按修改后的清单执行！

# 待办单里的常用动作关键字（脚本按行替换行首 pick 为以下关键字即可）：
# pick   <sha> <msg>  保留并按原样应用该提交（默认）
# reword <sha> <msg>  保留提交内容（文件树不变），但修改提交说明（会触发 GIT_EDITOR 编辑说明文件）
# edit   <sha> <msg>  应用该提交后【暂停】rebase，让你可以 git commit --amend 修补内容，再 git rebase --continue
# squash <sha> <msg>  把该提交合并进前一个提交，并【保留/合并两者的提交说明】（默认合并说明文本）
# fixup  <sha> <msg>  把该提交合并进前一个提交，但【丢弃自己的提交说明】，只保留前一个提交的说明（纯非交互压提交最干净！）
# drop   <sha> <msg>  丢弃该提交及其带来的文件变更

# 环境变量设置示例（bash；Windows Python 中直接往 subprocess env 字典写同样字符串最稳）：
#   export GIT_SEQUENCE_EDITOR='python /path/to/edit_todo.py'
#   export GIT_EDITOR=true          # reword/squash 时不弹交互编辑器，接受当前/合并后的说明文件内容
#   git rebase -i <base-commit>     # base-commit 是 todo 列表起点（不含 base-commit 本身，它之后所有提交进 todo 单）

# 清单中行的顺序 = 提交被应用的先后顺序（从上到下：先执行的写在上面， oldest -> newest）！
```

| Todo 动作 / 环境变量 | 执行语义 | 本机实测结果 |
|---|---|---|
| `GIT_SEQUENCE_EDITOR` 环境变量 | 指定编辑 rebase todo 文件的程序；Git 调用它并把 todo 文件路径作为参数附加传入。返回非零则 rebase 中止不动分支 | 设置自定义 Python 脚本改写 pick 为 drop/fixup 后 rebase 返回 0；故意让 sequence editor 退出 1 时 rebase 非零退出且 HEAD SHA 完全未变 |
| `drop` 动作 | 把该行对应提交从移植列表中剔除（连同它引入的文件改动一起不应用） | 对 `commit two`（唯一新增 `f2.txt`）设 drop 后，新历史中无 `commit two` 主题且工作区没有 `f2.txt` |
| `fixup` vs `squash` | `fixup` 把文件变更并入前一个保留提交，**丢弃**当前提交说明；`squash` 并入前一个提交但**合并保留双方说明**（配 `GIT_EDITOR=true` 接受默认合并文本） | 对 commit four 用 fixup：f3、f4 文件改动都在、主题保留为前一个 `commit three`；改用 squash：合并提交说明里同时含 `commit four` 与 `commit five` |
| `reword` 与 `GIT_EDITOR` | 只改提交说明不改文件快照：先经 sequence editor 标 reword，再调用 `GIT_EDITOR` 编辑 commit message 文件 | reword 后新提交哈希变化但 `HEAD^{tree}` 树哈希与之前**完全相等**，新主题与新增正文行均出现在提交说明里 |
| `edit` 暂停 + `--amend` + `--continue` 与顺序颠倒 | todo 中从上到下依次应用；遇到 `edit` 应用完该提交后停下（`.git/rebase-merge` 存在），执行 `--continue` 继续剩余行 | 把三个提交反序并把首行设为 `edit` 后停在预期提交；amend 加文件后 `--continue` 干净完成，最终提交顺序确为反序 |

## 基础实测：用 Python 编辑器脚本非交互完成 drop、fixup 与 reword 三组操作

脚本在当前空沙盒目录生成 3 个辅助 Python 程序：改写 todo 的序列编辑器（把含 `commit four` 的行从 `pick` 改成 `fixup`、把含 `commit two` 的行改成 `drop`）、改写提交说明文件的 `reword` 编辑器（写入固定新主题和正文行）以及一个直接 `sys.exit(1)` 的失败序列编辑器。随后在含 1 个基础提交加 4 个连续文件提交的临时 Git 仓库里用 `GIT_SEQUENCE_EDITOR` 与 `GIT_EDITOR` 环境变量真实执行 `git rebase -i` 并检查结果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, pathlib, os, sys

root = pathlib.Path.cwd().resolve()

def write_helper(name, code):
    p = root / name
    p.write_text(code, encoding='utf-8', newline=chr(10))
    return p

seq_code = (
    "import sys, pathlib" + chr(10) +
    "p = pathlib.Path(sys.argv[-1])" + chr(10) +
    "lines = p.read_text(encoding='utf-8').splitlines()" + chr(10) +
    "out = []" + chr(10) +
    "for ln in lines:" + chr(10) +
    "    if ln.startswith('pick ') and 'commit four' in ln:" + chr(10) +
    "        ln = 'fixup ' + ln[5:]" + chr(10) +
    "    elif ln.startswith('pick ') and 'commit two' in ln:" + chr(10) +
    "        ln = 'drop ' + ln[5:]" + chr(10) +
    "    if not ln.startswith('#'):" + chr(10) +
    "        out.append(ln)" + chr(10) +
    "p.write_text(chr(10).join(out) + chr(10), encoding='utf-8')" + chr(10)
)
seq_edit = write_helper('seq_edit.py', seq_code)

fail_seq = write_helper('fail_seq.py', 'import sys' + chr(10) + 'sys.exit(1)' + chr(10))
reword_code = (
    "import sys, pathlib" + chr(10) +
    "p = pathlib.Path(sys.argv[-1])" + chr(10) +
    "p.write_text('rewritten subject via editor' + chr(10)*2 + 'Added body detail line.' + chr(10), encoding='utf-8')" + chr(10)
)
reword_editor = write_helper('reword_editor.py', reword_code)

pyexe = sys.executable.replace(chr(92), '/')
def qpath(p):
    return '"' + str(p.as_posix()) + '"'

base_env = dict(os.environ)
base_env['GIT_CONFIG_NOSYSTEM'] = '1'
base_env['GIT_CONFIG_GLOBAL'] = str(root / '.gitconfig-sandbox')

def git(cwd, *args, env_extra=None, check=True):
    env = dict(base_env)
    if env_extra:
        env.update(env_extra)
    r = subprocess.run(['git', *args], cwd=cwd, env=env, capture_output=True, timeout=60)
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r

repo = pathlib.Path('repo')
git('.', 'init', '-b', 'main', 'repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false'),('gc.auto','0')]:
    git(repo, 'config', k, v)

(repo / 'base.txt').write_bytes(b'base\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'base root')
base_sha = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()

for name, fname, msg in [('1','f1.txt','commit one'),('2','f2.txt','commit two'),('3','f3.txt','commit three'),('4','f4.txt','commit four')]:
    (repo / fname).write_bytes((f'content {name}\n').encode('utf-8'))
    git(repo, 'add', fname)
    git(repo, 'commit', '-m', msg)

env1 = {'GIT_SEQUENCE_EDITOR': f'{pyexe} {qpath(seq_edit)}', 'GIT_EDITOR': 'true'}
r_rb1 = git(repo, 'rebase', '-i', base_sha, env_extra=env1, check=False)
print('rebase_i_sequence_editor_rc_zero=' + str(r_rb1.returncode == 0))
total_commits = int(git(repo, 'rev-list', '--count', 'HEAD').stdout.decode().strip())
subjects = git(repo, 'log', '--format=%s', f'{base_sha}..HEAD').stdout.decode().splitlines()
top_subject = git(repo, 'log', '-1', '--format=%s').stdout.decode().strip()
print('after_drop_and_fixup_commit_count_is_3=' + str(total_commits))
print('dropped_commit_file_absent_and_subject_gone=' + str((not (repo / 'f2.txt').exists()) and 'commit two' not in subjects))
print('fixup_keeps_both_files_and_target_subject=' + str((repo / 'f3.txt').exists() and (repo / 'f4.txt').exists() and 'commit four' not in subjects and top_subject == 'commit three'))
print('clean_worktree_after_rebase_i=' + str(git(repo, 'status', '--porcelain').stdout.decode().strip() == ''))

tree_before = git(repo, 'rev-parse', 'HEAD^{tree}').stdout.decode().strip()
head_before = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()
seq_rw_code = (
    "import sys, pathlib" + chr(10) +
    "p = pathlib.Path(sys.argv[-1])" + chr(10) +
    "lines = [l for l in p.read_text(encoding='utf-8').splitlines() if not l.startswith('#')]" + chr(10) +
    "for i, ln in enumerate(lines):" + chr(10) +
    "    if ln.startswith('pick '):" + chr(10) +
    "        lines[i] = 'reword ' + ln[5:]" + chr(10) +
    "        break" + chr(10) +
    "p.write_text(chr(10).join(lines) + chr(10), encoding='utf-8')" + chr(10)
)
seq_reword = write_helper('seq_reword.py', seq_rw_code)
env2 = {'GIT_SEQUENCE_EDITOR': f'{pyexe} {qpath(seq_reword)}', 'GIT_EDITOR': f'{pyexe} {qpath(reword_editor)}'}
r_rb2 = git(repo, 'rebase', '-i', 'HEAD~1', env_extra=env2, check=False)
tree_after = git(repo, 'rev-parse', 'HEAD^{tree}').stdout.decode().strip()
head_after = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()
msg_after = git(repo, 'log', '-1', '--format=%B').stdout.decode('utf-8')
print('reword_rc_zero_and_new_commit_sha=' + str(r_rb2.returncode == 0 and head_after != head_before))
print('reword_preserves_exact_tree_hash=' + str(tree_before == tree_after))
print('reword_subject_and_body_updated=' + str('rewritten subject via editor' in msg_after and 'Added body detail line.' in msg_after))

head_pre = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()
env3 = {'GIT_SEQUENCE_EDITOR': f'{pyexe} {qpath(fail_seq)}'}
r_fail = git(repo, 'rebase', '-i', 'HEAD~1', env_extra=env3, check=False)
head_post = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()
print('failing_sequence_editor_nonzero_HEAD_unchanged=' + str(r_fail.returncode != 0 and head_pre == head_post))

assert total_commits == 3 and tree_before == tree_after and r_rb2.returncode == 0
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
rebase_i_sequence_editor_rc_zero=True
after_drop_and_fixup_commit_count_is_3=3
dropped_commit_file_absent_and_subject_gone=True
fixup_keeps_both_files_and_target_subject=True
clean_worktree_after_rebase_i=True
reword_rc_zero_and_new_commit_sha=True
reword_preserves_exact_tree_hash=True
reword_subject_and_body_updated=True
failing_sequence_editor_nonzero_HEAD_unchanged=True
```

![git rebase -i 非交互自动化实测：GIT_SEQUENCE_EDITOR 改写待办单、reword/squash/drop 终端实测输出截图](/images/git-rebase-interactive-output.png)

先看第一组 drop + fixup 联合移植：序列编辑器脚本读入 todo 文件后逐行处理，把 `commit four` 那行前缀改成 `fixup`、把 `commit two` 那行前缀改成 `drop`，写回文件后退出码 0（脚本里设 `GIT_EDITOR` 为 `true` 兜底任何需要编辑器却不希望阻塞的步骤）。执行 `git rebase -i <base_sha>` 后 `rebase_i_sequence_editor_rc_zero=True`（非交互全程零人工干预跑完退出码为 0）。

结果数字分毫不差：原来基础提交加 4 个业务提交共 5 个提交，现在 `rev-list --count HEAD` 只剩 `3` 个（`after_drop_and_fixup_commit_count_is_3=3`：基础 root 1 个 + commit one 1 个 + 合并了 four 的 commit three 1 个）！验证细节全部对上：
- 被 `drop` 的 `commit two` 标题不在提交列表里，它新建的 `f2.txt` 文件在磁盘上也**不存在**（`dropped_commit_file_absent_and_subject_gone=True`）；
- 被 `fixup` 合并的 `commit four` 自己的标题从日志里消失了（保留的是前一个目标提交 `commit three` 的标题），但它带来的文件变更 **`f4.txt` 和 `f3.txt` 两个文件都完好地保存在合并后的这一个提交里**（`fixup_keeps_both_files_and_target_subject=True`）；
- 结束后工作区 `git status --porcelain` 为空，没有任何残留未提交文件或 rebase 状态（`clean_worktree_after_rebase_i=True`）。
`fixup` 和 `squash` 在文件合并效果上完全一样（都是把当前提交的快照变更揉进前一个提交），唯一差别就在提交说明：`fixup` 直接丢掉后面这笔的说明最省事，`squash` 会把两笔说明拼一起（进阶有实测）。

第二组 `reword` 展示了一个非常漂亮底层的验证方式：执行前记录 `HEAD` 提交哈希和 `HEAD^{tree}`（本次提交快照对应的 **Git 树对象哈希**）。用 `reword` 加上我们的 `GIT_EDITOR` 脚本写入新说明后：提交哈希确实变了（因为提交说明是 commit 对象哈希计算输入的一部分，改说明必然改 commit SHA：`reword_rc_zero_and_new_commit_sha=True`），但 **树对象哈希 `tree_before == tree_after` 完全相等**（`reword_preserves_exact_tree_hash=True`）！这从 Git 底层数据结构证明了「reword 只动元数据说明文字、**一个比特的文件内容都没碰**」。同时新主题 `rewritten subject via editor` 与新增正文 `Added body detail line.` 都在 `%B` 完整提交说明里（`reword_subject_and_body_updated=True`）。

最后两行测「序列编辑器失败」的安全护栏：把 `GIT_SEQUENCE_EDITOR` 换成一个直接退出码 1 的脚本再跑 `git rebase -i`，Git 调用它拿到非零退出码后**立刻中止 rebase 启动**，rebase 命令返回非零且执行前后的 `HEAD` 提交哈希**一字不差完全相同**（`failing_sequence_editor_nonzero_HEAD_unchanged=True`）。这个特性让你可以放心在自定义编辑器脚本里写前置检查逻辑（例如检查 todo 单里不能含某类提交，不满足就打印原因退出 1），不会把仓库搞成半截 rebase 状态。

在 Windows 上用 Python 传编辑器命令字符串有两个实操要点：第一，给 Git 的 `GIT_SEQUENCE_EDITOR` 命令字符串里，可执行程序路径和脚本路径用**正斜杠 `/`**（把 `sys.executable` 里的反斜杠替换掉，避免 Git 调 sh 解析时反斜杠被当转义符吃掉）；第二，路径外层用双引号包住防空格。这样无论机器装在 `Program Files` 还是用户目录下，Git 的 sh 都能准确找到你的 Python 和脚本文件。

## 常见报错与排查对照

自动化 git rebase -i 时常见卡点与故障原因速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本里跑 `git rebase -i` 命令挂起不动，超时后被杀死 | 没有设置 `GIT_SEQUENCE_EDITOR`（或只设了 `GIT_EDITOR` 而没设前者），Git 弹出了默认 vi/nano 编辑器在等人工按键 | 自动化脚本必须显式同时设置 `GIT_SEQUENCE_EDITOR`（改 todo 单）和 `GIT_EDITOR`（改提交说明）为非交互命令（如下方 `true` 或自定义脚本） |
| reword 或 squash 时卡死在编辑器界面，或者改了说明没生效 | todo 单动作已正确触发说明编辑步骤，但 `GIT_EDITOR` 没设置或设置成了阻塞程序，或者编辑器脚本写错了路径 | 若希望接受 Git 预填的默认合并说明文本，把 `GIT_EDITOR` 设为 `'true'`（POSIX sh 空操作成功命令，Git 会用 sh 调它所以内置可用）；若要自定义说明用脚本写该文件 |
| 用 `squash` 合并后弹出的说明文件里还残留 `#` 注释行或奇怪文本 | squash 默认把几个提交的说明拼在一起，并用 `#` 开头列出提示说明（注释行默认会被 Git cleanup 规则过滤，但若改了 cleanup 配置可能保留） | 自动化场景想要干净的单条固定说明，优先用 `fixup`（保留目标说明）或后续一次 `git commit --amend -F clean_msg.txt` 重写干净说明 |
| `rebase -i` 报 `fatal: no such path ... in HEAD` 或 `cannot rebase: You have unstaged changes` | rebase 起点 revision 写错（如分支刚 reset 过短哈希失效），或工作区有未暂存修改 | 起点传完整或有效 commit SHA（建议先 `git rev-parse` 解析确认）并确保 `git status --porcelain` 为空 |
| 在脚本中重排 todo 行顺序后提交结果顺序跟预期相反 | 把 `git log` 的显示顺序（新提交在前）误当成 todo 文件顺序 | 记住 **todo 文件从上到下是最早提交到最晚提交**（与 `git log --reverse` 顺序一致）；行顺序就是 cherry-pick 重放的先后顺序 |

## 进阶实战：重排顺序 + `edit` 暂停修补后继续，以及 `squash` 合并双提交说明

进阶脚本继续用序列编辑器自动化两类更复杂的交互流程。第一组：把 3 个提交（one、two、three）的 todo 行**反转顺序**为 three、two、one，并把第一行标成 `edit`——验证 rebase 在应用完第一个提交的树后停在中间状态，接着往工作区加一个新文件 `git commit --amend --no-edit` 修补进该提交，再执行 `git rebase --continue` 跑完剩余行，检查最终提交顺序和全部文件是否都在。第二组：用 `squash`（而不是 `fixup`）合并两个提交并设 `GIT_EDITOR=true` 接受默认拼接说明，验证合并后的提交说明里同时包含两条原始提交信息。

```python
import subprocess, pathlib, os, sys

root = pathlib.Path.cwd().resolve()
base_env = dict(os.environ)
base_env['GIT_CONFIG_NOSYSTEM'] = '1'
base_env['GIT_CONFIG_GLOBAL'] = str(root / '.gitconfig-sandbox')
pyexe = sys.executable.replace(chr(92), '/')

def write_helper(name, code):
    p = root / name
    p.write_text(code, encoding='utf-8', newline=chr(10))
    return p

seq_adv_code = (
    "import sys, pathlib" + chr(10) +
    "p = pathlib.Path(sys.argv[-1])" + chr(10) +
    "lines = [l for l in p.read_text(encoding='utf-8').splitlines() if l and not l.startswith('#')]" + chr(10) +
    "picks = ['pick ' + l[5:] for l in lines if l.startswith('pick ')]" + chr(10) +
    "picks.reverse()" + chr(10) +
    "picks[0] = 'edit ' + picks[0][5:]" + chr(10) +
    "p.write_text(chr(10).join(picks) + chr(10), encoding='utf-8')" + chr(10)
)
seq_adv = write_helper('seq_adv.py', seq_adv_code)

seq_sq_code = (
    "import sys, pathlib" + chr(10) +
    "p = pathlib.Path(sys.argv[-1])" + chr(10) +
    "lines = p.read_text(encoding='utf-8').splitlines()" + chr(10) +
    "out = []" + chr(10) +
    "for l in lines:" + chr(10) +
    "    if l.startswith('pick ') and 'commit five' in l:" + chr(10) +
    "        l = 'squash ' + l[5:]" + chr(10) +
    "    if not l.startswith('#'):" + chr(10) +
    "        out.append(l)" + chr(10) +
    "p.write_text(chr(10).join(out) + chr(10), encoding='utf-8')" + chr(10)
)
seq_squash = write_helper('seq_squash.py', seq_sq_code)

def git(cwd, *args, env_extra=None, check=True):
    env = dict(base_env)
    if env_extra:
        env.update(env_extra)
    r = subprocess.run(['git', *args], cwd=cwd, env=env, capture_output=True, timeout=60)
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r

repo = pathlib.Path('repo')
git('.', 'init', '-b', 'main', 'repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false'),('gc.auto','0')]:
    git(repo, 'config', k, v)

(repo / 'base.txt').write_bytes(b'base\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'base root')
base_sha = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()

for tag in ['one', 'two', 'three']:
    (repo / f'{tag}.txt').write_bytes(f'{tag}\n'.encode('utf-8'))
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', f'commit {tag}')

r_rb = git(repo, 'rebase', '-i', base_sha, env_extra={'GIT_SEQUENCE_EDITOR': f'{pyexe} "{seq_adv.as_posix()}"'}, check=False)
subj_at_stop = git(repo, 'log', '-1', '--format=%s').stdout.decode().strip()
in_rebase = (repo / '.git' / 'rebase-merge').exists() or (repo / '.git' / 'rebase-apply').exists()
print('edit_todo_stops_in_rebase_state=' + str(in_rebase))
print('stopped_at_subject=' + subj_at_stop)

(repo / 'amended-during-rebase.txt').write_bytes(b'amend marker\n')
git(repo, 'add', '.')
git(repo, 'commit', '--amend', '--no-edit', env_extra={'GIT_EDITOR': 'true'})
r_cont = git(repo, 'rebase', '--continue', env_extra={'GIT_EDITOR': 'true'}, check=False)
in_rebase_after = (repo / '.git' / 'rebase-merge').exists() or (repo / '.git' / 'rebase-apply').exists()
final_subjects_newest_first = git(repo, 'log', '--format=%s', f'{base_sha}..HEAD').stdout.decode().splitlines()
oldest_first = list(reversed(final_subjects_newest_first))
all_files_ok = all((repo / f'{n}.txt').exists() for n in ('one', 'two', 'three')) and (repo / 'amended-during-rebase.txt').exists()
print('rebase_continue_finishes_cleanly=' + str(r_cont.returncode == 0 and not in_rebase_after))
print('final_subjects_oldest_to_newest=' + ','.join(oldest_first))
print('all_files_and_amend_marker_present=' + str(all_files_ok))

for tag in ['four', 'five']:
    (repo / f'{tag}.txt').write_bytes(f'{tag}\n'.encode('utf-8'))
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', f'commit {tag}')

r_sq = git(repo, 'rebase', '-i', 'HEAD~2', env_extra={'GIT_SEQUENCE_EDITOR': f'{pyexe} "{seq_squash.as_posix()}"', 'GIT_EDITOR': 'true'}, check=False)
tip_msg = git(repo, 'log', '-1', '--format=%B').stdout.decode('utf-8')
print('squash_rebase_rc_zero_combines_messages=' + str(r_sq.returncode == 0 and 'commit four' in tip_msg and 'commit five' in tip_msg))
assert r_cont.returncode == 0 and r_sq.returncode == 0 and 'commit four' in tip_msg and 'commit five' in tip_msg
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
edit_todo_stops_in_rebase_state=True
stopped_at_subject=commit three
rebase_continue_finishes_cleanly=True
final_subjects_oldest_to_newest=commit three,commit two,commit one
all_files_and_amend_marker_present=True
squash_rebase_rc_zero_combines_messages=True
```

第一组展示完整的人机协同自动化「中间插手修补」流程：序列编辑器把原本 `[one, two, three]` 的三行待办反转成 `[three, two, one]` 并把第一行前缀改为 `edit`。`git rebase -i` 启动后停在第一个应用完成的提交上，rebase 状态目录存在（`edit_todo_stops_in_rebase_state=True`），此时 `git log -1` 的主题打印为 `commit three`（`stopped_at_subject=commit three`——说明停下来的正是被反转后排在最前面的那笔 three）。

趁暂停在这里，脚本往工作区写入新文件 `amended-during-rebase.txt`，执行 `git commit --amend --no-edit`（配 GIT_EDITOR=true 双保险）把这个文件**追加修补进刚刚停下的这笔提交里**，然后执行 `git rebase --continue` 让剩下两笔按清单继续重放：结果 `rebase --continue` 退出码为 0 且状态目录消失（`rebase_continue_finishes_cleanly=True`）；最终从基础提交往后的提交说明按「从最早到最新」顺序排列为 `commit three,commit two,commit one`（`final_subjects_oldest_to_newest` 字段精确输出这个顺序——**严格等于我们 todo 反转后的顺序**，证明重排确实生效）；而且 three、two、one 各自的原始文件加上新 amend 进去的文件**全部都在**（`all_files_and_amend_marker_present=True`）。

这套「todo 标 `edit` → 停下来改代码/修测试 → `commit --amend` → `rebase --continue`」的工作流，在本地批量修复一串历史提交中的错误时非常好使：不用手工一笔笔 cherry-pick，直接写一个 sequence editor 把所有需要改的提交行统一改成 `edit`，再让外层循环按暂停逐个修复后 `--continue` 即可全自动串完。

第二组对比 `fixup` 展示 `squash` 的区别：这次对 `commit five` 行写 `squash` 并把 `GIT_EDITOR` 设为 `'true'`（表示不修改编辑器预填的合并说明文件，原样接受它保存的内容）。执行成功后检查合并后顶端提交的完整说明文本：`commit four` 和 `commit five` 两个原始说明字符串**都包含在合并后的提交说明里**（`squash_rebase_rc_zero_combines_messages=True`）。所以选 `fixup` 还是 `squash` 就看你要不要保留被合并的那条提交说明：修 bug 的小碎提交通常只想并掉保留主提交说明，选 `fixup` 最干净；如果两个小提交的说明都有信息量想合成一段多行说明，`squash`（配 GIT_EDITOR=true 或自定义编辑器精简文本）正合适。

## 注意事项与适用边界

- 非交互设置 `GIT_EDITOR=true` 依赖运行环境存在 POSIX `true` 命令或 shell 内置 `true`（Git for Windows 自带 sh 内置了 `true`，本机实测可用）；如果你的自动化脚本可能在极简非 shell 环境调用，建议把 `GIT_EDITOR` 也设成一个明确的可执行程序（如 Python 直接原样退出 0 的脚本）最稳
- `GIT_SEQUENCE_EDITOR` / `GIT_EDITOR` 值里如果要带参数（如 `python script.py --flag`），Git 会把 todo/消息文件路径**追加**在整个字符串末尾——保证你的脚本通过 `sys.argv[-1]`（最后一个参数）取文件路径，不要写死 `sys.argv[1]`！本文辅助脚本统一用 `sys.argv[-1]` 正是这个原因
- 交互式 rebase（含非交互 todo 方式）会重写目标起点之后所有被重放提交的哈希：只对个人未共享分支使用；不要在多人共用分支上随便 rebase 后强推
- 自动化连续跑多个 `rebase -i` 前建议每次确认上一轮的 `.git/rebase-merge` 与 `.git/rebase-apply` 目录不存在、工作区干净；若上一轮异常中断残留状态，先执行 `git rebase --abort` 清理或查明原因后再继续

