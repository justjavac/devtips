---
title: git fetch 与 git pull 的本质区别：远端跟踪分支、--prune 清理与脏工作区保护实测
slug: git-fetch-pull
summary: 用本地裸远端实测 fetch 只更新远端跟踪分支不动工作区，pull 才合并以及 prune 与脏区保护。
category: git-github
tools:
- git
toolVersion: git 2.45.2 (Windows)
verifiedAt: '2026-12-19'
publishedAt: '2026-12-19'
tags:
- git
- git-workflow
- troubleshooting
---

把 `git pull` 当成「下载远端代码」用的人，常常不理解为什么有时候 pull 下来多出一个莫名其妙的 merge 提交、为什么远端删掉的分支在自己机器 `git branch -r` 里还阴魂不散、为什么 `fetch` 完了文件内容一点没变。

其实 Git 远程协作模型里有一层关键的缓冲地带：**远端跟踪分支（`origin/main` 这类只读引用）**。`git fetch` 只负责把远端新提交搬进对象库并更新远端跟踪分支，绝不碰你本地的工作分支和工作目录；`git pull` 则等于「`fetch` + 紧接着对当前分支执行 `merge`（或配置的 rebase）」。本文用本地裸仓库当远端实测这一整套行为。

## 操作与核心参数

查看状态与分离下载/合并的常用命令：

```bash
# 只下载远端更新到 origin/* 远端跟踪分支，不改动本地工作分支与工作区
git fetch origin

# 看本地分支落后远端多少（基于刚 fetch 下来的 origin/main 计算）
git status -sb

# 手动合并已下载的远端跟踪分支（和 fetch + pull 等价拆步）
git merge origin/main

# 清理远端已经删除分支残留在本地的 origin/* 引用
git fetch --prune origin
# 或让以后每次 fetch/pull 自动 prune：git config --global fetch.prune true

# 推荐写脚本或求稳时使用 --ff-only：只快进，绝不悄悄产生合并提交
git pull --ff-only origin main
```

| 命令 / 引用 | 实测作用范围 | 对本地工作区影响 |
|---|---|---|
| `git fetch origin` | 更新 `refs/remotes/origin/*` 远端跟踪分支引用并拉入新 commit 对象，**不移动当前分支 `HEAD`** | 零影响：本地文件内容与 `HEAD` 完全不变（实测 `local_HEAD_moved=False`、`working_file_still` 仍为 `v1`） |
| `origin/main` 远端跟踪引用 | fetch 后指向远端 `main` 的最新提交（实测已更新到新提交 `sha_c2`），`git status -sb` 显示本地落后（`behind_in_status=True`） | 不能直接在上面改代码（它是只读性质的跟踪引用），要用 `git merge origin/main` 把改动合进本地分支 |
| `git pull`（默认 merge 模式） | `fetch` 之后立即把远端跟踪分支 merge 进当前本地分支（干净无分叉时可快进） | 直接更新工作区文件（实测 pull 后 `HEAD` 等于新提交、文件内容变成 `v2-new-on-server`） |
| `git fetch` 默认与 `--prune` 对远端删分支的反应 | 远端分支删除后，普通 `fetch` 在默认未开 `fetch.prune` 配置下**保留**本地已有的 `origin/<分支>` 引用（实测仍列出）；加 `--prune` 后才清除过期跟踪引用 | `--prune` 只清 `origin/*` 远端跟踪引用，**不会删你本地的本地分支**（进阶测试本地分支保留 `local_branch_kept=True`） |
| 工作区有未提交改动时的保护 | `fetch` 随时安全执行不动工作区；`pull` 若合并需要覆盖你未提交改动的文件会被 Git 拒绝 | 进阶实测脏文件在 pull 被拒后保持原样（`file_still_dirty_after_reject` 不变） |
| `git pull --ff-only` 分叉时 | 本地与远端各自有新提交（分叉）时 `--ff-only` 拒绝创建合并提交并返回非零 | 团队要求线性历史时配合本地 rebase 使用；普通 `--no-ff`/默认 pull 允许时则创建双父合并提交 |

## 本机实测：fetch 后 HEAD 不动、origin/main 已新，pull 后工作区才前进

基础脚本建本地裸远端 `origin.git` 和推送仓库 A、克隆仓库 B：A 推送新提交（`v2-new-on-server`）到远端后，在 B 里分别测试 `git fetch origin` 前后的 `HEAD`、远端跟踪引用与工作区文件内容变化，随后实测远端分支删除后普通 fetch 与 `--prune` 对过期 `origin/temp-stale` 引用的清理差别，最后在 B 执行 `git pull` 看本地分支与文件内容更新。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import shutil
import subprocess
from pathlib import Path

