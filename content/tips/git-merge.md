---
title: git merge 合并策略实测：fast-forward、--no-ff、--squash 与 --no-commit 撤销边界
slug: git-merge
summary: 实测 git merge 快进、no-ff 与 squash 差异及 no-commit 中止与 ours 策略。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-04'
publishedAt: '2026-12-04'
tags:
- git
- git-merge
- squash
- fast-forward
- branch
---

把特性分支合回主干时，`git merge` 默认行为、`--no-ff` 和 `--squash` 三条路产生的提交图、暂存区状态、分支祖先关系完全不同。很多团队争论「合并到底用 merge 还是 squash」之前，先搞清楚一件事：**`git merge --squash` 根本不产生合并提交，甚至不会让仓库进入合并（merging）状态**——它只把对方分支相对分叉点的改动全部塞进你的暂存区和工作区，然后袖手旁观等你手动 `git commit`。

本文在隔离临时仓库固定提交时间戳，构造「直线未分叉分支」「分叉历史」「两个并行侧分支」和「待归档旧分支」等场景，用 `git rev-list --parents` 数父提交个数、检查 `.git/MERGE_HEAD` 文件是否存在、比对合并前后 `HEAD^{tree}` 树哈希等硬指标，把每种合并模式的真实状态变化全部实测一遍。全程只做无冲突文件改动，专注合并策略本身的行为边界。

## 操作与核心参数

按团队分支模型选用对应合并方式的常用命令：

```bash
# 1. 默认合并：目标分支能快进就直接移动分支指针（不产生 merge commit），分叉时自动创建合并提交
git switch main
git merge feature/login

# 2. 强制创建合并节点保留分支拓扑（即使能快进也留一个两父 merge commit）
git merge --no-ff feature/login -m "merge feature/login into main"

# 3. 只允许快进合入（CI 严格线性历史检查用：分叉时不做任何改动直接非零退出）
git merge --ff-only feature/login

# 4. 压缩合并：把特性分支多个提交压成当前暂存区改动，不自动 commit、不产生 merge commit
git merge --squash feature/login
git diff --cached --stat          # 先检查压进来哪些文件改动
git commit -m "feat: combine feature/login changes"

# 5. 想人工审核合并结果再决定提交或撤销：加 --no-commit 暂停在提交前
git merge --no-ff --no-commit feature/login
git diff --cached                 # 人工核对合并内容、跑测试
git merge --continue              # 确认无误完成合并提交
# 或者：git merge --abort         # 不满意在 commit 前干净撤销回合并前状态

# 6. 合并已确认要废弃归档的分支但完全保留主干文件内容（记录祖先关系，不拿对方任何文件）
git merge -s ours feature/deprecated -m "archive deprecated branch without taking its files"
```

| 合并方式 | 提交与状态行为 | 本机实测结果 |
|---|---|---|
| 默认 `git merge`（分支未分叉） | 直接 fast-forward 快进移动当前分支指针，不生成新合并提交 | 合并后 HEAD 等于分支 tip，父提交数仍为 1，merge commit 增量 0 |
| `git merge --no-ff` | 即使能快进也强制创建一个双亲合并提交保留分支合并痕迹 | HEAD 不等于分支 tip，新提交父提交数为 2 |
| `git merge --squash` | 把对方改动放进工作区和暂存区后**停止**，不自动提交也不进入 merging 状态 | HEAD 不变，`MERGE_HEAD` 不存在，改动已在暂存区可正常 git add/commit |
| 分叉历史默认 `git merge` | 目标分支与来源分支已分叉时做三方合并生成两父 merge commit，不要求 pull 配置 | 自动产生 2 父合并提交，工作区干净，两边文件都在 |
| `--no-ff --no-commit` 后 `merge --abort` | 暂停在未提交合并状态时可用 `--abort` 撤销回合并前；一旦 commit 就不能靠 abort 撤销 | MERGE_HEAD 文件清除，HEAD 与合并前一致，工作区恢复干净 |
| `git merge -s ours <分支>` | 记录合并祖先关系，但合并结果树 100% 采用当前分支原有内容 | 树哈希与合并前完全相同，对方分支成为祖先，对方文件未进入工作区 |

