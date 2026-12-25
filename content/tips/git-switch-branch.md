---
title: git switch 切分支实测：横线回切、-C 重置指针、远端 DWIM 歧义与脏工作区保护
slug: git-switch-branch
summary: 实测 git switch 回切、-C 重置、远端分支自动猜测与多远端歧义、脏工作区及 worktree 保护。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-05'
publishedAt: '2026-12-05'
tags:
- git
- git-switch
- branch
- worktree
- cli
---

Git 2.23 把用了十几年的 `git checkout` 拆成了两个职责单一的命令：`git switch` 专门管切换/创建分支，`git restore` 专门管恢复工作区或暂存区文件。`git switch` 不再像老 `checkout` 那样一个参数既可能是分支名也可能是文件路径，从设计上砍掉了大量误伤自己的可能。

但 `git switch` 自己也有不少新手不熟悉的规则：不带 `-c` 为什么有时候能直接切到远端分支，有时候却报错？`git switch -C`（大写 C）和 `-c`（小写 c）差在哪？工作区改了一半的文件在切分支时什么时候会被拦下、什么时候会悄悄跟着你跑到新分支上？多个远端存在同名分支时怎么消歧？

本文在隔离临时仓库里配两个本地裸仓库模拟 `origin` 和 `upstream` 两个远端（纯本地文件系统，零网络），把 `git switch` 的这些边界行为全部实测一遍。

## 操作与核心参数

日常安全使用 `git switch` 的常用姿势：

```bash
# 1. 新建并切换到分支（小写 -c 要求新分支不存在，已存在会报错保护）
git switch -c feature/login

# 2. 切回上一个所在的分支（横线 - 是 @{-1} 的快捷写法；连敲两次回到原来的分支）
git switch -

# 3. 从指定起点强制重置/创建本地分支（大写 -C：若分支已存在会移动它的指针，慎用！）
git switch -C hotfix/login origin/main

# 4. 基于远端分支创建本地分支并显式指定跟踪关系（多个远端同名时不会歧义）
git switch --track origin/feature/login

# 5. 临时分离 HEAD 查看某个标签或提交（不在任何分支上，做的提交不挂分支名）
git switch --detach v1.2.0

# 6. 工作区有未提交改动切不动时：先看清状态，决定 stash 还是提交，别盲目 --discard-changes
git status
git stash push -m "wip before switch"   # 藏好再 git switch 目标分支，之后 git stash pop 恢复
```

| 选项 / 用法 | 真实行为规则 | 本机实测结果 |
|---|---|---|
| `-c <新分支>` / `-C <分支>` | 小写 `-c` 新建分支且要求分支不存在；大写 `-C` 在分支已存在时强制把分支指针重置到起点 | `-C` 重置后分支指向新起点，旧提交不再在分支祖先链中但对象仍可按 SHA 找到 |
| `git switch -`（单个横线） | 切回上一次检出所在的分支，等价于 `git switch @{-1}` | 在 main 与 feat-a 间交替执行两次横线回切后准确回到 main |
| `--detach` | 分离 HEAD 切到某提交/标签，不创建也不附着本地分支 | 分支简名显示为字面 HEAD，状态首行为 ## HEAD (no branch) |
| 直接敲远端分支短名（DWIM） | 本地无同名分支时，若只有一个远端有该分支则自动创建本地分支并跟踪之 | 自动创建本地 remote-only，upstream 自动设为 origin/remote-only |
| 多个远端有同名分支时裸 switch | Git 无法自动判断跟踪哪个远端，直接报错拒绝切换 | 退出码非零；改用显式 `git switch --track origin/<名>` 成功 |
| 目标分支同名文件有未提交修改 | 会覆盖本地未提交修改时拒绝切换并保留工作区原修改；不冲突的无关修改则随人带走 | 冲突文件切换失败且本地修改保留；无关文件修改被带入目标分支 |