GIT = shutil.which('git')
assert GIT

LAB = Path.cwd() / 'fetch-pull-lab'
BARE = LAB / 'origin.git'
A = LAB / 'repoA'
B = LAB / 'repoB'
HOOKS = LAB / 'hooks'
HOOKS.mkdir(parents=True)

ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(LAB / 'gitconfig'),
    'GIT_TERMINAL_PROMPT': '0', 'GIT_PAGER': 'cat',
    'GIT_AUTHOR_NAME': 'Lab', 'GIT_AUTHOR_EMAIL': 'lab@example.test',
    'GIT_COMMITTER_NAME': 'Lab', 'GIT_COMMITTER_EMAIL': 'lab@example.test',
}


def git(args, cwd, check=True):
    r = subprocess.run([GIT, *args], cwd=str(cwd), env=ENV, capture_output=True, timeout=30)
    out = (r.stdout + r.stderr).decode('utf-8', errors='replace').replace('\r\n', '\n')
    if check and r.returncode != 0:
        raise AssertionError(f'git {args} failed rc={r.returncode}:\n{out}')
    return r.returncode, out.strip()


run_git = git
git(['init', '-q', '--bare', '-b', 'main', str(BARE)], LAB)
for p in (A,):
    p.mkdir(parents=True)
    git(['init', '-q', '-b', 'main'], p)
    git(['config', 'user.name', 'Lab'], p)
    git(['config', 'user.email', 'lab@example.test'], p)
    git(['config', 'commit.gpgsign', 'false'], p)
    git(['config', 'core.hooksPath', str(HOOKS)], p)
    (p / 'data.txt').write_text('v1\n', encoding='utf-8')
    git(['add', '.'], p)
    git(['commit', '-qm', 'c1'], p)
    git(['remote', 'add', 'origin', str(BARE)], p)
    git(['push', '-q', 'origin', 'main'], p)

git(['clone', '-q', str(BARE), str(B)], LAB)
git(['config', 'user.name', 'Lab'], B)
git(['config', 'user.email', 'lab@example.test'], B)
git(['config', 'commit.gpgsign', 'false'], B)
git(['config', 'core.hooksPath', str(HOOKS)], B)

# A creates temp remote branch & pushes; pushes new commit c2 on main; then deletes remote feature branch
git(['branch', 'temp-remote-branch'], A)
git(['push', '-q', 'origin', 'temp-remote-branch'], A)
(A / 'data.txt').write_text('v2-new-on-server\n', encoding='utf-8')
git(['commit', '-qam', 'c2 server change'], A)
sha_c2 = git(['rev-parse', 'HEAD'], A)[1]
git(['push', '-q', 'origin', 'main'], A)
git(['push', '-q', 'origin', '--delete', 'temp-remote-branch'], A)

# Before fetch in B:
head_b_before = git(['rev-parse', 'HEAD'], B)[1]
content_before = (B / 'data.txt').read_text(encoding='utf-8').strip()
git(['fetch', 'origin'], B)
head_b_after_fetch = git(['rev-parse', 'HEAD'], B)[1]
origin_main_after_fetch = git(['rev-parse', 'origin/main'], B)[1]
content_after_fetch = (B / 'data.txt').read_text(encoding='utf-8').strip()
_, status_sb = git(['status', '-sb'], B)
temp_ref_after_fetch = ('origin/temp-remote-branch' in git(['branch', '-r'], B)[1])  # deleted before first fetch so NOT present -> test stale ref with second branch!

# Better stale ref test: create temp2 branch, fetch so B sees it, then delete on remote, fetch (without prune) vs fetch --prune
git(['branch', 'temp-stale'], A)
git(['push', '-q', 'origin', 'temp-stale'], A)
git(['fetch', '-q', 'origin'], B)
has_stale_after_first_fetch = 'origin/temp-stale' in git(['branch', '-r'], B)[1]
git(['push', '-q', 'origin', '--delete', 'temp-stale'], A)
git(['fetch', '-q', 'origin'], B)  # plain fetch default prune depends config; check presence dynamically
stale_after_plain_fetch = 'origin/temp-stale' in git(['branch', '-r'], B)[1]
git(['fetch', '-q', '--prune', 'origin'], B)
stale_after_prune = 'origin/temp-stale' in git(['branch', '-r'], B)[1]

# Create local branch keep-local in B to verify --prune never deletes local branches
git(['branch', 'keep-local-branch'], B)
git(['fetch', '-q', '--prune', 'origin'], B)
local_branch_kept = 'keep-local-branch' in git(['branch', '--list'], B)[1]