## 基础实测：三种合并模式的提交图、HEAD 变化与暂存区状态

脚本在临时仓库中依次构建一条可快进的 `feat-ff` 分支、一条需要 `--no-ff` 的 `feat-noff` 分支、一条含 2 个提交的 `feat-squash` 分支以及两条互有独立提交的分叉分支，逐项执行默认 merge、`--no-ff`、`--squash` 后手动提交、分叉默认合并与重复合并，并打印 HEAD 对比、父提交数、暂存区文件列表与 `MERGE_HEAD` 状态。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'merge_lab'
BASE.mkdir()

BASE_ENV = {
    'LC_ALL': 'C', 'LANG': 'C',
    'GIT_AUTHOR_DATE': '2026-11-16T10:00:00+08:00',
    'GIT_COMMITTER_DATE': '2026-11-16T10:00:00+08:00',
    'GIT_EDITOR': 'true',
}

def git(*args, check=True, env_extra=None):
    env = dict(os.environ)
    env.update(BASE_ENV)
    if env_extra:
        env.update(env_extra)
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env=env, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

def commit_file(name, content, msg, hour):
    (BASE / name).write_text(content, encoding='utf-8', newline='\n')
    git('add', name)
    d = f'2026-11-16T{hour:02d}:00:00+08:00'
    git('commit', '-m', msg, env_extra={'GIT_AUTHOR_DATE': d, 'GIT_COMMITTER_DATE': d})

def rev(spec):
    return git('rev-parse', spec).stdout.strip()

def parents_count(spec='HEAD'):
    line = git('rev-list', '--parents', '-n', '1', spec).stdout.strip()
    return len(line.split()) - 1

git('init', '-b', 'main')
commit_file('base.txt', 'base\n', 'root commit on main', 9)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Fast-forward merge on linear (non-diverged) branch
git('switch', '-c', 'feat-ff')
commit_file('ff.txt', 'ff feature\n', 'feat-ff add ff.txt', 10)
ff_tip = rev('HEAD')
git('switch', 'main')
merges_before = int(git('rev-list', '--merges', '--count', 'HEAD').stdout.strip())
git('merge', 'feat-ff')
out('ff_default_merge_head_equals_branch_tip', rev('main') == ff_tip)
out('ff_default_merge_parents_count', parents_count('main'))
merges_after = int(git('rev-list', '--merges', '--count', 'HEAD').stdout.strip())
out('ff_default_merge_merge_commit_count_delta', merges_after - merges_before)

# 2. --no-ff forces a merge commit even when branch could fast-forward
git('switch', '-c', 'feat-noff')
commit_file('noff.txt', 'noff content\n', 'feat-noff add noff.txt', 11)
noff_tip = rev('HEAD')
git('switch', 'main')
git('merge', '--no-ff', 'feat-noff', '-m', 'merge no-ff branch')
out('no_ff_merge_head_differs_from_branch_tip', rev('main') != noff_tip)
out('no_ff_merge_parents_count', parents_count('main'))
out('no_ff_tree_contains_both_ff_and_noff_files', (BASE / 'ff.txt').is_file() and (BASE / 'noff.txt').is_file())