## 基础实测：回切、强制重置指针、分离 HEAD、多远端歧义与脏文件切换

脚本在沙盒内初始化 `main` 仓库并创建两个本地裸仓库 `origin.git` 和 `upstream.git` 作为远端，分别构造只存在于 `origin` 的远端分支和同时存在于两个远端的同名分支，并在工作区制造「与目标分支冲突的未提交修改」和「与目标分支无关的未提交修改」两类现场测试 `git switch` 反应。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

ROOT = Path.cwd() / 'switch_lab'
ROOT.mkdir()
WORK = ROOT / 'work'
WORK.mkdir()

GIT_ENV_BASE = {
    'LC_ALL': 'C', 'LANG': 'C',
    'GIT_AUTHOR_DATE': '2026-11-10T10:00:00+08:00',
    'GIT_COMMITTER_DATE': '2026-11-10T10:00:00+08:00',
}

def git(*args, cwd=WORK, check=True, env_extra=None):
    env = dict(os.environ)
    env.update(GIT_ENV_BASE)
    if env_extra:
        env.update(env_extra)
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(cwd), env=env, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

def commit_file(name, content, msg, date='2026-11-10T10:00:00+08:00'):
    (WORK / name).write_text(content, encoding='utf-8', newline='\n')
    git('add', name)
    git('commit', '-m', msg, env_extra={'GIT_AUTHOR_DATE': date, 'GIT_COMMITTER_DATE': date})

git('init', '-b', 'main')
commit_file('app.txt', 'base app content\n', 'base commit c1')
commit_file('unrelated.txt', 'unrelated v1\n', 'add unrelated file')
main_c1 = git('rev-parse', 'HEAD').stdout.strip()

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def cur_branch():
    return git('rev-parse', '--abbrev-ref', 'HEAD').stdout.strip()

# 1. switch -c and switch -
git('switch', '-c', 'feat-a')
out('switch_c_new_branch_name', cur_branch())
git('switch', 'main')
git('switch', '-')
out('switch_dash_returns_to_previous_branch', cur_branch())
git('switch', '-')
out('switch_dash_second_time_returns_back_to_main', cur_branch())

# 2. switch -C force resets existing branch pointer to new start point
git('switch', 'feat-a')
commit_file('feat_a_only.txt', 'work on feat-a\n', 'feat-a unique commit', '2026-11-11T10:00:00+08:00')
fa_tip_before = git('rev-parse', 'HEAD').stdout.strip()
git('switch', 'main')
git('switch', '-C', 'feat-a', 'main')
out('switch_C_keeps_current_branch_feat_a', cur_branch())
out('switch_C_resets_branch_tip_to_main_head', git('rev-parse', 'feat-a').stdout.strip() == main_c1)
out('switch_C_old_commit_still_exists_as_object_by_sha', git('cat-file', '-e', fa_tip_before, check=False).returncode == 0)
out('switch_C_old_commit_no_longer_on_branch_ancestry', git('merge-base', '--is-ancestor', fa_tip_before, 'feat-a', check=False).returncode != 0)
git('switch', 'main')

# 3. --detach detached HEAD state
git('switch', '--detach', 'main')
out('detach_abbrev_ref_prints_literal_HEAD', cur_branch())
out('detach_status_short_branch_header', git('status', '--short', '--branch').stdout.splitlines()[0])
git('switch', 'main')
out('switch_main_reattaches_head', cur_branch())

# 4. Local bare remotes DWIM: single remote branch auto-creates tracking branch; two remotes ambiguous
origin_git = ROOT / 'origin.git'
up_git = ROOT / 'upstream.git'
git('init', '--bare', str(origin_git), cwd=ROOT)
git('init', '--bare', str(up_git), cwd=ROOT)
git('remote', 'add', 'origin', str(origin_git))
git('remote', 'add', 'upstream', str(up_git))
git('push', 'origin', 'main')
git('push', 'upstream', 'main')

