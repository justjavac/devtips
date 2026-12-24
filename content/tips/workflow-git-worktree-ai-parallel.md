---
title: 并行任务目录隔离：git worktree 多工作区实测与安全清理坑
slug: workflow-git-worktree-ai-parallel
summary: 用 git worktree 并行跑多个隔离分支目录，实测主区零污染、强制清理边界与孤儿记录。
category: workflow
tools:
- git
toolVersion: git 2.45.2 (Windows) / Python 3.13.10
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- git
- git-workflow
- troubleshooting
---

让多个编码助手（或几条并行开发任务）同时改同一个仓库时，最头疼的是大家都在同一个工作目录里切来切去：A 刚改的半成品被 B 一个 checkout 覆盖，或者未提交的脏改动互相串味。

`git worktree`（附加工作树）就是为这种场景设计的：同一个 `.git` 对象库外挂多个独立工作目录，每个目录检出不同分支，文件改动物理隔离、Git 历史共享。这篇在本机临时仓库里真实拉起多个 worktree 并行改代码，实测主目录隔离、已占用分支保护、脏目录删除拦截，以及「直接手动删文件夹留下孤儿管理记录」的坑。

## 操作与核心参数

给每个并行任务创建独立分支加独立工作目录，任务完成后用 `git worktree remove` 规范回收：

```bash
# 在仓库根目录执行：为每个任务从 main 拉出独立分支并检出到兄弟目录
git worktree add -b task-a ../wt-task-a main
git worktree add -b task-b ../wt-task-b main
git worktree add -b task-c ../wt-task-c main

# 查看所有工作区与对应分支
git worktree list

# 任务完成合并后，规范移除工作目录并回收管理记录
git worktree remove ../wt-task-a
# 若工作区里有未提交改动，默认会被拒绝；确认放弃才加 --force
git worktree remove --force ../wt-task-c
# 如果之前是手动 rm -rf 删掉的目录，用 prune 清理残留的 gitdir 指针记录
git worktree prune
```

| 命令 / 行为 | 实测结果 | 使用建议 |
|---|---|---|
| `git worktree add -b <新分支> <目录> main` | 创建独立目录与新分支（本例从 1 个主工作区扩到 `4` 个 worktree 条目，分支分别为 `main`、`task-a/b/c`） | 每个并行任务用各自新分支名；不要多个目录检同一分支 |
| 各工作区文件与未提交状态 | 在 `task-a` 新增文件并提交、在 `task-b` 改文件提交、在 `task-c` 留未跟踪文件时，主工作区 `git status --porcelain` 为空且文件保持原值 | 物理目录隔离，不会像在同一目录切分支那样互相覆盖未保存改动 |
| `git worktree remove <干净目录>` | 不带 `--force` 移除干净目录返回 `exit=0` 并删除目录 | 回收首选正规命令，它会同时清理 `.git/worktrees/` 下的管理文件 |
| `git worktree remove`（目录有未提交/未跟踪文件） | 实测返回 **`exit=128`** 拒绝删除，目录原样保留（`dirty_dir_still_exists=True`） | Git 的内置防误删护栏；只有确认未提交内容不要了才加 `--force` |
| 手动 `rm -rf` 直接删 worktree 目录 | 目录文件没了，但 `.git/worktrees/` 里留下带 `prunable` 属性的残留管理记录，`worktree list` 仍能看到它 | 删完手动目录后执行 `git worktree prune` 清理（进阶实测 prune 后彻底消失） |
| 同一分支在两个 worktree 重复检出 | 拒绝并报 `fatal: 'main' is already used by worktree at ...`（退出码 `128`） | Git 防止两个目录同时更新同一个分支引用；需要平行开发就开新分支 |

## 本机实测：3 个并行分支目录同时作业与有脏文件时的删除保护

基础脚本在本地临时仓库（隔离全部全局 Git 配置与 hooks）里先建主分支提交初始文件，再用 `git worktree add` 一次性开出 `wt-a`、`wt-b`、`wt-c` 三个分支工作区：分别在 A 写新文件提交、B 改同名文件提交、C 留下未提交文件，随后依次测试不带 `--force` 移除干净目录 A、不带 `--force` 移除有未提交内容的 C、加 `--force` 移除 C，全程核对目录与 `worktree list --porcelain` 条目数。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`python demo.py`），你可以直接复制保存后运行复现：