# 3. --squash applies changes to worktree and index WITHOUT committing
git('switch', '-c', 'feat-squash')
commit_file('sq_a.txt', 'part A\n', 'squash part 1 add sq_a', 12)
commit_file('sq_b.txt', 'part B\n', 'squash part 2 add sq_b', 13)
sq_branch_tip = rev('feat-squash')
git('switch', 'main')
head_before_squash = rev('HEAD')
r_sq = git('merge', '--squash', 'feat-squash')
out('squash_merge_exitcode_zero', r_sq.returncode == 0)
out('squash_leaves_HEAD_unchanged_no_auto_commit', rev('HEAD') == head_before_squash)
staged_files = git('diff', '--cached', '--name-only').stdout.split()
out('squash_staged_files_in_index', ','.join(sorted(staged_files)))
out('squash_merge_head_file_absent_not_in_merge_state', not (BASE / '.git' / 'MERGE_HEAD').exists())
out('squash_commits_originally_two', git('rev-list', '--count', f'{head_before_squash}..{sq_branch_tip}').stdout.strip() == '2')

# Commit squashed changes using git's default squash commit message via GIT_EDITOR=true
git('commit', env_extra={'GIT_EDITOR': 'true'})
msg_line1 = git('log', '-1', '--format=%s').stdout.strip()
out('squash_default_commit_message_starts_with_marker', msg_line1.startswith('Squashed commit of the following'))
out('squash_manual_commit_parents_count_single_parent', parents_count('HEAD'))
out('squash_result_tree_contains_sq_files', (BASE / 'sq_a.txt').is_file() and (BASE / 'sq_b.txt').is_file())

# 4. Diverged history default git merge creates two-parent merge commit without pull.ff config error
git('switch', '-c', 'side-div', head_before_squash)
commit_file('div_side.txt', 'side div change\n', 'side-div commit on separate branch', 14)
git('switch', 'main')
commit_file('div_main.txt', 'main div change\n', 'main diverged commit', 15)
git('merge', 'side-div', '-m', 'merge diverged side into main')
out('diverged_default_merge_creates_two_parent_merge_commit', parents_count('HEAD') == 2)
out('diverged_merge_result_clean_worktree', git('status', '--porcelain').stdout.strip() == '')
out('diverged_merge_has_files_from_both_sides', (BASE / 'div_side.txt').is_file() and (BASE / 'div_main.txt').is_file())

# 5. Merging an already merged branch is a no-op
head_before_repeat = rev('HEAD')
r_up = git('merge', 'side-div')
out('merge_already_merged_branch_head_unchanged', rev('HEAD') == head_before_repeat)
out('merge_already_merged_stdout_is_already_up_to_date', r_up.stdout.strip() == 'Already up to date.')