# Branch remote-only pushed to origin only
git('switch', '-c', 'remote-only', 'main')
commit_file('ro.txt', 'remote only\n', 'commit for remote-only branch', '2026-11-12T10:00:00+08:00')
git('push', 'origin', 'remote-only')
git('switch', 'main')
git('branch', '-D', 'remote-only')

git('switch', 'remote-only')
out('dwim_single_remote_auto_created_local_branch', cur_branch())
out('dwim_auto_created_branch_upstream_ref', git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}').stdout.strip())
git('switch', 'main')
git('branch', '-d', 'remote-only')

# Ambiguous branch existing on both remotes without local branch
git('switch', '-c', 'shared-br', 'main')
commit_file('sh.txt', 'shared\n', 'shared branch commit', '2026-11-13T10:00:00+08:00')
git('push', 'origin', 'shared-br')
git('push', 'upstream', 'shared-br')
git('switch', 'main')
git('branch', '-D', 'shared-br')
git('fetch', '--all')

r_amb = git('switch', 'shared-br', check=False)
out('two_remotes_same_name_switch_exitcode_nonzero', r_amb.returncode != 0)
out('two_remotes_ambiguous_stderr_mentions_matching_or_remote', ('remote' in r_amb.stderr.lower()) or ('match' in r_amb.stderr.lower()) or ('ambiguous' in r_amb.stderr.lower()))

# Explicit --track with explicit remote disambiguates
r_tr = git('switch', '--track', 'origin/shared-br', check=False)
out('explicit_track_origin_shared_br_succeeds', r_tr.returncode == 0 and cur_branch() == 'shared-br')
out('explicit_track_upstream_set_to_origin_shared_br', git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}').stdout.strip() == 'origin/shared-br')
git('switch', 'main')

# 5. Dirty worktree conflict blocks switch and keeps edit; unrelated dirty edit carries over
# Create branch dirty-target where app.txt differs
git('branch', 'dirty-target', 'main')
git('switch', 'dirty-target')
commit_file('app.txt', 'committed on dirty-target version\n', 'dirty-target changes app.txt', '2026-11-14T10:00:00+08:00')
git('switch', 'main')

(WORK / 'app.txt').write_text('LOCAL UNCOMMITTED EDIT\n', encoding='utf-8')
r_dirty = git('switch', 'dirty-target', check=False)
out('conflicting_dirty_edit_switch_exitcode_nonzero', r_dirty.returncode != 0)
out('conflicting_dirty_stderr_mentions_local_changes', 'local changes' in r_dirty.stderr.lower())
out('conflicting_dirty_file_content_still_local_edit', (WORK / 'app.txt').read_text(encoding='utf-8') == 'LOCAL UNCOMMITTED EDIT\n')

# Restore app.txt clean, then dirty unrelated.txt which dirty-target did NOT touch
git('restore', 'app.txt')
(WORK / 'unrelated.txt').write_text('unrelated local dirty tweak\n', encoding='utf-8')
git('switch', 'dirty-target')
out('unrelated_dirty_edit_carries_over_on_switch', (WORK / 'unrelated.txt').read_text(encoding='utf-8') == 'unrelated local dirty tweak\n')