# Now git pull in B (clean tree, behind 1 -> fast-forward)
git(['pull', '-q', 'origin', 'main'], B)
head_b_after_pull = git(['rev-parse', 'HEAD'], B)[1]
content_after_pull = (B / 'data.txt').read_text(encoding='utf-8').strip()

assert head_b_before == head_b_after_fetch and content_before == content_after_fetch == 'v1'
assert origin_main_after_fetch == sha_c2 and head_b_after_fetch != origin_main_after_fetch
assert has_stale_after_first_fetch and not stale_after_prune and local_branch_kept
assert head_b_after_pull == sha_c2 and content_after_pull == 'v2-new-on-server'
behind_marker = 'behind' in status_sb

print(f'after_git_fetch: local_HEAD_moved={head_b_before != head_b_after_fetch} working_file_still=[{content_after_fetch}] remote_tracking_ref_updated_to_new_commit={origin_main_after_fetch == sha_c2} behind_in_status={behind_marker}')
print(f'stale_remote_ref_test: visible_after_initial_fetch={has_stale_after_first_fetch} after_plain_fetch_still_listed={stale_after_plain_fetch} after_fetch_prune_gone={not stale_after_prune}')
print(f'fetch_prune_only_prunes_remote_refs: local_branch_kept={local_branch_kept}')
print(f'after_git_pull: local_HEAD_equals_new_commit={head_b_after_pull == sha_c2} working_file_now=[{content_after_pull}]')
print('ALL_ASSERTIONS_PASSED')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
after_git_fetch: local_HEAD_moved=False working_file_still=[v1] remote_tracking_ref_updated_to_new_commit=True behind_in_status=True
stale_remote_ref_test: visible_after_initial_fetch=True after_plain_fetch_still_listed=True after_fetch_prune_gone=True
fetch_prune_only_prunes_remote_refs: local_branch_kept=True
after_git_pull: local_HEAD_equals_new_commit=True working_file_now=[v2-new-on-server]
ALL_ASSERTIONS_PASSED
```

![git fetch 与 git pull 的本质区别：远端跟踪分支、--prune 清理与脏工作区保护实测 终端实测输出截图](/images/git-fetch-pull-output.png)

第一行把「下载」和「合并」拆得干干净净：远端已经推到新提交后，在 B 跑 `git fetch origin`，`local_HEAD_moved=False`（本地分支指针一寸没动），工作区文件内容仍然是 `v1`（`working_file_still` 为旧值），但 `remote_tracking_ref_updated_to_new_commit=True`（`origin/main` 已经指向了新提交），`git status -sb` 也正确提示 `behind_in_status=True`（本地落后远端 1 个提交）。这就是为什么 `fetch` 适合随时安全执行——看看别人推了什么完全不会打断你手里的活儿。过期引用测试里：远端删掉 `temp-stale` 分支后，普通 `fetch` 因为默认没开 `fetch.prune` 仍然把旧的 `origin/temp-stale` 留在列表里（`after_plain_fetch_still_listed=True`），执行 `git fetch --prune` 后立刻消失（`after_fetch_prune_gone=True`），而我们在 B 本地自建的分支 `keep-local-branch` 完好无损（`local_branch_kept=True`）。最后 `git pull` 执行后本地 `HEAD` 才追上新提交（`local_HEAD_equals_new_commit=True`），工作区文件同步更新为 `v2-new-on-server`。

## 常见报错与排查对照

拉取远端代码时的常见困惑与对策：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 `git pull` 时自动生成了一个我没想要的 `Merge branch 'main' of ...` 合并提交 | 本地在落后于远端期间自己也做了本地提交，本地与远端分叉，默认 `pull` 用 merge 策略合并两边产生双父提交 | 要么在拉取前把本地提交整理干净；要么使用 `git pull --rebase` 把本地未推送提交变基到远端最新提交之后（尚未推送的私有提交变基是安全的） |
| `git branch -r` 里一堆远端早就删掉了的分支删不掉 | 远端分支删除只发生在服务器上，本地缓存的 `origin/xxx` 引用默认不会因普通 fetch 自动清理 | 执行一次 `git fetch --prune`（或 `git remote prune origin` 不下载直接按远端列表清理引用）；注意这不会动你的本地分支 |
| `git fetch` 完之后以为 `git checkout origin/main` 就切到最新分支开发了 | `origin/main` 是远端跟踪引用，checkout 它会进入 **detached HEAD** 游离头指针状态，直接在上面 commit 不挂任何分支容易丢 | 在本地分支上 `git merge origin/main` 或 `git switch -c 新分支 origin/main` 创建本地分支再开发 |
| 不想每次输 `git fetch --prune`，想让 pull/fetch 自动清理 | 手动加参数容易忘，而且默认 `pull` 也不清理远端引用 | 执行 `git config --global fetch.prune true` 写入全局配置（或在仓库 local 配置里设），以后每次 `fetch`/`pull` 自动 prune |
| 拉代码报错 `refusing to merge unrelated histories` | 两个独立 `git init` 出来的历史没有共同祖先（比如本地新建仓库后拉了一个已有的远端仓库），Git 默认拒绝合并不相关历史 | 先确认确实应该把两个独立仓库合到一起，确实需要再显式加 `--allow-unrelated-histories`；多数情况是远端地址或分支名指错了先检查 `git remote -v` |

## 进阶实战：脏工作区挡下 pull 但挡不下 fetch、分叉下 --ff-only 拒绝与普通合并

进阶脚本模拟两个容易在脚本里混淆的场景：第一，本地 `f.txt` 有未提交修改而远端恰好也改了同一个文件——分别测 `git fetch` 与 `git pull` 的行为和退出码；第二，在本地旧基线上提交一笔本地独有改动（与远端新提交形成分叉）后，先跑 `git pull --ff-only` 看是否拒绝，再执行允许合并的 pull 查看生成的提交父提交个数（`rev-list --parents` 的字段数 = 1 个 commit SHA + N 个父 SHA）。

```python
import os
import shutil
import subprocess
from pathlib import Path