assert parents_count('HEAD') == 2 or rev('HEAD') == head_before_repeat
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ff_default_merge_head_equals_branch_tip=true
ff_default_merge_parents_count=1
ff_default_merge_merge_commit_count_delta=0
no_ff_merge_head_differs_from_branch_tip=true
no_ff_merge_parents_count=2
no_ff_tree_contains_both_ff_and_noff_files=true
squash_merge_exitcode_zero=true
squash_leaves_HEAD_unchanged_no_auto_commit=true
squash_staged_files_in_index=sq_a.txt,sq_b.txt
squash_merge_head_file_absent_not_in_merge_state=true
squash_commits_originally_two=true
squash_default_commit_message_starts_with_marker=true
squash_manual_commit_parents_count_single_parent=1
squash_result_tree_contains_sq_files=true
diverged_default_merge_creates_two_parent_merge_commit=true
diverged_merge_result_clean_worktree=true
diverged_merge_has_files_from_both_sides=true
merge_already_merged_branch_head_unchanged=true
merge_already_merged_stdout_is_already_up_to_date=true
```

![git merge 合并策略实测：fast-forward、--no-ff、--squash 与 --no-commit 撤销边界 终端实测输出截图](/images/git-merge-output.png)


第一组 fast-forward 实验确认了「直线推进时不留痕迹」：当 `main` 自分岔后没有自己的新提交，`git merge feat-ff` 默认直接把 `main` 指针快进到 `feat-ff` 的提交上——合并后 `main` 的 HEAD 与分支 tip 哈希完全相等（`ff_default_merge_head_equals_branch_tip=true`），最新提交依然只有 **1 个父提交**（`ff_default_merge_parents_count=1`），整个分支上的 merge commit 数量增量是 **0**（`ff_default_merge_merge_commit_count_delta=0`）。所以如果你希望项目历史是「一条干净的直线、看不出功能分支分叉合并过程」，分支没分叉时默认 merge 天然就是直线；但如果你希望每个功能合入都在提交图里留下一个清晰的分支节点，直线快进就把这个边界「抹平」了。

`--no-ff`（no fast-forward）就是专门用来保留这个边界的开关：即使分支本可以快进，加上 `--no-ff` 后合并也强制创建一个合并提交——合并后 `HEAD` 不等于来源分支 tip（`no_ff_merge_head_differs_from_branch_tip=true`），新提交的父提交数变成 **2**（`no_ff_merge_parents_count=2`，第一父是原主干 HEAD，第二父是被合分支 tip），合并结果树同时包含两个分支带来的文件（`no_ff_tree_contains_both_ff_and_noff_files=true`）。以后出线上问题需要整体回滚某个功能合入时，两父 merge commit 可以用 `git revert -m 1 <合并提交SHA>` 一次性撤销整个功能分支引入的改动。

`--squash` 这组五行结果是本文最容易被误解的重点，请逐行看：
1. 命令本身退出码是 `0`（`squash_merge_exitcode_zero=true`），但**当前分支 `HEAD` 一点都没变，没有自动产生任何新提交**（`squash_leaves_HEAD_unchanged_no_auto_commit=true`）。
2. 来源分支上原有的 **2 个提交**（`squash_commits_originally_two=true`）的净文件改动全部合并进了当前工作区并且**已经放进了暂存区 index**：暂存文件列表正是 `sq_a.txt,sq_b.txt`（`squash_staged_files_in_index`）。
3. `.git` 目录下**没有 `MERGE_HEAD` 文件**（`squash_merge_head_file_absent_not_in_merge_state=true`）——说明 Git 根本不认为你正处于「合并进行中」状态！这一点直接决定了：你不能对 squash 使用 `git merge --continue`（会报没有正在进行的合并），只需要像普通改代码一样执行一次普通的 `git commit` 即可。
4. 手动 `git commit`（不传 `-m`、用 GIT_EDITOR=true 接受 Git 默认模板）后：默认提交说明首行以 `Squashed commit of the following:` 开头并列出被压扁提交的历史标题清单（`squash_default_commit_message_starts_with_marker=true`），而这个新提交**只有 1 个父提交**（`squash_manual_commit_parents_count_single_parent=1`），是普通单父提交而非 merge commit，文件都完整进入结果树（`squash_result_tree_contains_sq_files=true`）。
代价也很明确：因为不是 merge commit（来源分支 tip 没有成为新提交的父提交），**Git 不会认为来源分支已经被合并进了主干**——之后如果对 `main` 再做 `git branch -d feat-squash` 安全删除分支，Git 会拒绝并提示 `not fully merged`（要用 `-D` 强删），而且下次再把同一来源分支 merge/squash 进主干时，已 squash 过的旧改动可能会再次参与差异计算引发重复冲突。适合「特性分支一次性合入后即弃用删除、追求主干单线提交历史」的工作流。

分叉历史与重复合并两点：
- 当两条分支各有独立提交已经分叉时，直接 `git merge` 默认**直接做三方合并生成双父合并提交**（`diverged_default_merge_creates_two_parent_merge_commit=true`），工作区干净（`diverged_merge_result_clean_worktree=true`）且双方文件都在（`diverged_merge_has_files_from_both_sides=true`）。注意这和 `git pull` 不同：`pull` 拉远端分叉时会因 `pull.ff`/`pull.rebase` 未配置而拒绝合并，而本地 `git merge` 本身没有这套限制，分叉时默认就是创建 merge commit。
- 对一个已经合并过的分支重复执行 `git merge` 完全幂等安全：`HEAD` 保持不变（`merge_already_merged_branch_head_unchanged=true`），标准输出精确打印 `Already up to date.`（`merge_already_merged_stdout_is_already_up_to_date=true`），退出码为 0。


## 常见报错与排查对照

执行合并操作时的常见疑惑、误操作与应对方式：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 `git merge --squash` 后直接 `git merge --continue` 报错没有合并正在进行 | `--squash` 不生成 MERGE_HEAD 也不进入合并中状态，改动只被放进了暂存区 | 检查后正常执行 `git commit` 提交暂存改动即可，不需要 `merge --continue` |
| `git merge --squash` 之后想 `git branch -d` 删来源分支被拒绝说尚未完全合并 | squash 产生的提交不是以来源分支 tip 为第二父的 merge commit，祖先链不包含来源分支 | 确认改动已完整进入主干提交后，用 `git branch -D 分支名` 强制删除本地特性分支 |
| 合并提交已经 commit 了才想反悔，去敲 `git merge --abort` 报没有可中止的合并 | `merge --abort` 只能撤销尚未 commit 的合并状态，提交完成后它不再适用 | 合并未提交用 `merge --abort`；已提交且未推远端可 `git reset --hard ORIG_HEAD`（确认工作区无其他改动），已推远端用 `git revert -m 1` |
| 以为默认 `git merge` 和 `git pull` 一样遇到分叉分支会因缺少配置报错 | `pull.rebase`/`pull.ff` 配置只管 `git pull` 如何把远端更新整合进来，不限制 `git merge` 本地分支 | 理解命令分工：本地 merge 分叉时默认生成合并提交；需要快进限制显式加 `--ff-only` |
| CI 脚本只想在能快进时合并，结果分叉后自动生成了 merge commit 改变了历史形状 | 默认 `git merge` 分叉时允许自动三方合并提交 | 在自动化脚本里显式加 `--ff-only`，让分叉情况直接以非零退出码暴露 |

## 进阶实战：--no-commit 审核与中止/继续、八爪鱼合并、ours 策略与 ff-only 保护

进阶脚本用真实文件系统标记验证 `--no-commit` 合并的暂存状态与 `--abort`/`--continue` 后续分支；制造 `main` 真正分叉后测试一次合并两个分支的八爪鱼（octopus）多父合并；验证 `-s ours` 策略对树哈希与祖先关系的双重影响以及 `--ff-only` 拒绝分叉合入时的零副作用。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_merge_lab'
BASE.mkdir()

BASE_ENV = {
    'LC_ALL': 'C', 'LANG': 'C',
    'GIT_AUTHOR_DATE': '2026-11-17T10:00:00+08:00',
    'GIT_COMMITTER_DATE': '2026-11-17T10:00:00+08:00',
    'GIT_EDITOR': 'true',
}

def git(*args, check=True, env_extra=None):
    env = dict(os.environ)
    env.update(BASE_ENV)
    if env_extra:
        env.update(env_extra)
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env=env, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

def commit_file(name, content, msg):
    (BASE / name).write_text(content, encoding='utf-8', newline='\n')
    git('add', name)
    git('commit', '-m', msg)

def parents_count(spec='HEAD'):
    return len(git('rev-list', '--parents', '-n', '1', spec).stdout.strip().split()) - 1

git('init', '-b', 'main')
commit_file('root.txt', 'root\n', 'root commit')
main_root = git('rev-parse', 'HEAD').stdout.strip()

# Branch for --no-commit then --abort
git('switch', '-c', 'nc-branch')
commit_file('nc.txt', 'nc branch content\n', 'nc branch commit')
git('switch', 'main')
commit_file('main_only.txt', 'main only\n', 'main advance so merge needed')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. --no-ff --no-commit pauses before commit with MERGE_HEAD present; --abort reverts cleanly
head_pre = git('rev-parse', 'HEAD').stdout.strip()
git('merge', '--no-ff', '--no-commit', 'nc-branch')
out('no_commit_merge_pauses_with_MERGE_HEAD_file', (BASE / '.git' / 'MERGE_HEAD').is_file())
out('no_commit_merge_head_pointer_still_unchanged', git('rev-parse', 'HEAD').stdout.strip() == head_pre)
out('no_commit_merge_changes_present_in_worktree_and_index', (BASE / 'nc.txt').is_file() and 'nc.txt' in git('diff', '--cached', '--name-only').stdout)
out('no_commit_status_reports_still_merging', 'still merging' in git('status').stdout.lower())

git('merge', '--abort')
out('abort_removes_MERGE_HEAD_and_restores_pre_merge_tree', (not (BASE / '.git' / 'MERGE_HEAD').exists()) and git('rev-parse', 'HEAD').stdout.strip() == head_pre and not (BASE / 'nc.txt').exists())
out('abort_leaves_worktree_clean', git('status', '--porcelain').stdout.strip() == '')

# 2. --no-commit then --continue finishes commit with merge commit having 2 parents
git('merge', '--no-ff', '--no-commit', 'nc-branch')
git('merge', '--continue', env_extra={'GIT_EDITOR': 'true'})
out('merge_continue_creates_two_parent_merge_commit_and_clears_MERGE_HEAD',
    parents_count('HEAD') == 2 and not (BASE / '.git' / 'MERGE_HEAD').exists() and (BASE / 'nc.txt').is_file())

# 3. Octopus merge of two side branches touching disjoint files -> 3 parents in one merge commit (main must diverge first!)
git('switch', '-c', 'oct-a', 'main')
commit_file('oct_a.txt', 'oct a\n', 'oct-a add file')
git('switch', '-c', 'oct-b', 'main')
commit_file('oct_b.txt', 'oct b\n', 'oct-b add file')
git('switch', 'main')
commit_file('oct_main_diverge.txt', 'main moved too\n', 'main own commit so no ff on oct-a')
git('merge', 'oct-a', 'oct-b', '-m', 'octopus merge two branches at once')
out('octopus_merge_has_3_parents_in_single_commit', parents_count('HEAD') == 3)
out('octopus_merge_tree_has_all_branches_files', (BASE / 'oct_a.txt').is_file() and (BASE / 'oct_b.txt').is_file())

# 4. -s ours strategy: records merge ancestry while keeping our tree 100% unchanged
git('switch', '-c', 'legacy-archive', 'main')
commit_file('legacy_only.txt', 'legacy experiment to discard from tree\n', 'legacy experiment commit')
git('switch', 'main')
tree_before_ours = git('rev-parse', 'HEAD^{tree}').stdout.strip()
git('merge', '-s', 'ours', 'legacy-archive', '-m', 'archive legacy branch without taking its files')
out('ours_strategy_tree_hash_unchanged_from_pre_merge', git('rev-parse', 'HEAD^{tree}').stdout.strip() == tree_before_ours)
out('ours_strategy_makes_legacy_branch_an_ancestor', git('merge-base', '--is-ancestor', 'legacy-archive', 'HEAD', check=False).returncode == 0)
out('ours_strategy_does_not_create_legacy_only_file_in_worktree', not (BASE / 'legacy_only.txt').exists())

# 5. merge --ff-only refuses non-fast-forward when branch has diverged (protects linear history scripts)
git('switch', '-c', 'ffonly-side', 'main')
commit_file('ffonly_side.txt', 'side\n', 'ffonly side commit')
git('switch', 'main')
commit_file('ffonly_main.txt', 'main\n', 'main advance diverging')
head_before_ffonly = git('rev-parse', 'HEAD').stdout.strip()
r_ffonly = git('merge', '--ff-only', 'ffonly-side', check=False)
out('ff_only_on_diverged_branch_fails_exitcode_nonzero', r_ffonly.returncode != 0)
out('ff_only_failure_leaves_HEAD_and_worktree_untouched', git('rev-parse', 'HEAD').stdout.strip() == head_before_ffonly and not (BASE / 'ffonly_side.txt').exists())

assert parents_count('HEAD') >= 1 and not (BASE / 'ffonly_side.txt').exists()
print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
no_commit_merge_pauses_with_MERGE_HEAD_file=true
no_commit_merge_head_pointer_still_unchanged=true
no_commit_merge_changes_present_in_worktree_and_index=true
no_commit_status_reports_still_merging=true
abort_removes_MERGE_HEAD_and_restores_pre_merge_tree=true
abort_leaves_worktree_clean=true
merge_continue_creates_two_parent_merge_commit_and_clears_MERGE_HEAD=true
octopus_merge_has_3_parents_in_single_commit=true
octopus_merge_tree_has_all_branches_files=true
ours_strategy_tree_hash_unchanged_from_pre_merge=true
ours_strategy_makes_legacy_branch_an_ancestor=true
ours_strategy_does_not_create_legacy_only_file_in_worktree=true
ff_only_on_diverged_branch_fails_exitcode_nonzero=true
ff_only_failure_leaves_HEAD_and_worktree_untouched=true
```