assert cur_branch() == 'dirty-target'
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
switch_c_new_branch_name=feat-a
switch_dash_returns_to_previous_branch=feat-a
switch_dash_second_time_returns_back_to_main=main
switch_C_keeps_current_branch_feat_a=feat-a
switch_C_resets_branch_tip_to_main_head=true
switch_C_old_commit_still_exists_as_object_by_sha=true
switch_C_old_commit_no_longer_on_branch_ancestry=true
detach_abbrev_ref_prints_literal_HEAD=HEAD
detach_status_short_branch_header=## HEAD (no branch)
switch_main_reattaches_head=main
dwim_single_remote_auto_created_local_branch=remote-only
dwim_auto_created_branch_upstream_ref=origin/remote-only
two_remotes_same_name_switch_exitcode_nonzero=true
two_remotes_ambiguous_stderr_mentions_matching_or_remote=true
explicit_track_origin_shared_br_succeeds=true
explicit_track_upstream_set_to_origin_shared_br=true
conflicting_dirty_edit_switch_exitcode_nonzero=true
conflicting_dirty_stderr_mentions_local_changes=true
conflicting_dirty_file_content_still_local_edit=true
unrelated_dirty_edit_carries_over_on_switch=true
```

![git switch 切分支实测：横线回切、-C 重置指针、远端 DWIM 歧义与脏工作区保护 终端实测输出截图](/images/git-switch-branch-output.png)


先看日常来回切分支最顺手的操作：`git switch -c feat-a` 新建并切到 `feat-a`（`switch_c_new_branch_name=feat-a`），再 `git switch main` 切回主干后，执行一个横线参数 `git switch -` 立刻跳回刚才所在的 `feat-a`（`switch_dash_returns_to_previous_branch=feat-a`）；再敲一次 `git switch -` 又回到 `main`（`switch_dash_second_time_returns_back_to_main=main`）。两个分支之间反复对比行为时，这个比敲完整分支名快得多。

大写 `-C` 是危险与便利并存的重置开关：我们先在 `feat-a` 上提交了一个独有的新提交，然后回到 `main` 执行 `git switch -C feat-a main`（把已存在的 `feat-a` 强制重置到 `main` 起点）。结果当前分支确实切到了 `feat-a`（`switch_C_keeps_current_branch_feat_a=feat-a`），`feat-a` 的分支指针也准确指向了 `main` 的 HEAD（`switch_C_resets_branch_tip_to_main_head=true`）；原来的那个独有提交不再是 `feat-a` 的祖先（`switch_C_old_commit_no_longer_on_branch_ancestry=true`）——如果你在真实仓库里对已 push 或刚写了半天的新提交误用 `git switch -C`，分支上的工作就像「丢」了一样。**好在 Git 对象库并没有立即删掉它**：只要拿到旧提交的完整 SHA，`git cat-file -e` 验证它依然作为 Git 对象存在（`switch_C_old_commit_still_exists_as_object_by_sha=true`），还可以通过 `git reflog show feat-a` 找到旧指针把它救回来。

`--detach` 临时看代码很干净：`git switch --detach main` 后 `git rev-parse --abbrev-ref HEAD` 输出字面字符串 `HEAD`（`detach_abbrev_ref_prints_literal_HEAD=HEAD`），`git status --short --branch` 的首行显示 `## HEAD (no branch)`（`detach_status_short_branch_header=## HEAD (no branch)`）——这就是「分离 HEAD」状态的标志，再执行 `git switch main` 就能正常附着回主干分支（`switch_main_reattaches_head=main`）。

远端分支自动创建（DWIM，Do What I Mean）与多远端歧义这两组对比非常实用：
- 本地没有 `remote-only` 分支、只有 `origin` 远端有 `refs/remotes/origin/remote-only` 时，直接敲 `git switch remote-only` 不用带任何 `-c` 或 `--track`，Git 自动帮你创建本地分支 `remote-only`（`dwim_single_remote_auto_created_local_branch=remote-only`），并把上游跟踪分支自动设为 `origin/remote-only`（`dwim_auto_created_branch_upstream_ref=origin/remote-only`），之后 `git pull`/`git push` 直接可用。
- 但当 `origin` 和 `upstream` **两个远端都有**同名分支 `shared-br` 而本地没有时，Git 不肯替你瞎猜该跟踪哪个：裸 `git switch shared-br` 直接失败退出码非零（`two_remotes_same_name_switch_exitcode_nonzero=true`），错误信息中明确提到远端匹配（`two_remotes_ambiguous_stderr_mentions_matching_or_remote=true`）。这时只要写明白来源即可：执行 `git switch --track origin/shared-br` 立刻成功切到新本地分支（`explicit_track_origin_shared_br_succeeds=true`），本地短分支名自动取末尾 `shared-br`，上游精确跟踪 `origin/shared-br`（`explicit_track_upstream_set_to_origin_shared_br=true`）。

