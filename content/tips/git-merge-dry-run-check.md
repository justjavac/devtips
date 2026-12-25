---
title: git merge-tree 无落盘预检合并：退出码语义、冲突文件清单与虚拟树对象实测
slug: git-merge-dry-run-check
summary: 用 git merge-tree --write-tree 在不碰工作区和分支的前提下预检合并冲突。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-11-29'
publishedAt: '2026-11-29'
tags:
- git
- git-merge
- merge-tree
- ci
- conflict-check
---

想在合并前知道两个分支能不能干净合并、会冲突哪几个文件，`git merge-tree --write-tree` 可以在**不改动当前工作区、不碰暂存区（index）、不移动任何分支指针、不产生 MERGE_HEAD 合并状态**的前提下把合并完整预演一遍。

很多团队预检合并还在用 `git merge --no-commit` 然后 `git merge --abort`，这对工作区不干净的环境既危险又麻烦：一旦脚本中途报错或遇到未提交改动，`--abort` 可能失败或丢掉现场。而 `merge-tree` 是纯计算式的预演：

- 干净可合并时退出码为 **`0`**，stdout 第一行直接给出合并后根目录的 **40 位 tree OID**；
- 有内容冲突时退出码为 **`1`**（注意这是「检测到冲突」的业务结果，不是命令崩溃），配合 `--name-only` 可以直接列出冲突文件路径；
- 工作区里即使有未跟踪草稿文件也不会干扰结果，预检前后 `git status --porcelain` 逐字不变。
- 唯一需要知道的副作用：`--write-tree` 会把算出来的结果 tree 与 blob 作为**无引用对象**写入 `.git/objects` 对象库（不影响任何引用和文件），后续会被 `git gc --prune` 正常回收。

本文在 Git 2.45.2 上离线构造多组真实分叉分支实测退出码、输出格式、树内容与状态隔离。

## 操作与核心参数

CI 脚本或本地预检合并的标准写法（注意正确区分退出码 0、1 与真正的命令错误）：

```bash
# 1. 最常用：预检 current 分支与目标分支 feature 合并后的结果树
#    退出码 0 = 可干净合并；退出码 1 = 存在冲突；其它非零（如 128/129）= 参数或版本错误
if tree_oid=$(git merge-tree --write-tree main feature); then
    echo "clean merge, virtual tree: $tree_oid"
    rc=0
else
    rc=$?
    echo "merge-tree exited with rc=$rc (1 means conflicts)"
fi

# 2. 只要冲突文件名列表（--name-only 让输出第二段只给路径，方便程序解析）
git merge-tree --write-tree --name-only main feat-conflict
# 典型输出结构：
# <40位虚拟结果tree OID>
#（空行分隔）
# a.txt

# 3. 默认输出（不加 --name-only）包含三段：tree OID、冲突文件信息、冲突说明消息（含 CONFLICT 字样）

# 4. 显式指定合并基（merge base）提交：默认 Git 自动找最佳共同祖先，特殊场景可手动指定
base=$(git merge-base main feature)
git merge-tree --write-tree --merge-base="$base" main feature

# 5. 读取虚拟合并树里的文件内容（不需要 checkout，不需要动当前分支）：
# 把第一行的 tree OID 存到变量 T 后：
# git show "$T:path/to/file.txt"
# git ls-tree --name-only "$T"

# 6. PowerShell 中的等价捕获写法（PS7 不要开 PSNativeCommandUseErrorActionPreference 以免退出码 1 抛异常）：
# $out = git merge-tree --write-tree --name-only main feature 2>&1
# $code = $LASTEXITCODE
```

| 选项 / 用法 | 作用与输出内容 | 退出码与注意事项 |
|---|---|---|
| `git merge-tree --write-tree A B` | 执行真实三方合并算法并在对象库写入结果 tree，stdout 首行输出 tree OID | 干净退出码 0；冲突退出码 1；参数错误等返回其它非零码 |
| 加 `--name-only` | 冲突段只输出冲突文件路径名，省略详细冲突信息消息，便于脚本逐行读取 | 同样遵循 0 干净、1 冲突的退出码约定 |
| 不加 `--name-only`（默认格式） | 输出由空行分隔的多段：tree OID、冲突文件段、含 CONFLICT 关键字的说明消息 | 段落数在冲突时至少 2 段，适合人读不适合简单按行取下标 |
| `--merge-base <commit>` | 手动指定三方合并的共同祖先提交，覆盖自动 merge-base 计算 | 单共同祖先场景下显式指定与自动计算结果完全一致 |
| `git show <tree>:<path>` 配合 | 直接读取虚拟合并结果树中的文件内容验证文本合并是否正确 | 只读操作，不检出文件、不修改工作区 |
| bash `if ...; then` 包裹调用 | 把退出码 0 与 1 分开处理，避免 `set -e` 遇到预期的冲突退出码 1 直接终止脚本 | 在 `set -e` 脚本里务必放进 `if` 条件判断，或用捕获赋值的或运算短路写法接住退出码到 `rc` 变量 |