在正式项目里往受保护主干合代码时，`--no-ff --no-commit` 配合 `--abort` / `--continue` 是非常好用的「人工验收闸门」。执行 `git merge --no-ff --no-commit nc-branch` 后，实测状态是：
- `.git` 目录下出现了 `MERGE_HEAD` 文件，标志仓库正式进入「合并进行中」状态（`no_commit_merge_pauses_with_MERGE_HEAD_file=true`）；
- 当前分支的 `HEAD` 指针**还停在合并前的旧提交上没有移动**（`no_commit_merge_head_pointer_still_unchanged=true`）；
- 被合分支的新文件已经出现在工作区并且放进了暂存区（`no_commit_merge_changes_present_in_worktree_and_index=true`），此时跑 `git diff --cached` 就能预览这次合并将引入的全部净改动，也可以直接跑测试套件验证合并后代码能不能跑通；
- `git status` 输出里明确带有 `still merging` 字样提醒你处在未完成的合并中（`no_commit_status_reports_still_merging=true`）。

验收后两个分叉路口的行为：
- 不满意想全盘撤回：执行 `git merge --abort`，实测 `MERGE_HEAD` 文件消失，`HEAD` 精确恢复到合并前的提交哈希，刚合进来的测试文件也从工作区消失了，工作区恢复到完全干净状态（`abort_removes_MERGE_HEAD_and_restores_pre_merge_tree=true`、`abort_leaves_worktree_clean=true`）。**注意这个安全感仅限于还没执行 `git commit` 之前**——一旦提交完成，`HEAD` 已经移动且 `MERGE_HEAD` 已删除，`--abort` 就无力回天了。
- 验收通过想收尾：执行 `git merge --continue`（非交互环境配好编辑器或用 GIT_EDITOR=true 接受默认合并提交说明），成功创建出父提交数为 **2** 的标准合并提交，同时 `MERGE_HEAD` 文件被清除，被合文件保留在工作区中（`merge_continue_creates_two_parent_merge_commit_and_clears_MERGE_HEAD=true`）。