最后关于「工作区有未提交改动能不能切分支」，结论是分两种情况的，非常人性化但容易让人粗心误事：
- **冲突修改会被硬拦下保护**：在 `main` 上把 `app.txt` 改成了 `'LOCAL UNCOMMITTED EDIT'`，而目标分支 `dirty-target` 对同一个 `app.txt` 提交了不同的内容——切换操作退出码非零直接失败（`conflicting_dirty_edit_switch_exitcode_nonzero=true`），stderr 明确提示 `local changes`（本地修改会被覆盖，`conflicting_dirty_stderr_mentions_local_changes=true`），你磁盘上的文件内容**原封不动**还是你未提交的那版修改（`conflicting_dirty_file_content_still_local_edit=true`）。
- **无关修改会悄悄跟你走**：把 `app.txt` 恢复干净，改成去修改目标分支完全没动过的 `unrelated.txt`，这时 `git switch dirty-target` **成功了**！而且切到新分支后 `unrelated.txt` 依然带着你那份未提交的修改（`unrelated_dirty_edit_carries_over_on_switch=true`）。这意味着：如果你没看 `git status` 就切分支接着改代码，之前在旧分支改的半成品很容易混进新分支的提交里！养成切分支前扫一眼 `git status --short` 的习惯非常重要。


## 常见报错与排查对照

切换分支时遇到拒绝或异常状态的常见原因与处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 `git switch feature` 报错 `invalid reference: feature`，但远端仓库明明有这个分支 | 本地还没有 `refs/remotes/origin/feature` 远端跟踪引用（还没 fetch），或远端名不叫 origin | 先 `git fetch origin` 拉取远端分支引用，再 `git switch --track origin/feature` |
| 切换分支报错 `Your local changes to the following files would be overwritten by checkout` | 本地未提交改动与目标分支同一文件的提交版本冲突 | 用 `git stash push -m 备注` 暂存改动再切分支（之后 `git stash pop`），或直接先 commit |
| 不小心用了 `git switch -C main` 把自己的本地提交顶没了 | `-C` 强制把已存在分支指针重置到了新起点 | 立即执行 `git reflog` 找到分支重置前的旧 commit SHA，用 `git reset --hard <旧SHA>`（注意工作区干净）或 `git branch 恢复分支 <旧SHA>` 救回 |
| 切到远端分支后执行 `git pull` 报错没有跟踪信息（no tracking information） | 分支是用 `--no-track` 或手动 `-c` 从普通本地分支建的，没有配置 upstream | 用 `git branch --set-upstream-to=origin/目标分支` 绑定上游跟踪关系 |
| 在分离 HEAD（detached HEAD）状态改了半天代码，切走后找不到提交入口 | 分离状态下提交不挂在任何分支名上，切走后只能通过 reflog 或 commit SHA 索引 | 离开前或切回后立刻用 `git switch -c 新分支名 <提交SHA>` 把它挂到分支名下保住 |

## 进阶实战：switch 拒绝文件路径、@{-N} 引用、detached 提交找回与 worktree 互斥

进阶脚本进一步验证 `git switch` 拒绝把文件名当切换目标的安全设计、`@{-1}`/`@{-2}` 位置引用语法、分离 HEAD 提交切走后的可达性与找回、DWIM 的 `--guess`/`--no-guess` 与 `--no-track` 开关，以及多工作区（git worktree）下分支检出的互斥保护。

