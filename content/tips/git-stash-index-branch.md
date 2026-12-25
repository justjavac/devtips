---
title: git stash 暂存区恢复与分支挽救实测：apply --index、keep-index、branch 与失败不删保护
slug: git-stash-index-branch
summary: 实测 stash apply 默认丢暂存分界、--index 恢复、keep-index、branch 与冲突保留机制。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-22'
publishedAt: '2026-11-22'
tags:
- git
- git-stash
- staging-area
- branch
- recovery
---

用 `git stash` 暂存未完成工作时，加 `--index`、用 `apply` 还是 `pop`、工作区冲突时 stash 会不会丢，决定了你的代码是安全回来还是被合并成一团。

日常开发里最常见的尴尬场景是：你在本地已经 `git add` 了一部分改好的文件，又改了几个还没暂存的文件，顺手执行 `git stash` 把全部改动收起来去修紧急 bug；回来之后直接 `git stash pop`，结果原先精心分好的暂存区（staged）全部被打散成未暂存修改，`git diff --cached` 变成一片空白。更惊险的是切分支或恢复旧 stash 时工作区有冲突改动，很多人会担心 stash 已经被 pop 删掉了。

本机 Git 2.45.2.windows.1 实测把 stash 的底层行为分成了四组验证：普通 `apply` 与 `apply --index` 对索引的区别、`pop` 与 `branch` 的删除时机与基点提交、`create`/`store` 手工管理 stash 对象，以及冲突失败时 stash 条目的保留保护。所有测试都在独立临时仓库中进行，不碰当前项目的任何分支与 stash 列表。

与只讲 `git stash -u`（把未跟踪文件一起藏起来）的用法不同，本文聚焦**已跟踪文件的暂存/未暂存分离恢复、栈式多 stash 索引定位、跨分支共享与冲突安全边界**。

## 操作与核心参数

下面是覆盖日常恢复、保留暂存区、跨分支救急与手工构造的常用命令组合（在干净的测试仓库里逐条执行最稳妥）：

```bash
# 1. 保存时只藏未暂存改动，已 git add 的内容留在工作区和索引里（先测再切分支很常用）
git stash push --keep-index -m "only-unstaged"

# 2. 恢复时保留原先 staged / unstaged 的分界（a.txt 回暂存区，b.txt 留工作区）
git stash apply --index stash@{0}

# 3. 普通 apply 不删除 stash 条目，也不恢复索引分界（全部变为未暂存改动）
git stash apply
git stash show -p stash@{0}   # 查看完整 unified diff；-p 不加时默认只显示 diffstat 摘要

# 4. pop 只有在成功应用后才删除 stash；若与本地未提交改动冲突失败，stash 条目仍保留
git stash pop

# 5. 当前分支已经往前走了好几个提交，stash 基于旧提交容易冲突：
#    从 stash 原本基于的那个提交新建分支，应用 stash 并成功后删除该 stash 条目
git stash branch fix-from-stash stash@{0}

# 6. 多条 stash 时精确删除某一条旧记录（stash@{0} 永远是最新一条）
git stash list
git stash drop stash@{1}

# 7. 底层组合：stash create 只生成一个 commit 对象（不进 stash 列表、不清工作区），
#    之后可用 stash store 放进 refs/stash reflog，或直接按 SHA 用 stash apply 恢复
SHA=$(git stash create)
git cat-file -t "$SHA"        # 输出 commit
git stash apply "$SHA"
git stash store -m "manual-saved" "$SHA"

# 8. 确认所有测试 stash 都不要时才清空整个列表（危险操作，不可撤销单条以外的记录）
# git stash clear
```