八爪鱼合并（octopus merge，一次命令合并多个分支）：当我们先让 `main` 自己前进了一个独有提交、与 `oct-a` 和 `oct-b` 真正三方分叉（改的都是互不相关的独立文件）后，执行 `git merge oct-a oct-b` 会在**一次合并提交中记录 3 个父提交**（`octopus_merge_has_3_parents_in_single_commit=true`：当前主干 HEAD + `oct-a` + `oct-b` 三个父节点），结果树里三个分支带来的文件全部齐备（`octopus_merge_tree_has_all_branches_files=true`）。这里补充一个我们在实验过程中实际踩到的有趣细节：如果 `main` 自分点后没有自己的新提交（`main` 是 `oct-a` 的直接祖先），直接执行 `git merge oct-a oct-b` 时 Git 会先把 `main` **快进**到 `oct-a`，随后只剩 `oct-b` 与已更新的 HEAD 合并，最终得到的就只是 **2 个父提交**的普通合并而不是八爪鱼合并！所以多分支一把梭合并想要真正的多父合并节点，前提是被合分支都不与当前 HEAD 构成单纯快进关系；日常更常见和可控的做法还是一个一个分支分别合并便于逐个审查 diff 和定位冲突。

`-s ours` 合并策略的效果用树哈希验证得干净利落：对一个包含独有文件的待废弃分支 `legacy-archive` 在 `main` 上执行 `git merge -s ours legacy-archive`：
- 合并后新提交的树哈希 `HEAD^{tree}` 与合并前 `main` 的树哈希**一字不差完全相同**（`ours_strategy_tree_hash_unchanged_from_pre_merge=true`）——`main` 的文件一个字节都没变；
- 但 `legacy-archive` 的分支 tip 已经成为了当前 `HEAD` 的祖先（`ours_strategy_makes_legacy_branch_an_ancestor=true`）——以后执行 `git branch --merged main` 会显示它已合并、`git branch -d` 也能安全删掉它，提交图里也会留下一条「这个分支已经归并归档过」的合并连线；
- 工作区里没有出现来源分支的那个独有文件（`ours_strategy_does_not_create_legacy_only_file_in_worktree=true`）。
请务必分清 **`-s ours`（策略 strategy）** 和 **`-X ours`（策略选项 strategy option）**：`-s ours` 是「无论对方改了什么，整个合并结果全部用我的文件树」，常用于归档废弃分支；而 `-X ours` 是「正常做三方合并，只在两边**发生冲突的 hunk** 上优先选我方，不冲突的对方改动照样合进来」——想保留对方非冲突改动绝不能误用 `-s ours`，否则会悄悄丢掉对方所有改动！