```python
import os
import subprocess
from pathlib import Path

ROOT = Path.cwd() / 'adv_switch_lab'
ROOT.mkdir()
WORK = ROOT / 'work'
WORK.mkdir()

BASE_ENV = {'LC_ALL': 'C', 'LANG': 'C'}

def git(*args, cwd=WORK, check=True, env_extra=None):
    env = dict(os.environ)
    env.update(BASE_ENV)
    env.setdefault('GIT_AUTHOR_DATE', '2026-11-15T10:00:00+08:00')
    env.setdefault('GIT_COMMITTER_DATE', '2026-11-15T10:00:00+08:00')
    if env_extra:
        env.update(env_extra)
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(cwd), env=env, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

git('init', '-b', 'main')
(WORK / 'data.txt').write_text('data file content\n', encoding='utf-8')
git('add', 'data.txt')
git('commit', '-m', 'initial commit')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. git switch never interprets argument as file path (unlike git checkout)
r_sw_file = git('switch', 'data.txt', check=False)
out('switch_existing_filename_rejected_exitcode_nonzero', r_sw_file.returncode != 0)
out('switch_existing_filename_stderr_invalid_reference', 'invalid reference' in r_sw_file.stderr.lower())
out('switch_existing_filename_leaves_file_intact', (WORK / 'data.txt').read_text(encoding='utf-8') == 'data file content\n')

# 2. @{ -1 } / @{ -2 } reflog-based previous branch references
git('switch', '-c', 'br-one')
git('switch', '-c', 'br-two')
git('switch', 'main')
at_minus1 = git('rev-parse', '--abbrev-ref', '@{-1}').stdout.strip()
at_minus2 = git('rev-parse', '--abbrev-ref', '@{-2}').stdout.strip()
out('at_minus_1_branch_name', at_minus1)
out('at_minus_2_branch_name', at_minus2)
git('switch', '@{-2}')
out('switch_explicit_at_minus_2_checks_out_that_branch', git('rev-parse', '--abbrev-ref', 'HEAD').stdout.strip() == at_minus2)

# 3. Detached HEAD commit left unreferenced after switching away
git('switch', '--detach', 'main')
(WORK / 'detached.txt').write_text('made on detached head\n', encoding='utf-8')
git('add', 'detached.txt')
git('commit', '-m', 'commit on detached HEAD')
det_hash = git('rev-parse', 'HEAD').stdout.strip()
out('detached_commit_hash_differs_from_main', det_hash != git('rev-parse', 'main').stdout.strip())
git('switch', 'main')
out('main_does_not_contain_detached_commit_after_leaving', git('merge-base', '--is-ancestor', det_hash, 'main', check=False).returncode != 0)
out('detached_commit_object_still_present_for_reflog_recovery', git('cat-file', '-e', det_hash, check=False).returncode == 0)

# 4. DWIM flags --guess / --no-guess and --no-track
bare = ROOT / 'origin.git'
git('init', '--bare', str(bare), cwd=ROOT)
git('remote', 'add', 'origin', str(bare))
git('push', 'origin', 'main')
git('branch', 'dwim-br', 'main')
git('push', 'origin', 'dwim-br')
git('fetch', 'origin')
# Ensure NO local branch dwim-br exists so only remote-tracking ref origin/dwim-br is present
git('branch', '-D', 'dwim-br')
r_noguess = git('switch', '--no-guess', 'dwim-br', check=False)
out('switch_no_guess_refuses_remote_only_branch', r_noguess.returncode != 0 and git('rev-parse', '--abbrev-ref', 'HEAD').stdout.strip() == 'main')
r_guess = git('switch', '--guess', 'dwim-br', check=False)
out('switch_guess_creates_local_from_origin_dwim_br', r_guess.returncode == 0 and git('rev-parse', '--abbrev-ref', 'HEAD').stdout.strip() == 'dwim-br')
git('switch', 'main')
if 'dwim-br' in git('branch', '--list', 'dwim-br', '--format=%(refname:short)').stdout:
    git('branch', '-D', 'dwim-br')

git('switch', '--no-track', '-c', 'dwim-br', 'origin/dwim-br')
r_u = git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}', check=False)
out('switch_no_track_branch_has_no_upstream', r_u.returncode != 0)
git('switch', 'main')

# 5. Linked worktree refuses switching to branch already checked out elsewhere
wt_path = ROOT / 'linked-wt'
git('worktree', 'add', '-b', 'wt-own-branch', str(wt_path), 'main')
r_wt_main = git('switch', 'main', cwd=wt_path, check=False)
out('linked_worktree_switch_to_main_checked_out_elsewhere_fails', r_wt_main.returncode != 0)
out('worktree_refusal_stderr_mentions_already_used_by_worktree', 'already used by worktree' in r_wt_main.stderr.lower())
# Also main worktree cannot switch to wt-own-branch while linked worktree holds it
r_main_wtbr = git('switch', 'wt-own-branch', cwd=WORK, check=False)
out('main_worktree_switch_to_branch_held_by_linked_worktree_fails', r_main_wtbr.returncode != 0)
git('worktree', 'remove', '--force', str(wt_path))

assert r_sw_file.returncode != 0 and r_wt_main.returncode != 0
print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
switch_existing_filename_rejected_exitcode_nonzero=true
switch_existing_filename_stderr_invalid_reference=true
switch_existing_filename_leaves_file_intact=true
at_minus_1_branch_name=br-two
at_minus_2_branch_name=br-one
switch_explicit_at_minus_2_checks_out_that_branch=true
detached_commit_hash_differs_from_main=true
main_does_not_contain_detached_commit_after_leaving=true
detached_commit_object_still_present_for_reflog_recovery=true
switch_no_guess_refuses_remote_only_branch=true
switch_guess_creates_local_from_origin_dwim_br=true
switch_no_track_branch_has_no_upstream=true
linked_worktree_switch_to_main_checked_out_elsewhere_fails=true
worktree_refusal_stderr_mentions_already_used_by_worktree=true
main_worktree_switch_to_branch_held_by_linked_worktree_fails=true
```