GIT = shutil.which('git')
assert GIT

LAB = Path.cwd() / 'pull-guard-lab'
BARE = LAB / 'origin.git'
A = LAB / 'repoA'
B = LAB / 'repoB'
HOOKS = LAB / 'hooks'
HOOKS.mkdir(parents=True)

ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(LAB / 'gitconfig'),
    'GIT_TERMINAL_PROMPT': '0', 'GIT_PAGER': 'cat',
    'GIT_AUTHOR_NAME': 'Lab', 'GIT_AUTHOR_EMAIL': 'lab@example.test',
    'GIT_COMMITTER_NAME': 'Lab', 'GIT_COMMITTER_EMAIL': 'lab@example.test',
}


def git(args, cwd, check=True):
    r = subprocess.run([GIT, *args], cwd=str(cwd), env=ENV, capture_output=True, timeout=30)
    out = (r.stdout + r.stderr).decode('utf-8', errors='replace').replace('\r\n', '\n')
    if check and r.returncode != 0:
        raise AssertionError(f'git {args} failed rc={r.returncode}: {out}')
    return r.returncode, out.strip()


git(['init', '-q', '--bare', '-b', 'main', str(BARE)], LAB)
A.mkdir()
git(['init', '-q', '-b', 'main'], A)
git(['config', 'user.name', 'Lab'], A)
git(['config', 'user.email', 'lab@test'], A)
git(['config', 'commit.gpgsign', 'false'], A)
git(['config', 'core.hooksPath', str(HOOKS)], A)
(A / 'f.txt').write_text('base\n', encoding='utf-8')
git(['add', '.'], A)
git(['commit', '-qm', 'base'], A)
git(['remote', 'add', 'origin', str(BARE)], A)
git(['push', '-q', 'origin', 'main'], A)

git(['clone', '-q', str(BARE), str(B)], LAB)
git(['config', 'user.name', 'Lab'], B)
git(['config', 'user.email', 'lab@test'], B)
git(['config', 'commit.gpgsign', 'false'], B)
git(['config', 'core.hooksPath', str(HOOKS)], B)

# 1. Dirty local edits conflicting with incoming pull -> pull merge refuses, fetch succeeds
(B / 'f.txt').write_text('dirty-local-edit\n', encoding='utf-8')
(A / 'f.txt').write_text('server-new-edit\n', encoding='utf-8')
git(['commit', '-qam', 'server edit'], A)
git(['push', '-q', 'origin', 'main'], A)

rc_fetch, _ = git(['fetch', 'origin'], B, check=False)
dirty_after_fetch = (B / 'f.txt').read_text(encoding='utf-8').strip()
rc_pull_dirty, out_pull_dirty = git(['pull', '--no-edit', 'origin', 'main'], B, check=False)
dirty_after_failed_pull = (B / 'f.txt').read_text(encoding='utf-8').strip()
pull_blocked_dirty = (rc_pull_dirty != 0 and ('local changes' in out_pull_dirty or 'overwritten' in out_pull_dirty))