最后测 `--ff-only` 的保护边界：当目标分支与来源分支已经分叉（各自有独有提交）时执行 `git merge --ff-only ffonly-side`，命令**返回非零退出码直接失败**（`ff_only_on_diverged_branch_fails_exitcode_nonzero=true`），而且失败得非常干净——`HEAD` 指针一点没动，来源分支带来的文件也没有出现在工作区里（`ff_only_failure_leaves_HEAD_and_worktree_untouched=true`）。在要求线性提交历史的 CI 或自动化合并脚本里加 `--ff-only`，可以保证「要么干净快进、要么什么都不动报错」，绝不会在你不知情时偷偷生成合并提交。


## 注意事项与适用边界

- `git merge --abort` 只适用于尚未提交（存在 `MERGE_HEAD`）的合并状态；若合并前工作区本来就有未提交修改，非冲突部分在 `merge --abort` 后的还原行为取决于 git 版本保护逻辑，执行重要合并前最好先保持工作区干净或先 `git stash`。
- 使用 `git revert -m 1` 撤销 merge commit 后，来源分支依然在祖先关系上属于已合并——以后若想把同一来源分支再次合入主干，需要先把该分支 rebase 到新主干或先 revert 那次反向撤销提交，否则之前的改动不会再次合入。
- `git merge --squash` 合入后如果源分支后续还有新提交，再次 squash 合并同一分支时 Git 不会自动跳过上次已 squash 的提交，容易对已合并文件再次产生修改冲突；squash 工作流建议每次任务建短生命周期新分支。
- 本文所有测试均未涉及内容冲突；实际三方合并若同一行被两边同时修改仍会进入冲突状态，需要手工解决冲突后 `git add` 再 `git commit`（或 `git merge --continue`）。