```python
import os
import shutil
import subprocess
from pathlib import Path

GIT = shutil.which('git')
assert GIT

LAB = Path.cwd() / 'wt-lab'
EMPTY_HOOKS = LAB / 'empty-hooks'
EMPTY_HOOKS.mkdir(parents=True)

GIT_ENV = {
    **os.environ,
    'GIT_CONFIG_NOSYSTEM': '1',
    'GIT_CONFIG_GLOBAL': str(LAB / 'empty-gitconfig'),
    'GIT_TERMINAL_PROMPT': '0',
    'GIT_PAGER': 'cat',
    'GIT_AUTHOR_NAME': 'Lab Bot', 'GIT_AUTHOR_EMAIL': 'lab@example.test',
    'GIT_COMMITTER_NAME': 'Lab Bot', 'GIT_COMMITTER_EMAIL': 'lab@example.test',
}


def git(*args, cwd=LAB, expect=0):
    r = subprocess.run([GIT, *args], cwd=str(cwd), env=GIT_ENV, capture_output=True, timeout=30)
    out = (r.stdout + r.stderr).decode('utf-8', errors='replace').replace('\r\n', '\n')
    if expect is not None and r.returncode != expect:
        raise AssertionError(f'git {args} rc={r.returncode} expected {expect}:\n{out}')
    return r.returncode, out


repo = LAB / 'main-repo'
repo.mkdir(parents=True)
git('init', '-q', '-b', 'main', cwd=repo)
git('config', 'user.name', 'Lab Bot', cwd=repo)
git('config', 'user.email', 'lab@example.test', cwd=repo)
git('config', 'commit.gpgsign', 'false', cwd=repo)
git('config', 'core.hooksPath', str(EMPTY_HOOKS), cwd=repo)
(repo / 'shared.txt').write_text('original-line\n', encoding='utf-8')
(repo / 'base.txt').write_text('base\n', encoding='utf-8')
git('add', '.', cwd=repo)
git('commit', '-q', '-m', 'init', cwd=repo)

wt_a = LAB / 'wt-a'
wt_b = LAB / 'wt-b'
wt_c = LAB / 'wt-c'
for path, branch in [(wt_a, 'task-a'), (wt_b, 'task-b'), (wt_c, 'task-c')]:
    git('worktree', 'add', '-q', '-b', branch, str(path), cwd=repo)

# Parallel edits in isolated worktrees
(wt_a / 'feature-a.py').write_text('print("feature-a")\n', encoding='utf-8')
git('add', 'feature-a.py', cwd=wt_a)
git('commit', '-q', '-m', 'feat: add feature-a', cwd=wt_a)

(wt_b / 'shared.txt').write_text('edited-by-b\n', encoding='utf-8')
git('add', 'shared.txt', cwd=wt_b)
git('commit', '-q', '-m', 'edit shared in b', cwd=wt_b)

(wt_c / 'uncommitted.txt').write_text('dirty-work\n', encoding='utf-8')

_, st_main = git('status', '--porcelain', cwd=repo)
main_untouched = (st_main.strip() == '')
main_shared_val = (repo / 'shared.txt').read_text(encoding='utf-8').strip()
a_has_feat = (wt_a / 'feature-a.py').exists()
b_has_feat = (wt_b / 'feature-a.py').exists()
_, st_c = git('status', '--porcelain', cwd=wt_c)
wt_c_dirty = (st_c.strip() != '')

_, wt_list_out = git('worktree', 'list', '--porcelain', cwd=repo)
branches = sorted(line.split('refs/heads/')[1] for line in wt_list_out.splitlines() if line.startswith('branch refs/heads/'))
worktree_entries = sum(1 for line in wt_list_out.splitlines() if line.startswith('worktree '))

# Remove clean wt-a without force
rc_rm_a, _ = git('worktree', 'remove', str(wt_a), cwd=repo, expect=None)
# Dirty wt-c removal without --force must fail and keep directory
rc_rm_dirty, rm_dirty_out = git('worktree', 'remove', str(wt_c), cwd=repo, expect=None)
dirty_still_exists = wt_c.exists()
rc_rm_force, _ = git('worktree', 'remove', '--force', str(wt_c), cwd=repo, expect=None)

_, list_after = git('worktree', 'list', '--porcelain', cwd=repo)
remaining_wts = sum(1 for line in list_after.splitlines() if line.startswith('worktree '))

assert main_untouched and main_shared_val == 'original-line'
assert a_has_feat and not b_has_feat and wt_c_dirty
assert worktree_entries == 4 and branches == ['main', 'task-a', 'task-b', 'task-c']
assert rc_rm_a == 0 and not wt_a.exists()
assert rc_rm_dirty != 0 and dirty_still_exists and ('force' in rm_dirty_out or 'modified' in rm_dirty_out)
assert rc_rm_force == 0 and remaining_wts == 2

print(f'parallel_worktrees_created: entries={worktree_entries} branches={branches}')
print(f'main_worktree_isolated: status_clean={main_untouched} shared_content_unchanged={main_shared_val == "original-line"}')
print(f'branch_file_isolation: task_a_has_new_file={a_has_feat} task_b_missing_unmerged_file={not b_has_feat}')
print(f'clean_remove_without_force_exit={rc_rm_a} dirty_remove_without_force_exit={rc_rm_dirty} dirty_dir_still_exists={dirty_still_exists}')
print(f'force_remove_exit={rc_rm_force} remaining_worktree_entries={remaining_wts}')
print('ALL_ASSERTIONS_PASSED')
```