# 2. Diverged branch with pull --ff-only vs merge pull
git(['checkout', '--', 'f.txt'], B)  # restore clean worktree for next isolated test? Use switch/restore: checkout -- path valid
# Make local commit in B on older base, while remote already has server edit -> diverged from origin/main
(B / 'local-only.txt').write_text('local commit\n', encoding='utf-8')
git(['add', 'local-only.txt'], B)
git(['commit', '-qm', 'local diverge commit'], B)

rc_ff_only, out_ff = git(['pull', '--ff-only', 'origin', 'main'], B, check=False)
ff_only_blocked = (rc_ff_only != 0 and ('fast-forward' in out_ff.lower() or 'ff' in out_ff.lower()))
rc_merge_pull, _ = git(['pull', '--no-edit', '--no-ff', 'origin', 'main'], B, check=False)
parents_of_head = git(['rev-list', '--parents', '-n', '1', 'HEAD'], B)[1].split()
is_merge_commit = len(parents_of_head) == 3

assert rc_fetch == 0 and dirty_after_fetch == 'dirty-local-edit' and pull_blocked_dirty and dirty_after_failed_pull == 'dirty-local-edit'
assert ff_only_blocked and rc_merge_pull == 0 and is_merge_commit

print(f'dirty_worktree_pull_protection: fetch_succeeded_with_exit={rc_fetch} file_after_fetch=[{dirty_after_fetch}] dirty_pull_rejected={pull_blocked_dirty} file_still_dirty_after_reject=[{dirty_after_failed_pull}]')
print(f'diverged_pull_ff_only: exit_nonzero={ff_only_blocked} (refuses creating merge commit on diverged branches)')
print(f'diverged_pull_no_ff_merge: exit_code={rc_merge_pull} resulting_commit_parents_count={len(parents_of_head)} (merge commit created when allowed)')
print('ALL_ASSERTIONS_PASSED')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
dirty_worktree_pull_protection: fetch_succeeded_with_exit=0 file_after_fetch=[dirty-local-edit] dirty_pull_rejected=True file_still_dirty_after_reject=[dirty-local-edit]
diverged_pull_ff_only: exit_nonzero=True (refuses creating merge commit on diverged branches)
diverged_pull_no_ff_merge: exit_code=0 resulting_commit_parents_count=3 (merge commit created when allowed)
ALL_ASSERTIONS_PASSED
```

第一组结果清晰展示了 fetch 的非侵入性：本地 `f.txt` 改脏后，`git fetch` 依然返回 `fetch_succeeded_with_exit=0` 成功拉取远端信息，本地脏文件内容原封不动（`file_after_fetch` 仍是本地修改文本）；接着执行普通 `git pull` 时被安全机制拒绝（`dirty_pull_rejected=True`），因为 merge 会覆盖未提交改动，报错拒绝后本地文件依然是你的修改内容（`file_still_dirty_after_reject` 未变）——所以「只想看看远端有什么更新但手头代码还没改完」时，先 `git fetch` 是最安全的动作。第二组分叉测试里，本地和远端各自有一笔对方没有的提交时，`git pull --ff-only` 拒绝执行（`exit_nonzero=True`，因为无法纯快进对齐、必须创建合并或变基）；改用允许合并的 `pull --no-edit --no-ff` 后退出码 `0`，`rev-list --parents -n 1 HEAD` 输出字段数达到 `3`（1 个自身提交哈希 + **2 个父提交哈希**，`resulting_commit_parents_count=3`），证实确实创建了一个双父合并提交——以后在 `git log --graph` 里看到这种多出来的合并节点，就知道是 `pull` 默认合并策略产生的。

## 注意事项与适用边界

- 本文测试里的远端 URL 是本地目录路径（沙盒内 `origin.git`），推送和 fetch 行为与网络远端一致；实际连 GitHub 等 HTTPS 远端时记得配好 `credential.helper` 或 SSH key，避免非交互环境卡在密码提示
- `git pull --rebase` 会重写「本地尚未推送」提交的哈希：只对自己还没 push 出去的本地提交使用是安全的，**已经推送到公共分支的提交不要 pull --rebase 再强推**
- 仓库配置 `pull.rebase` 未设置时较新版本 Git 遇到分叉 pull 会提示指定合并策略（`fatal: Need to specify how to reconcile divergent branches`）——团队 CI 脚本最好显式写清 `pull --ff-only`、`pull --rebase` 或 `pull --no-ff` 之一，不依赖默认行为
- `fetch --prune` 只删除远端已不存在的 `origin/<分支>` 跟踪引用，如果 `origin` 这个 remote 本身已经删掉了，对应整组 `refs/remotes/origin/*` 随 `git remote remove origin` 一并移除