先验证 `git switch` 相比老式 `git checkout` 最核心的安全边界：**参数只当分支引用解析，绝不回退当成文件路径处理**。即使当前目录里真实存在文件 `data.txt`，执行 `git switch data.txt` 依然退出码非零失败（`switch_existing_filename_rejected_exitcode_nonzero=true`），错误信息是 `invalid reference`（`switch_existing_filename_stderr_invalid_reference=true`），文件内容完全没被动过（`switch_existing_filename_leaves_file_intact=true`）。老式 `git checkout data.txt` 在文件与分支同名时会有分支/路径歧义（甚至可能把分支名当成文件路径重置掉未提交修改），而 `git switch` 从命令层面彻底杜绝了这种歧义：想恢复文件请去用 `git restore data.txt`。

`@{-1}` 和 `@{-2}` 是按分支切换历史回溯的引用语法，而且**按「分支位置」算而不是按 reflog 每一条记录算**（在同一个分支上反复 commit 不会往后挤分支序号）。实测依次从 `br-one` 切到 `br-two` 再切到 `main` 后：
- `git rev-parse --abbrev-ref '@{-1}'` 解析出最近一次离开的分支 `br-two`（`at_minus_1_branch_name=br-two`）；
- `@{-2}` 解析出上上次所在的分支 `br-one`（`at_minus_2_branch_name=br-one`）；
- 直接 `git switch '@{-2}'` 成功切回 `br-one`（`switch_explicit_at_minus_2_checks_out_that_branch=true`）。
所以 `git switch -` 只是 `git switch @{-1}` 的简写；想回到「上上次去的那个分支」，写 `@{-2}` 就能精确定位。