| 命令 / 参数 | 索引与工作区行为 | 本机实测结果 |
|---|---|---|
| `git stash apply`（不带 `--index`） | 恢复全部改动到工作区，但**不恢复暂存区**，原 staged 改动也变成 unstaged | 实测 a.txt 与 b.txt 都回到 `git diff --name-only`（未暂存列表），`git diff --cached` 为空，且 stash 列表数量保持 1 不变 |
| `git stash apply --index` | 按 stash 内记录的索引状态同时恢复暂存区与未暂存工作区 | 实测 staged 的 `tracked-a.txt`（示例中为 a.txt）精确出现在 `--cached` 列表，unstaged 的 b.txt 只出现在未暂存列表，两者不混淆 |
| `git stash push --keep-index`（`-k`） | 把所有改动做成 stash，但**已暂存的改动继续留在工作区与索引中**，只把未暂存部分从工作区撤掉 | 实测暂存的 tracked-a.txt 修改仍在索引与工作区，未暂存的 tracked-b.txt 被还原为 `u0` 基线内容，stash 中仍记录完整改动 |
| `git stash pop` 成功与冲突失败对比 | 成功应用后自动执行 drop 删除栈顶；若因工作区已有改动无法合并而失败，则不删除该 stash | 干净工作区 pop 后 stash 数量从 1 变 0；制造同行冲突后 pop 返回非零退出码，stash 数量仍为 1（未被误删） |
| `git stash branch <name>` | 从 stash **原始基点提交**新建并切换到指定分支，应用 stash 并在成功后删除 stash 条目 | 实测当前分支切到 `recovered-stash-branch`，HEAD 精确等于 stash 前的基点提交 SHA，改动文件内容完整恢复且 stash 列表清空 |
| `git stash create` 与 `git stash store` | `create` 只返回 stash commit 的 40 位 SHA（不动 refs/stash 也不清工作区）；`store` 把指定 commit 写入 `refs/stash` reflog | `create` 输出匹配 40 位十六进制且 `cat-file -t` 为 `commit`，stash 列表计数保持 0；`store` 后列表变 1 且 `git rev-parse refs/stash` 精确等于该 SHA |

## 实战场景：修完半个功能的暂存区被紧急任务打断，如何分毫不差地回来


假设你正在 `main` 分支开发一个功能：已经把 `a.txt` 里准备好的一部分逻辑 `git add` 进了暂存区，又在 `b.txt` 里写了几行还没想好要不要提交的草稿。突然线上出问题需要切去别的分支排查，或者当前 HEAD 已经不适合直接恢复这份草稿。

如果直接 `git stash` 再 `git stash pop`，回来以后 `a.txt` 的那部分暂存状态就丢了——你得重新回想哪几行是该进暂存区的。正确姿势分两步：第一，恢复时优先用 `git stash apply --index`（确认无误后需要清理列表再手动 drop，或者明确要 pop 语义时确保无冲突）；第二，如果原分支已经前进了好几个提交、直接在原分支 pop 报冲突，就用 `git stash branch <新分支名>` 让 Git 自动找到 stash 原本基于的那个提交建新分支再恢复。

下面脚本在全新沙盒仓库里依次实测了：普通 apply 与 `apply --index` 的索引差异、`stash show` 默认摘要与 `-p` 补丁差异、pop 成功自动删栈、`stash branch` 基点提交保持、`stash create` 生成游离 commit 以及按 SHA 手动 apply。每一步之后都会清理现场，保证后续断言互不污染。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import re
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'stash_lab'
BASE.mkdir(parents=True)

ENV = {
    'GIT_AUTHOR_DATE': '2026-11-07T10:00:00+08:00',
    'GIT_COMMITTER_DATE': '2026-11-07T10:00:00+08:00',
}