在干净临时目录中执行 `python demo.py` 的真实输出如下（本次执行退出码为 0）：

```text
parallel_worktrees_created: entries=4 branches=['main', 'task-a', 'task-b', 'task-c']
main_worktree_isolated: status_clean=True shared_content_unchanged=True
branch_file_isolation: task_a_has_new_file=True task_b_missing_unmerged_file=True
clean_remove_without_force_exit=0 dirty_remove_without_force_exit=128 dirty_dir_still_exists=True
force_remove_exit=0 remaining_worktree_entries=2
ALL_ASSERTIONS_PASSED
```

![并行任务目录隔离：git worktree 多工作区实测与安全清理坑 终端实测输出截图](/images/workflow-git-worktree-ai-parallel-output.png)

这组实测把「隔离」和「护栏」两个核心卖点都验证了：刚建好 3 个附加工作区时 `entries=4` 个 worktree 条目，分支集合精确是 `['main', 'task-a', 'task-b', 'task-c']`。并行改动完成后主工作区 `status_clean=True shared_content_unchanged=True`——主目录的 `shared.txt` 原封不动；分支隔离也符合预期：`task-a` 目录里有自己新建的 `feature-a.py`（`task_a_has_new_file=True`），而没合入该提交的 `task-b` 目录里没有这个文件（`task_b_missing_unmerged_file=True`）。清理护栏数字很有参考价值：移除干净的 `wt-a` 返回 `clean_remove_without_force_exit=0`；对留下未跟踪文件的 `wt-c` 执行不带 `--force` 的移除，Git 返回 **`dirty_remove_without_force_exit=128`** 并且 `dirty_dir_still_exists=True`（文件一点没丢）；直到明确加 `--force` 后 `wt-c` 才被强制删掉，最终 `remaining_worktree_entries=2`（主目录加此前未删的 `wt-b`，注意本例最后还剩 `wt-b` 是因为脚本只删了 `a` 和 `c`）。

## 常见报错与排查对照