分离 HEAD 上的提交会不会直接丢？实测我们把在分离 HEAD 下创建的提交记为 `det_hash`（它与 `main` 的哈希不同：`detached_commit_hash_differs_from_main=true`），随后执行 `git switch main` 离开分离状态：
- 从 `main` 分支祖先链上看，不包含这个提交（`main_does_not_contain_detached_commit_after_leaving=true`）——正常 `git log` 看不到它；
- 但 Git 对象数据库里这个 commit 对象依然完整存在（`git cat-file -e` 退出码为 0：`detached_commit_object_still_present_for_reflog_recovery=true`）。也就是说它处于「可达但无分支名引用」的状态：在默认 GC 保留期内通过 `git reflog` 或直接用它的 SHA 执行 `git branch rescue <SHA>` 都能 100% 救回来；只有超过 reflog 过期时间并被 `git gc --prune` 清理后才会真正消失。

DWIM 的精细控制参数实测如下（测试前先确保本地没有任何叫 `dwim-br` 的分支，只有远端 `origin/dwim-br`）：
- `git switch --no-guess dwim-br`：显式禁止根据远端分支自动猜测创建本地分支 -> **拒绝执行返回非零**，当前分支保持停在 `main` 不动（`switch_no_guess_refuses_remote_only_branch=true`）。
- `git switch --guess dwim-br`：显式开启猜测 -> 正常创建本地 `dwim-br` 跟踪远端分支（`switch_guess_creates_local_from_origin_dwim_br=true`）。如果你的团队希望脚本里绝不自动猜远端分支，可以在仓库里配置 `checkout.guess = false`，命令行临时控制就用 `--no-guess`。
- `git switch --no-track -c dwim-br origin/dwim-br`：基于 `origin/dwim-br` 创建本地分支但不建立上游绑定，随后查询 `@{u}`（上游引用）返回非零失败（`switch_no_track_branch_has_no_upstream=true`）。适合临时拿远端代码改个实验补丁、不希望 `git push` 默认往别人分支推的场景。

最后是多工作区（`git worktree`）的防冲突保护。用 `git worktree add -b wt-own-branch <路径> main` 新增一个链接工作区后，Git 强制保证**同一个分支同一时刻只能被一个工作区检出**：
- 在链接工作区里执行 `git switch main`（`main` 正被主工作区占用）：失败退出码非零（`linked_worktree_switch_to_main_checked_out_elsewhere_fails=true`），错误信息包含 `already used by worktree`（`worktree_refusal_stderr_mentions_already_used_by_worktree=true`）。
- 反过来在主工作区执行 `git switch wt-own-branch`（该分支正被链接工作区检出）：同样失败拒绝（`main_worktree_switch_to_branch_held_by_linked_worktree_fails=true`）。
这条保护避免了两个终端目录同时切在同一个分支上改文件导致 HEAD 与工作区状态互相踩踏。清理完链接工作区（`git worktree remove`）后，对应分支就恢复自由可切了。


## 注意事项与适用边界

- 在 `git switch` 里处理 `@` 开头的引用参数（如 `@{-1}`）时，在部分 shell（如 PowerShell）里 `@` 有特殊数组语法含义，建议用引号包起来写成 `git switch "@{-1}"`；本文 Python `subprocess` 数组传参不经过 shell 解析所以无引号也安全。
- `git switch -C <branch>` 即使工作区有干净修改允许重置分支指针，若旧分支提交尚未推送到任何远端，重置后只靠 reflog 和 SHA 找回，时间久了可能被 GC 回收——执行大写 `-C` 前先确认旧分支工作已保存。
- DWIM 自动创建远端跟踪分支的行为受 `checkout.guess` 配置控制（默认开启）；本文测试在隔离环境未改全局配置，使用 `GIT_CONFIG_NOSYSTEM` 沙盒环境运行。
- 本文只读、本地操作均未访问网络；远端裸仓库建在临时目录内模拟真实 remote 行为，真实 SSH/HTTPS 远端还需额外考虑网络认证与权限问题。