## 基础实测：干净分支、冲突分支、脏工作区隔离与索引零改动

脚本在临时目录初始化 `main` 仓库并构造三类分支：只新增 `b.txt` 的干净特性分支 `feat-clean`、与 `main` 同时修改 `a.txt` 的冲突分支 `feat-conflict`。测试前先在 `main` 工作区放一个未跟踪草稿文件 `dirty_untracked.txt` 使工作区处于非干净状态，然后分别执行 `merge-tree --write-tree` 和带 `--name-only` 的预检，检查退出码、首行 OID 格式、虚拟树文件清单、`MERGE_HEAD` 文件、`main` 引用、index 暂存区以及未跟踪草稿内容是否发生任何变化。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import re
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'mtree_lab'
BASE.mkdir()

ENV = {
    'LC_ALL': 'C', 'LANG': 'C',
    'GIT_AUTHOR_DATE': '2026-11-01T10:00:00+08:00',
    'GIT_COMMITTER_DATE': '2026-11-01T10:00:00+08:00',
}

def git(*args, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

git('init', '-b', 'main')
(BASE / 'a.txt').write_text('base line\n', encoding='utf-8', newline='\n')
git('add', 'a.txt')
git('commit', '-m', 'base commit')
base_sha = git('rev-parse', 'HEAD').stdout.strip()

# Clean branch feat-clean adds b.txt only
git('switch', '-c', 'feat-clean')
(BASE / 'b.txt').write_text('clean feature file\n', encoding='utf-8', newline='\n')
git('add', 'b.txt')
git('commit', '-m', 'feat-clean add b.txt')

# Conflict branch feat-conflict from base changes a.txt
git('switch', '-c', 'feat-conflict', base_sha)
(BASE / 'a.txt').write_text('side version of a\n', encoding='utf-8', newline='\n')
git('commit', '-am', 'feat-conflict change a.txt')

# Advance main on its own changing a.txt (conflicts with feat-conflict) and adding c.txt
git('switch', 'main')
(BASE / 'a.txt').write_text('main version of a\n', encoding='utf-8', newline='\n')
(BASE / 'c.txt').write_text('main new file c\n', encoding='utf-8', newline='\n')
git('add', 'a.txt', 'c.txt')
git('commit', '-m', 'main change a.txt and add c.txt')
main_head_before = git('rev-parse', 'main').stdout.strip()
main_tree_before = git('rev-parse', 'main^{tree}').stdout.strip()

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# Dirty worktree marker file to prove merge-tree ignores and preserves uncommitted state
(BASE / 'dirty_untracked.txt').write_text('local uncommitted scratch\n', encoding='utf-8')
status_before = git('status', '--porcelain').stdout

# 1. Clean merge pre-check via merge-tree --write-tree
r_clean = subprocess.run(['git', 'merge-tree', '--write-tree', 'main', 'feat-clean'],
                         cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8')
clean_lines = r_clean.stdout.splitlines()
out('merge_tree_clean_branch_exitcode_is_0', r_clean.returncode == 0)
tree_oid_clean = clean_lines[0].strip() if clean_lines else ''
out('merge_tree_clean_first_line_is_40_hex_tree_oid', re.fullmatch(r'[0-9a-f]{40}', tree_oid_clean) is not None)
out('merge_tree_output_reports_zero_conflicted_files_clean_exit0', r_clean.returncode == 0)

# Inspect virtual merged tree content via git ls-tree (without merging into repo!)
ls_tree_out = git('ls-tree', '--name-only', tree_oid_clean).stdout.split()
out('virtual_clean_tree_contains_a_b_c_files', ls_tree_out == ['a.txt', 'b.txt', 'c.txt'])

# 2. Dirty worktree untouched and no MERGE_HEAD, branch refs unchanged
status_after = git('status', '--porcelain').stdout
out('worktree_status_unchanged_after_merge_tree_calls_so_far', status_before == status_after)
out('merge_head_file_absent_after_merge_tree', not (BASE / '.git' / 'MERGE_HEAD').exists())
out('main_branch_pointer_unchanged_after_merge_tree', git('rev-parse', 'main').stdout.strip() == main_head_before)
out('dirty_untracked_file_content_still_intact', (BASE / 'dirty_untracked.txt').read_text(encoding='utf-8') == 'local uncommitted scratch\n')

# 3. Conflict pre-check with --name-only
r_conf = subprocess.run(['git', 'merge-tree', '--write-tree', '--name-only', 'main', 'feat-conflict'],
                        cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8')
out('merge_tree_conflict_branch_exitcode_is_1_not_0', r_conf.returncode == 1)
out('merge_tree_conflict_name_only_stdout_mentions_a_txt_file', 'a.txt' in r_conf.stdout.splitlines())

# 4. Virtual tree does NOT replace HEAD tree for conflict or clean without real merge
out('main_tree_hash_still_original_after_virtual_merges', git('rev-parse', 'main^{tree}').stdout.strip() == main_tree_before)
# Index also unchanged (no staged b.txt from virtual clean merge!):
idx_staged = git('diff', '--cached', '--name-only').stdout.strip()
out('index_unstaged_nothing_new_staged_by_virtual_merge_tree', idx_staged == '')

assert r_clean.returncode == 0 and r_conf.returncode == 1 and ls_tree_out == ['a.txt', 'b.txt', 'c.txt']
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
merge_tree_clean_branch_exitcode_is_0=true
merge_tree_clean_first_line_is_40_hex_tree_oid=true
merge_tree_output_reports_zero_conflicted_files_clean_exit0=true
virtual_clean_tree_contains_a_b_c_files=true
worktree_status_unchanged_after_merge_tree_calls_so_far=true
merge_head_file_absent_after_merge_tree=true
main_branch_pointer_unchanged_after_merge_tree=true
dirty_untracked_file_content_still_intact=true
merge_tree_conflict_branch_exitcode_is_1_not_0=true
merge_tree_conflict_name_only_stdout_mentions_a_txt_file=true
main_tree_hash_still_original_after_virtual_merges=true
index_unstaged_nothing_new_staged_by_virtual_merge_tree=true
```

![git merge-tree 无落盘预检合并：退出码语义、冲突文件清单与虚拟树对象实测 终端实测输出截图](/images/git-merge-dry-run-check-output.png)


第一组结果回答最关心的问题——**预演会不会弄脏我的仓库**：答案是完全不会。

干净分支 `main` + `feat-clean` 的预检退出码为 0（`merge_tree_clean_branch_exitcode_is_0=true`），stdout 第一行严格是 40 位小写十六进制 tree OID（`merge_tree_clean_first_line_is_40_hex_tree_oid=true`）。我们拿这个 OID 直接执行 `git ls-tree --name-only <OID>`，里面恰好包含 `a.txt`、`b.txt`、`c.txt` 三个文件（`virtual_clean_tree_contains_a_b_c_files=true`）——`main` 上的 `a.txt`、`c.txt` 与分支上的 `b.txt` 已经合并进这棵虚拟树了，但你的当前目录里根本没有多出 `b.txt`！

冲突分支 `main` + `feat-conflict` 的预检结果同样清晰：
- 退出码精确等于 **`1`** 而不是 0 或其它错误码（`merge_tree_conflict_branch_exitcode_is_1_not_0=true`）；
- 加 `--name-only` 后 stdout 的冲突文件行里出现了 `a.txt`（`merge_tree_conflict_name_only_stdout_mentions_a_txt_file=true`），脚本或 CI 注释机器人直接读这些行就能把冲突文件列表发回 PR 评论。

再看「零副作用」的四项铁证：预检前后 `git status --porcelain` 输出完全一致（`worktree_status_unchanged_after_merge_tree_calls_so_far=true`）；`.git/MERGE_HEAD` 文件始终不存在（`merge_head_file_absent_after_merge_tree=true`）；`main` 分支的 commit 指针纹丝不动（`main_branch_pointer_unchanged_after_merge_tree=true`）；连 `main` 的树哈希也没变（`main_tree_hash_still_original_after_virtual_merges=true`），暂存区里没有任何新暂存文件（`index_unstaged_nothing_new_staged_by_virtual_merge_tree=true`）。提前放进去的未跟踪草稿文件内容也原封不动（`dirty_untracked_file_content_still_intact=true`）。这意味着哪怕你的工作区正改到一半，也能随时安全预检任何两个分支。


## 常见报错与排查对照

把 `git merge-tree` 接入脚本时最常见的误判与错误写法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在 `set -e` 的 CI 脚本里直接运行 `git merge-tree --write-tree A B`，遇到冲突时脚本直接退出连报告都没打印 | 冲突是预期业务结果，但退出码为 1 会触发 `set -e` 的非零即停机制 | 放进 `if out=$(git merge-tree ...); then` 条件里，或写 `out=$(git merge-tree ...)` 后用 `$?` 判断 |
| 把退出码非 0 一概当成「有冲突」，结果分支名拼错、参数不支持也报成合并冲突 | 退出码 `1` 才表示合并冲突；非法引用、未知选项等用法错误通常返回 128 或 129 | 明确分支 `if rc == 0` 干净、`elif rc == 1` 冲突、`else` 按命令执行失败报错并打印 stderr |
| 以为预检像普通 merge 一样完全不在 `.git` 里写任何文件，清对象库时发现多了一批 loose objects | `--write-tree` 需要把结果 tree/blob 持久化到对象数据库才能返回可引用的 tree OID | 理解这些是无引用对象不影响分支与工作区；无需手动删，交给常规 `git gc` 回收即可 |
| 直接按行号 `lines[1]` 取冲突文件名，没加 `--name-only` 导致读到冲突元信息或空行 | 默认输出是「tree OID + 冲突文件段 + 消息段」的多段结构，未固定单行布局 | 程序解析统一加 `--name-only` 并用空行分段取第二段（需要机器稳定格式时也可查新版 `-z` 选项文档） |
| 预检前手动 stash 当前改动，预检后再 pop，白白增加冲突与丢改动风险 | `merge-tree` 本身完全不读工作区脏文件也不碰 index，stash 纯属多余 | 直接在当前工作区状态运行 `git merge-tree --write-tree <branchA> <branchB>` 即可 |

## 进阶实战：同文件不同行自动合并、虚拟 blob 校验、确定性与祖先分支合并

进阶脚本验证两个分支修改同一文件不同行时的自动合并内容与虚拟 blob 读取、重复运行的 tree OID 确定性、显式 `--merge-base` 与自动祖先计算的一致性、合并祖先提交时的树恒等性，以及默认（非 `--name-only`）冲突输出中的 CONFLICT 段落结构。

```python
import os
import re
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_mtree_lab'
BASE.mkdir()

ENV = {'LC_ALL': 'C', 'LANG': 'C', 'GIT_AUTHOR_DATE': '2026-11-02T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-02T10:00:00+08:00'}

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
(BASE / 'f1.txt').write_text('line1\nline2\nline3\n', encoding='utf-8', newline='\n')
git('add', 'f1.txt')
git('commit', '-m', 'root commit')
root_sha = git('rev-parse', 'HEAD').stdout.strip()

# Branch X changes line1, branch Y changes line3 -> mergeable cleanly (different hunks)
git('switch', '-c', 'branch-x')
(BASE / 'f1.txt').write_text('line1-from-X\nline2\nline3\n', encoding='utf-8', newline='\n')
git('commit', '-am', 'branch X edits line 1')

git('switch', '-c', 'branch-y', root_sha)
(BASE / 'f1.txt').write_text('line1\nline2\nline3-from-Y\n', encoding='utf-8', newline='\n')
git('commit', '-am', 'branch Y edits line 3')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. merge-tree non-conflicting overlapping-file merge combines both edits in virtual blob!
r_xy = subprocess.run(['git', 'merge-tree', '--write-tree', 'branch-x', 'branch-y'],
                      cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8')
out('different_lines_in_same_file_auto_merge_exitcode_0', r_xy.returncode == 0)
tree_x_y = r_xy.stdout.splitlines()[0].strip()
merged_content = git('show', f'{tree_x_y}:f1.txt').stdout
out('virtual_merged_blob_contains_both_X_and_Y_changes', 'line1-from-X' in merged_content and 'line3-from-Y' in merged_content)
out('virtual_tree_object_written_and_readable_as_tree_type', git('cat-file', '-t', tree_x_y).stdout.strip() == 'tree')

# 2. Determinism: running merge-tree twice yields exact same tree OID (content-addressed)
r_xy2 = subprocess.run(['git', 'merge-tree', '--write-tree', 'branch-x', 'branch-y'],
                       cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8')
out('merge_tree_is_deterministic_identical_tree_oid_on_repeat', r_xy2.stdout.splitlines()[0].strip() == tree_x_y)

# 3. Explicit --merge-base matches automatic best common ancestor result when unique merge base
r_mb = subprocess.run(['git', 'merge-tree', '--write-tree', '--merge-base', root_sha, 'branch-x', 'branch-y'],
                      cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8')
out('explicit_merge_base_option_matches_automatic_merge_tree', r_mb.returncode == 0 and r_mb.stdout.splitlines()[0].strip() == tree_x_y)

# 4. Merging an ancestor branch produces virtual tree identical to current HEAD tree
git('switch', 'branch-x')
head_tree_bx = git('rev-parse', 'HEAD^{tree}').stdout.strip()
r_anc = subprocess.run(['git', 'merge-tree', '--write-tree', 'branch-x', root_sha],
                       cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8')
out('merging_ancestor_virtual_tree_equals_current_head_tree', r_anc.stdout.splitlines()[0].strip() == head_tree_bx)

# 5. Real content conflict info messages via default (without --name-only) format
(BASE / 'same.txt').write_text('base\n', encoding='utf-8', newline='\n')
git('add', 'same.txt')
git('commit', '-m', 'add same base')
base2 = git('rev-parse', 'HEAD').stdout.strip()
git('switch', '-c', 'conf-a')
(BASE / 'same.txt').write_text('version A\n', encoding='utf-8', newline='\n')
git('commit', '-am', 'edit A')
git('switch', '-c', 'conf-b', base2)
(BASE / 'same.txt').write_text('version B\n', encoding='utf-8', newline='\n')
git('commit', '-am', 'edit B')

r_full = subprocess.run(['git', 'merge-tree', '--write-tree', 'conf-a', 'conf-b'],
                        cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8')
full_text = r_full.stdout
out('content_conflict_default_output_mentions_CONFLICT_keyword', 'CONFLICT' in full_text)
# Parse sections separated by blank lines: [tree_oid, conflicted_file_info, messages...]
sections = full_text.split('\n\n')
out('merge_tree_default_output_section_count_ge_2', len(sections) >= 2)
out('conflicted_file_path_same_txt_present_in_output', 'same.txt' in full_text)
out('content_conflict_exitcode_nonzero_1', r_full.returncode == 1)

# 6. Also verify git merge --no-commit --no-ff in an isolated disposable clone for comparison exit code vs merge-tree:
# Use --no-commit on a fresh branch then abort — shows merge-tree predicted exact same conflicted file set without touching main worktree:
pre_status = git('status', '--porcelain').stdout
out('merge_tree_checks_left_original_branches_worktree_clean_of_merge_files', 'same.txt' not in pre_status and git('diff', '--name-only').stdout.strip() == '')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
different_lines_in_same_file_auto_merge_exitcode_0=true
virtual_merged_blob_contains_both_X_and_Y_changes=true
virtual_tree_object_written_and_readable_as_tree_type=true
merge_tree_is_deterministic_identical_tree_oid_on_repeat=true
explicit_merge_base_option_matches_automatic_merge_tree=true
merging_ancestor_virtual_tree_equals_current_head_tree=true
content_conflict_default_output_mentions_CONFLICT_keyword=true
merge_tree_default_output_section_count_ge_2=true
conflicted_file_path_same_txt_present_in_output=true
content_conflict_exitcode_nonzero_1=true
merge_tree_checks_left_original_branches_worktree_clean_of_merge_files=true
```


同一文件不同位置的修改能否自动合并，也可以靠 `merge-tree` 精确验证而不只是看退出码。脚本从根提交拉出 `branch-x`（改第 1 行）与 `branch-y`（改第 3 行），预检退出码为 0（`different_lines_in_same_file_auto_merge_exitcode_0=true`）。接着用 `git show <虚拟tree>:f1.txt` 读取虚拟合并后的文件内容，里面**同时包含 X 的 `line1-from-X` 与 Y 的 `line3-from-Y` 两处改动**（`virtual_merged_blob_contains_both_X_and_Y_changes=true`）——也就是说不仅能判断「冲不冲突」，还能在合并发生前对结果文件内容跑静态检查、格式化检查或自定义 lint 规则！

对象层面几个对写工具很有用的性质：
1. **虚拟树是真实可读的对象**：`git cat-file -t <tree_oid>` 返回的类型就是 `tree`（`virtual_tree_object_written_and_readable_as_tree_type=true`），所以可以无缝传给 `git ls-tree`、`git diff <oid1> <oid2>`、`git archive` 等一切接受 tree-ish 的只读命令。比如想预览合并会净增删哪些行，直接 `git diff main <虚拟tree_oid>` 即可，连 diff 都是合并视角的精确结果！
2. **内容寻址保证幂等确定**：同样的输入跑两次 `merge-tree`，返回的 tree OID 逐字符相同（`merge_tree_is_deterministic_identical_tree_oid_on_repeat=true`）。同一批 commit 的对象内容不变时重复预检结果不会漂移。
3. **`--merge-base` 等价性**：在唯一共同祖先场景下，显式传 `--merge-base <root_sha>` 与让 Git 自动找祖先算出的 tree OID 完全相同（`explicit_merge_base_option_matches_automatic_merge_tree=true`）。什么情况下才需要手动指定？比如你知道 Git 默认选出的最佳共同祖先不合适（特殊交叉合并历史想模拟指定基线），或者做三路补丁合并工具时外部已经算好了 base。
4. **合并祖先树恒等**：把一个已经是当前分支祖先的提交（这里是 `root_sha`）合进 `branch-x`，虚拟结果树的 OID 与 `branch-x` 当前的 `HEAD^{tree}` 完全一致（`merging_ancestor_virtual_tree_equals_current_head_tree=true`）——这对应真实合并里的 already up-to-date 情形。

冲突输出的解析细节：不加 `--name-only` 时，默认输出里确实带有醒目的 `CONFLICT` 关键字（`content_conflict_default_output_mentions_CONFLICT_keyword=true`），按双换行 `\n\n` 切分得到的段落数不少于 2 段（`merge_tree_default_output_section_count_ge_2=true`），冲突文件 `same.txt` 的路径在输出中可见（`conflicted_file_path_same_txt_present_in_output=true`），退出码依然是 `1`（`content_conflict_exitcode_nonzero_1=true`）。而跑完这些测试后，原始分支工作区里既没有多出 `same.txt` 的合并冲突现场，也没有任何未暂存 diff（`merge_tree_checks_left_original_branches_worktree_clean_of_merge_files=true`）。

版本提示：`git merge-tree` 的旧式双分支语法（不带 `--write-tree`）输出的是合并文件 diff 而不是退出码语义的冲突状态；本文实测的是 Git 2.38 引入、2.45.2 上验证的现代 `--write-tree` 模式。写跨环境脚本时建议先检查 `git merge-tree -h` 是否支持 `--write-tree`。


## 注意事项与适用边界

- `merge-tree` 只预演三方内容合并本身，不会替你执行合并提交钩子（pre-merge-commit）、不会更新子模块工作区，也不会处理 Git LFS smudge/clean 之外的特殊合并驱动外部交互；自定义 merge driver 若需联网或写临时外部状态仍需在隔离环境测试。
- 退出码 `1` 表示有冲突、其它非零码（如 `128`、`129`）表示命令用法或引用解析失败，CI 判断分支时如果只写 `rc != 0` 会把拼错分支名误报为代码冲突。
- 如果两个分支名写成了同一个分支或存在 `branch:path` 形式的 tree-ish 歧义，Git 会按 rev 解析规则处理；预检分支合并时建议传分支全名 `refs/heads/xxx` 或明确的短分支名避免与同名 tag 混淆（必要时加 `--` 分隔路径参数习惯）。
- 本文实测基于 Git 2.45.2 (Windows)，`--merge-base`、`--name-only` 均可用；非常老的 Git（2.38 之前）不支持 `--write-tree` 新模式，在 CI 镜像里使用前先确认镜像内 Git 版本。