把 worktree 用进自动化并行工作流时常见的坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `git worktree add` 时报分支已被占用 `already used by worktree` | 同一个分支已经检出在另一个 worktree 目录里 | 为每个并行任务开独立分支（`git worktree add -b task-x-2 ../wt2 main`）；不要试图强行让两个目录写同一分支 |
| 在 worktree 里提交报 `Author identity unknown` 或混入了用户真实身份 | 脚本/子进程没配局部 `user.name` 和 `user.email`，或者继承了调用者全局配置 | 自动化测试仓库显式写 `git config user.name/user.email` 到仓库 local 配置，并设置 `core.hooksPath` 指向空目录隔离全局 hooks |
| 删除了 worktree 文件夹后磁盘空间似乎没释放多少 | worktree 共享主仓库的对象库（`.git/objects`），commit 过的 Git 对象还在主仓库里（另有 ref/reflog 引用） | worktree 只隔离工作区文件，不复制完整历史对象（这正是它比普通 `git clone` 轻量快的原因）；分支合入后不需要的分支再用 `git branch -d` 清理 |
| 主仓库用 `git pull` 后，另一个 worktree 目录里的分支也自动前进了 | 普通本地分支只有在自己 worktree 里执行 merge/rebase 才前进；如果别的 worktree 没有切到该分支则不会动 | 分支 ref 是共享的，但各 worktree 检出的 HEAD 位置独立；跨 worktree 同步代码显式在目标目录里执行 merge |
| 并行任务合并回主分支时互相冲突 | 多个任务同时改了同一文件同一区域（worktree 只隔离工作过程，不消除业务逻辑冲突） | 开工前按模块/文件划分任务边界；合并前在主仓库逐个 rebase 或 merge 小步集成（参考下面对冲突分支的处理） |

## 进阶实战：手动删目录后的 `prunable` 孤儿记录清理与分支重复检出拦截

进阶脚本测试两件实战中高频发生的事：一是模拟有人图省事直接 `rm -rf`（脚本里 `shutil.rmtree`）删掉了 worktree 文件夹而不走 `git worktree remove`，检查 `git worktree list --porcelain` 的残留记录并用 `git worktree prune -v` 清理；二是尝试把主工作区已检出的 `main` 分支再检出到一个新 worktree，验证退出码和拦截文案，并测试改用新分支绕过是否可行。