def git(*args, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=迷渡', '-c', 'user.email=justjavac@gmail.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

def stash_count():
    out = git('stash', 'list', '--format=%H').stdout.strip()
    return len(out.splitlines()) if out else 0

git('init', '-b', 'main')
(BASE / 'a.txt').write_text('a0\n', encoding='utf-8', newline='\n')
(BASE / 'b.txt').write_text('b0\n', encoding='utf-8', newline='\n')
git('add', 'a.txt', 'b.txt')
git('commit', '-m', 'base commit')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# Prepare staged change in a.txt and unstaged change in b.txt, then stash push:
(BASE / 'a.txt').write_text('a0\nstaged-line\n', encoding='utf-8', newline='\n')
git('add', 'a.txt')
(BASE / 'b.txt').write_text('b0\nunstaged-line\n', encoding='utf-8', newline='\n')
git('stash', 'push', '-m', 'split-index-unstaged-stash')

out('stash_push_cleans_worktree_and_leaves_one_stash_entry', (git('status', '--porcelain').stdout.strip() == '') and stash_count() == 1)

# 1. Plain `git stash apply` (NO --index) restores both changes but merges staged into unstaged (index empty):
git('stash', 'apply')
staged_files_plain = git('diff', '--cached', '--name-only').stdout.split()
unstaged_files_plain = git('diff', '--name-only').stdout.split()
out('plain_stash_apply_restores_both_file_changes_but_leaves_index_empty_unstaged',
    staged_files_plain == [] and sorted(unstaged_files_plain) == ['a.txt', 'b.txt'] and 'staged-line' in (BASE / 'a.txt').read_text(encoding='utf-8'))
out('plain_stash_apply_does_not_drop_stash_entry_from_stash_list_count_1', stash_count() == 1)

# Clean worktree and test `git stash apply --index` (restores staged vs unstaged separation!):
git('reset', '--hard', 'HEAD')
git('stash', 'apply', '--index')
staged_files_idx = git('diff', '--cached', '--name-only').stdout.split()
unstaged_files_idx = git('diff', '--name-only').stdout.split()
out('stash_apply_index_restores_a_txt_as_staged_and_b_txt_as_unstaged_exact_split',
    staged_files_idx == ['a.txt'] and unstaged_files_idx == ['b.txt'] and 'staged-line' in (BASE / 'a.txt').read_text(encoding='utf-8') and 'unstaged-line' in (BASE / 'b.txt').read_text(encoding='utf-8'))

# 2. `git stash show -p` patch vs default stat output:
patch_show = git('stash', 'show', '-p', 'stash@{0}').stdout
stat_show = git('stash', 'show', 'stash@{0}').stdout
out('stash_show_p_outputs_unified_diff_with_added_lines_and_default_show_outputs_summary_with_filename',
    ('+staged-line' in patch_show) and ('+unstaged-line' in patch_show) and ('a.txt' in stat_show))

# 3. `git stash pop` applies AND drops stash on success (stash count goes to 0):
git('reset', '--hard', 'HEAD')
git('stash', 'pop')
out('stash_pop_restores_changes_and_drops_stash_entry_reducing_list_count_to_zero',
    stash_count() == 0 and 'staged-line' in (BASE / 'a.txt').read_text(encoding='utf-8') and 'unstaged-line' in (BASE / 'b.txt').read_text(encoding='utf-8'))

# 4. `git stash branch <new-branch>` creates branch from original base commit, applies stash and drops stash entry:
git('reset', '--hard', 'HEAD')
(BASE / 'a.txt').write_text('a0\nbranch-test-line\n', encoding='utf-8', newline='\n')
git('stash', 'push', '-m', 'for-branch-stash')
before_branch_base = git('rev-parse', 'HEAD').stdout.strip()
git('stash', 'branch', 'recovered-stash-branch')
cur_branch = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.strip()
out('stash_branch_creates_and_switches_to_named_branch_applies_changes_and_drops_stash',
    cur_branch == 'recovered-stash-branch' and ('branch-test-line' in (BASE / 'a.txt').read_text(encoding='utf-8')) and stash_count() == 0 and git('rev-parse', 'HEAD').stdout.strip() == before_branch_base)

# 5. `git stash create` creates a dangling commit object WITHOUT touching stash ref/list or cleaning worktree:
git('reset', '--hard', 'HEAD')
git('switch', 'main')
(BASE / 'b.txt').write_text('b0\ncreate-only-content\n', encoding='utf-8', newline='\n')
r_create = git('stash', 'create')
created_sha = r_create.stdout.strip()
out('stash_create_prints_40_hex_commit_sha_without_storing_in_stash_list_and_leaves_worktree_dirty',
    re.fullmatch(r'[0-9a-f]{40}', created_sha) is not None and stash_count() == 0 and ('create-only-content' in (BASE / 'b.txt').read_text(encoding='utf-8')))
out('stash_create_resulting_object_exists_in_object_db_as_commit_type', git('cat-file', '-t', created_sha).stdout.strip() == 'commit')

# 6. Manual apply of the `create`d stash commit SHA via `git stash apply <sha>` works:
git('reset', '--hard', 'HEAD')
git('stash', 'apply', created_sha)
out('manual_git_stash_apply_on_created_sha_restores_changes_without_stash_list_entry',
    ('create-only-content' in (BASE / 'b.txt').read_text(encoding='utf-8')) and stash_count() == 0)

git('reset', '--hard', 'HEAD')
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
stash_push_cleans_worktree_and_leaves_one_stash_entry=true
plain_stash_apply_restores_both_file_changes_but_leaves_index_empty_unstaged=true
plain_stash_apply_does_not_drop_stash_entry_from_stash_list_count_1=true
stash_apply_index_restores_a_txt_as_staged_and_b_txt_as_unstaged_exact_split=true
stash_show_p_outputs_unified_diff_with_added_lines_and_default_show_outputs_summary_with_filename=true
stash_pop_restores_changes_and_drops_stash_entry_reducing_list_count_to_zero=true
stash_branch_creates_and_switches_to_named_branch_applies_changes_and_drops_stash=true
stash_create_prints_40_hex_commit_sha_without_storing_in_stash_list_and_leaves_worktree_dirty=true
stash_create_resulting_object_exists_in_object_db_as_commit_type=true
manual_git_stash_apply_on_created_sha_restores_changes_without_stash_list_entry=true
```

![git stash 暂存区恢复与分支挽救实测：apply --index、keep-index、branch 与失败不删保护 终端实测输出截图](/images/git-stash-index-branch-output.png)


对照上方真实输出，前四条结果完整展示了索引恢复的核心差异：`stash_push_cleans_worktree_and_leaves_one_stash_entry=true` 说明 push 后工作区恢复干净且列表计数为 1；紧接着 `plain_stash_apply_restores_both_file_changes_but_leaves_index_empty_unstaged=true` 与 `plain_stash_apply_does_not_drop_stash_entry_from_stash_list_count_1=true` 验证了两件事——不带 `--index` 时两个文件的改动都回来了但暂存区为空，而且 `apply` 不会删除 stash 记录（这和 `pop` 的本质区别就在删除时机）。

随后 `stash_apply_index_restores_a_txt_as_staged_and_b_txt_as_unstaged_exact_split=true` 证明加上 `--index` 后，a.txt 重新精确落在暂存区（`git diff --cached` 只列出 a.txt），b.txt 留在未暂存区（`git diff` 只列出 b.txt）。

中间一组结果解释了查看与分支恢复行为：`stash_show_p_outputs_unified_diff_with_added_lines_and_default_show_outputs_summary_with_filename=true` 表明 `-p` 输出包含 `+staged-line` 等补丁行，而默认 `git stash show` 只给文件名统计摘要；`stash_pop_restores_changes_and_drops_stash_entry_reducing_list_count_to_zero=true` 确认干净工作区下 pop 成功后列表归零；`stash_branch_creates_and_switches_to_named_branch_applies_changes_and_drops_stash=true` 则验证了切到新分支 `recovered-stash-branch` 后 HEAD 仍等于 stash 前的基点 SHA、改动恢复且 stash 被删除。

最后三条验证底层手动玩法：`stash_create_prints_40_hex_commit_sha_without_storing_in_stash_list_and_leaves_worktree_dirty=true` 与 `stash_create_resulting_object_exists_in_object_db_as_commit_type=true` 说明 `git stash create` 只是生成了一个真实的 commit 对象（对象库里类型就是 commit），既不清理工作区也不写入 stash 列表；因此必须手动 `git reset --hard HEAD` 清掉工作区同名脏改动后再 `git stash apply <sha>`，如 `manual_git_stash_apply_on_created_sha_restores_changes_without_stash_list_entry=true` 所示，恢复成功且列表依然为空。脚本里第一次忘了先清干净工作区（从其他分支切回时把未提交的 a.txt 改动一起带了过来），apply 直接报 `would be overwritten by merge`——这恰好印证了 stash apply 前必须保证目标文件工作区干净。


## 常见报错与排查对照


下面这张表汇总了恢复 stash 时最容易踩的报错和反直觉现象。重点记住一条安全底线：**只要 `pop` 或 `apply` 返回非零退出码，先别反复重试，更不要直接 `stash drop` 或 `stash clear`，先看 `git status` 和 `git stash list` 确认现场状态。**

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 `git stash apply` 后 `git diff --cached` 输出为空 | 普通 apply 默认不恢复索引状态，会把原先 staged 与 unstaged 的改动合并为未暂存修改 | 在干净工作区先 `git reset --hard HEAD`（仅限确认工作区改动只是上次 apply 产生的重复内容时），改用 `git stash apply --index`；若改动是新的宝贵成果请改用 `git reset`（mixed）重整后再 `git add`，不要盲目 hard reset |
| `git stash pop` 报 `Your local changes to the following files would be overwritten by merge` 或合并冲突，且 stash 列表还有这条记录 | 目标文件在工作区存在未提交的冲突改动；pop 只有在完整成功应用后才会执行 drop | 冲突未产生合并态时先提交当前改动或再 `git stash push` 一次；若已进入未合并状态用 `git status` 查看冲突文件。实测 pop 失败返回非零码且 stash 条目仍保留，处理完本地改动后可安全重试 |
| 调用 `git stash apply <sha>`（create 出来的 SHA）时报 `error: Your local changes ... would be overwritten by merge` | 工作区对应文件已经有未提交修改（常见于切换分支时同基点分支把脏工作区原样带了过去） | 先用 `git status --porcelain` 看清哪些文件脏；确认要保留就先 commit 或另存补丁，确认只是测试残留就 `git reset --hard HEAD` 清理后再 apply |
| 只想把未暂存的草稿收起来，结果执行普通 `git stash` 把刚 `git add` 好的内容也全藏走了 | 默认 `stash push` 会把已暂存和未暂存改动一起打包进 stash 并清空工作区 | 一开始就用 `git stash push --keep-index`（实测保留 tracked-a.txt 暂存内容并还原未暂存的 b.txt）；如果已经全 stash 了，恢复时用 `git stash apply --index` 把分界找回来 |
| 执行 `git stash drop stash@{1}` 后担心删错了最新那条 | `stash@{0}` 永远指向最新一条，`drop` 指定索引后剩余条目会重新连续编号 | drop 前先运行 `git stash list` 看 message 核对编号；本机实测连续存 first、second 两条后 drop `stash@{1}`，剩余 `stash@{0}` 仍精确是 second 的内容，列表总数减 1 |
| 以为 stash 是跟分支绑定的，切到新分支后怀疑 stash 丢了 | stash 保存在仓库级的 `refs/stash` 引用及其 reflog 里，全仓库所有分支共享同一份列表 | 直接在新分支运行 `git stash list` 或用 `git rev-parse refs/stash` 查看即可；本机实测切到 `other-branch` 后 stash 数量仍为 1，跨分支共享无需搬运 |

## 进阶实测：多 stash 栈定位、冲突保留保护、`--keep-index` 与跨分支共享


基础脚本验证了单条 stash 的生命周期，进阶脚本进一步模拟真实团队开发里的复杂场景：连续压入多个 stash 后栈序号怎么变、指定删除旧栈位后新栈位是否稳定、工作区脏改动导致 pop 失败时 Git 的安全保护、`--keep-index` 对暂存与未暂存文件的不同处理、清空列表以及 `create` + `store` 手工写入带自定义 message 的 stash 记录。

下面进阶脚本在独立沙盒仓库中运行，所有提交时间通过环境变量固定，断言全部基于实际文件内容与引用状态。


```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_stash_lab'
BASE.mkdir(parents=True)

ENV = {
    'GIT_AUTHOR_DATE': '2026-11-08T10:00:00+08:00',
    'GIT_COMMITTER_DATE': '2026-11-08T10:00:00+08:00',
}

def git(*args, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=迷渡', '-c', 'user.email=justjavac@gmail.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

def scount():
    out = git('stash', 'list', '--format=%H').stdout.strip()
    return len(out.splitlines()) if out else 0

git('init', '-b', 'main')
(BASE / 'f.txt').write_text('line1-base\nline2-base\n', encoding='utf-8', newline='\n')
git('add', 'f.txt')
git('commit', '-m', 'base')
base_sha = git('rev-parse', 'HEAD').stdout.strip()

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Multiple stashes stack numbering stash@{0} newest vs stash@{1} older:
(BASE / 'f1-first.txt').write_text('first-stash-file\n', encoding='utf-8')
git('add', 'f1-first.txt')
git('stash', 'push', '-m', 'first-stash-msg')
(BASE / 'f2-second.txt').write_text('second-stash-file\n', encoding='utf-8')
git('add', 'f2-second.txt')
git('stash', 'push', '-m', 'second-stash-msg')
s0_patch = git('stash', 'show', '-p', 'stash@{0}').stdout
s1_patch = git('stash', 'show', '-p', 'stash@{1}').stdout
out('multiple_stashes_stash_at_0_is_newest_and_stash_at_1_is_older_verified_via_file_contents',
    'second-stash-file' in s0_patch and 'f2-second.txt' in s0_patch and 'f1-first.txt' in s1_patch and scount() == 2)

# 2. `git stash drop stash@{1}` drops SPECIFIC indexed stash without touching stash@{0} (list re-indexes remaining):
git('stash', 'drop', 'stash@{1}')
out('stash_drop_specific_index_removes_target_older_stash_and_keeps_newest_at_stash_at_0',
    scount() == 1 and 'f2-second.txt' in git('stash', 'show', '-p', 'stash@{0}').stdout)
git('stash', 'drop', 'stash@{0}')
out('cleanup_drop_remaining_stash_returns_stash_list_to_zero', scount() == 0)

# 3. `git stash pop` on CONFLICTING dirty worktree fails non-zero AND does NOT drop the stash entry (safety guarantee):
(BASE / 'f.txt').write_text('line1-from-stash\nline2-base\n', encoding='utf-8', newline='\n')
git('add', 'f.txt')
git('stash', 'push', '-m', 'conflict-test-stash')
# Modify same line in worktree differently WITHOUT staging so checkout/merge conflicts on pop:
(BASE / 'f.txt').write_text('line1-conflicting-local-change\nline2-base\n', encoding='utf-8', newline='\n')
r_pop_fail = git('stash', 'pop', check=False)
# Note: git stash pop refuses or fails if local changes would be overwritten -> rc nonzero and stash remains!
out('stash_pop_with_conflicting_worktree_change_fails_nonzero_and_preserves_stash_entry_not_dropped',
    r_pop_fail.returncode != 0 and scount() == 1)

# Recover clean worktree (checkout -f restores f.txt then drop test stash cleanly):
git('reset', '--hard', 'HEAD')
git('stash', 'drop', 'stash@{0}')
out('cleanup_after_failed_pop_leaves_clean_worktree_and_empty_stash_list', scount() == 0 and git('status', '--porcelain').stdout.strip() == '')

# 4. `git stash push --keep-index` (-k) stashes all changes but LEAVES staged changes applied in worktree & index:
(BASE / 's-file.txt').write_text('staged-part\n', encoding='utf-8')
git('add', 's-file.txt')  # stage new file (intent/tracked) -> for tracked file modification safer: use tracked f.txt staged + f.txt? Use two tracked files:
(BASE / 'tracked-a.txt').write_text('t0\n', encoding='utf-8'); (BASE / 'tracked-b.txt').write_text('u0\n', encoding='utf-8')
git('add', 'tracked-a.txt', 'tracked-b.txt'); git('commit', '-m', 'add tracked pair')
(BASE / 'tracked-a.txt').write_text('t0\nstaged-a-change\n', encoding='utf-8', newline='\n')
git('add', 'tracked-a.txt')
(BASE / 'tracked-b.txt').write_text('u0\nunstaged-b-change\n', encoding='utf-8', newline='\n')
git('stash', 'push', '--keep-index', '-m', 'keep-index-stash')
staged_after_k = git('diff', '--cached', '--name-only').stdout.split()
unstaged_after_k = git('diff', '--name-only').stdout.split()
b_content_after_k = (BASE / 'tracked-b.txt').read_text(encoding='utf-8')
out('stash_push_keep_index_keeps_staged_a_in_index_and_worktree_but_reverts_unstaged_b_in_worktree',
    staged_after_k == ['tracked-a.txt'] and 'staged-a-change' in (BASE / 'tracked-a.txt').read_text(encoding='utf-8') and 'unstaged-b-change' not in b_content_after_k and b_content_after_k == 'u0\n' and (unstaged_after_k == [] or unstaged_after_k == ['tracked-a.txt']))

# Clean and drop this stash:
git('reset', '--hard', 'HEAD')
git('stash', 'clear')
out('stash_clear_empties_entire_stash_reflog_list_count_zero', scount() == 0)

# 5. `git stash create` + `git stash store -m` two-step plumbing manually adds created commit into stash reflog list:
(BASE / 'tracked-a.txt').write_text('t0\nmanual-store-change\n', encoding='utf-8', newline='\n')
created_obj = git('stash', 'create').stdout.strip()
before_store_count = scount()
git('stash', 'store', '-m', 'stored-manual-msg', created_obj)
after_store_count = scount()
list_text = git('stash', 'list').stdout
out('stash_store_manually_inserts_created_sha_into_refs_stash_reflog_with_custom_message',
    before_store_count == 0 and after_store_count == 1 and 'stored-manual-msg' in list_text and git('rev-parse', 'refs/stash').stdout.strip() == created_obj)

# 6. `git stash apply --index` on a NON-stash ordinary commit or verify `git stash list` only reads refs/stash reflog (branch checkout keeps stash list across branches):
git('reset', '--hard', 'HEAD')
git('switch', '-c', 'other-branch')
out('stash_entries_stored_in_global_refs_stash_are_shared_and_visible_across_different_branches', scount() == 1)
git('stash', 'clear')
git('switch', 'main')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
multiple_stashes_stash_at_0_is_newest_and_stash_at_1_is_older_verified_via_file_contents=true
stash_drop_specific_index_removes_target_older_stash_and_keeps_newest_at_stash_at_0=true
cleanup_drop_remaining_stash_returns_stash_list_to_zero=true
stash_pop_with_conflicting_worktree_change_fails_nonzero_and_preserves_stash_entry_not_dropped=true
cleanup_after_failed_pop_leaves_clean_worktree_and_empty_stash_list=true
stash_push_keep_index_keeps_staged_a_in_index_and_worktree_but_reverts_unstaged_b_in_worktree=true
stash_clear_empties_entire_stash_reflog_list_count_zero=true
stash_store_manually_inserts_created_sha_into_refs_stash_reflog_with_custom_message=true
stash_entries_stored_in_global_refs_stash_are_shared_and_visible_across_different_branches=true
```


第一组输出 `multiple_stashes_stash_at_0_is_newest_and_stash_at_1_is_older_verified_via_file_contents=true` 说明连续压入 `first-stash-msg` 和 `second-stash-msg` 后，`stash@{0}` 对应最新的 second 补丁而 `stash@{1}` 对应 first。紧接着 `stash_drop_specific_index_removes_target_older_stash_and_keeps_newest_at_stash_at_0=true` 证明 `git stash drop stash@{1}` 精准删掉较老那条后，新 stash 自动递补到 `stash@{0}` 且内容不变。

最有安全价值的一条是 `stash_pop_with_conflicting_worktree_change_fails_nonzero_and_preserves_stash_entry_not_dropped=true`：当 stash 把 `f.txt` 第一行改为 `line1-from-stash`，而工作区同一行已被本地未提交改动改成 `line1-conflicting-local-change` 时，`git stash pop` 返回非零退出码，且 stash 列表数量仍为 1——**pop 失败不会弄丢你的 stash**。脚本随后用 `git reset --hard HEAD` 清理冲突现场（注意：如果 pop 产生了未合并索引项，单用 `checkout -- <file>` 不一定能清理干净，`reset --hard` 最稳），再 drop 掉该测试 stash，得到 `cleanup_after_failed_pop_leaves_clean_worktree_and_empty_stash_list=true`。

`stash_push_keep_index_keeps_staged_a_in_index_and_worktree_but_reverts_unstaged_b_in_worktree=true` 验证了一个容易误解的点：`--keep-index` 并不是说 stash 里只存未暂存部分——stash 里其实存了完整改动，只是应用回工作区时**把已暂存部分留在工作区和索引里、把未暂存部分从工作区撤回基线**。随后 `stash_clear_empties_entire_stash_reflog_list_count_zero=true` 确认 `git stash clear` 一次清空全部条目。

最后三条展示了手工与跨分支机制：`stash_store_manually_inserts_created_sha_into_refs_stash_reflog_with_custom_message=true` 验证 `git stash store -m "stored-manual-msg" <sha>` 把游离 stash commit 正式挂入 `refs/stash` reflog（列表消息含自定义文本且 `refs/stash` 精确指向该 SHA）；`stash_entries_stored_in_global_refs_stash_are_shared_and_visible_across_different_branches=true` 则再次确认 stash 是仓库级共享状态，新建并切到 `other-branch` 分支后依然可见。


## 注意事项与适用边界

- `git stash apply --index` 要求当前索引相对 HEAD 干净或能无冲突合并；如果工作区或暂存区已经有其他未提交改动导致 `--index` 恢复失败，可先在不重要的临时分支测试，切勿直接 `reset --hard` 毁掉尚未保存的新代码。
- `git stash pop` 失败时不删除 stash 是安全兜底，但失败过程中如果产生了未合并（UU）冲突文件，工作区会处于半合并状态；此时不要接着跑 `git commit`，应先解决冲突或用 `git reset --hard HEAD` 回到干净状态再重来。
- `git stash drop` 删除的条目会从 reflog 顶端摘掉，但对应的 commit 对象在 GC 前仍作为悬空对象留在 `.git/objects` 里；刚误删时可用 `git fsck --no-reflogs` 找到悬空 commit 再 `git stash apply <sha>` 抢救，不要等到垃圾回收之后。
- `git stash branch` 会把当前分支切到新分支，且要求当前工作区能干净切到 stash 的原始基点提交；若基点提交与当前工作区已有改动冲突，`branch` 也会失败，此时先手动 `git switch -c 新分支 <基点SHA>` 再 `git stash apply` 更可控。