```python
import os
import shutil
import subprocess
from pathlib import Path

GIT = shutil.which('git')
assert GIT

LAB = Path.cwd() / 'wt-adv-lab'
EMPTY_HOOKS = LAB / 'empty-hooks'
EMPTY_HOOKS.mkdir(parents=True)

GIT_ENV = {
    **os.environ,
    'GIT_CONFIG_NOSYSTEM': '1',
    'GIT_CONFIG_GLOBAL': str(LAB / 'empty-gitconfig'),
    'GIT_TERMINAL_PROMPT': '0',
    'GIT_PAGER': 'cat',
    'GIT_AUTHOR_NAME': 'Lab Bot', 'GIT_AUTHOR_EMAIL': 'lab@example.test',
    'GIT_COMMITTER_NAME': 'Lab Bot', 'GIT_COMMITTER_EMAIL': 'lab@example.test',
}


def git(*args, cwd=LAB, expect=0):
    r = subprocess.run([GIT, *args], cwd=str(cwd), env=GIT_ENV, capture_output=True, timeout=30)
    out = (r.stdout + r.stderr).decode('utf-8', errors='replace').replace('\r\n', '\n')
    if expect is not None and r.returncode != expect:
        raise AssertionError(f'git {args} rc={r.returncode}:\n{out}')
    return r.returncode, out


repo = LAB / 'main-repo'
repo.mkdir(parents=True)
git('init', '-q', '-b', 'main', cwd=repo)
git('config', 'user.name', 'Lab Bot', cwd=repo)
git('config', 'user.email', 'lab@example.test', cwd=repo)
git('config', 'commit.gpgsign', 'false', cwd=repo)
git('config', 'core.hooksPath', str(EMPTY_HOOKS), cwd=repo)
(repo / 'f.txt').write_text('v1\n', encoding='utf-8')
git('add', '.', cwd=repo)
git('commit', '-q', '-m', 'init', cwd=repo)

# 1. Manually deleting worktree folder leaves stale prunable administrative record
wt_orphan = LAB / 'wt-orphan'
git('worktree', 'add', '-q', '-b', 'orphan-branch', str(wt_orphan), cwd=repo)
shutil.rmtree(wt_orphan)  # naive rm -rf of folder only
_, list_before = git('worktree', 'list', '--porcelain', cwd=repo)
has_prunable_before = 'prunable' in list_before and wt_orphan.name in list_before.replace('\\', '/')

rc_prune, prune_out = git('worktree', 'prune', '-v', cwd=repo)
_, list_after = git('worktree', 'list', '--porcelain', cwd=repo)
orphan_gone_after = wt_orphan.name not in list_after and 'orphan-branch' not in list_after

# 2. Same branch cannot be checked out in two worktrees simultaneously
rc_dup, dup_out = git('worktree', 'add', str(LAB / 'wt-dup-main'), 'main', cwd=repo, expect=None)
dup_blocked = (rc_dup == 128 and 'already used by worktree' in dup_out)

# Alternative: add with a fresh branch based on main succeeds
rc_ok_new, _ = git('worktree', 'add', '-q', '-b', 'parallel-fix-2', str(LAB / 'wt-ok-2'), 'main', cwd=repo)
wt_ok_created = (LAB / 'wt-ok-2').is_dir()

assert has_prunable_before and rc_prune == 0 and orphan_gone_after
assert dup_blocked and rc_ok_new == 0 and wt_ok_created

# Clean up extra worktree normally
git('worktree', 'remove', str(LAB / 'wt-ok-2'), cwd=repo)

print(f'manual_folder_delete: prunable_record_left_before_prune={has_prunable_before} prune_exit={rc_prune} prunable_removed_after={orphan_gone_after}')
print(f'duplicate_branch_checkout: exit_code={rc_dup} blocked_with_already_used_worktree_msg={dup_blocked}')
print(f'fresh_branch_from_main_workaround: exit_code={rc_ok_new} created={wt_ok_created}')
print('ALL_ASSERTIONS_PASSED')
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
manual_folder_delete: prunable_record_left_before_prune=True prune_exit=0 prunable_removed_after=True
duplicate_branch_checkout: exit_code=128 blocked_with_already_used_worktree_msg=True
fresh_branch_from_main_workaround: exit_code=0 created=True
ALL_ASSERTIONS_PASSED
```

第一组完美复现了「孤儿 worktree 记录」：手动删掉文件夹后，`worktree list --porcelain` 里确实留下了带 `prunable` 属性的管理记录（`prunable_record_left_before_prune=True`），尽管那个目录在磁盘上已经不存在了。接着执行 `git worktree prune -v` 返回 `prune_exit=0`，再查列表残留条目彻底消失（`prunable_removed_after=True`）。所以自动化脚本用 `try/finally` 清理临时 worktree 时，即使 `finally` 里 fallback 用了直接删目录兜底，最后也应该补一句 `git worktree prune` 保证主仓库元数据干净。第二组验证分支占用保护：对已检出的 `main` 再执行 `worktree add <路径> main` 返回 `exit_code=128` 且报错包含 `already used by worktree`（`blocked_with_already_used_worktree_msg=True`）；而改为从 `main` 拉一个新分支 `git worktree add -b parallel-fix-2 <路径> main` 立即成功（`exit_code=0 created=True`）。

## 注意事项与适用边界

- `git worktree` 不适合在不可信来源的仓库里乱开未审查目录：Git 新版本会检查仓库所有者（dubious ownership 安全提示），自动化跨用户运行脚本需留意文件属主一致
- 每个 worktree 都有自己独立的 `node_modules` / `.venv` 等未跟踪依赖目录（Git 不跟踪它们）：并行测试需要各自安装依赖或做缓存软链，磁盘占用主要来自依赖目录而不是 Git 历史
- 不要给两个 worktree 绑定同一个带写锁的数据库文件或共享本地端口跑测试——worktree 只隔离代码文件，**不隔离系统端口和外部服务资源**（端口冲突参考本站端口可用性检测文章）
- 用完并合入分支后建议三连清理：`git worktree remove <目录>` → `git branch -d <分支>`（已合并安全删除，`-d` 未合并会拦）→ 必要时 `git worktree prune` 核对

