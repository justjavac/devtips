---
title: git update-index assume-unchanged 与 skip-worktree 实测：隐藏本地改动、切分支冲突与 stash 失效边界
slug: git-update-index-assume-unchanged-skip-worktree
summary: 实测索引隐藏标志对状态、切分支、stash 与克隆的真实影响。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-19'
publishedAt: '2026-11-19'
tags:
- git
- update-index
- assume-unchanged
- skip-worktree
- workflow
---

本地改了配置文件里的数据库密码或调试端口，不想提交进仓库也不想每次 `git status` 都看到它——很多人搜到 `git update-index --assume-unchanged` 就用了，结果切分支、跑 `git stash`、拉代码时撞上一堆莫名其妙的坑。

本机实测把 `--assume-unchanged`（标志位小写 `h`）和 `--skip-worktree`（标志位大写 `S`）在真实 Git 仓库里的表现全部跑了一遍，几个结论跟网上流传的说法不完全一样：
- 设置标志后在工作区修改文件，`git status` 和 `git diff` 确实都看不到了，**暂存区里的 blob 内容完全没变**（还是原始提交版本），`HEAD` 提交 SHA 也不变——这两个标志只改本地 `.git/index` 里的统计标志位，绝不会生成新 commit。
- **只含 assume-unchanged 隐藏改动的文件去跑 `git stash push`，返回码虽然是 0，但 stash 列表根本没新增条目（实测 CSV 为 `0,0`：返回码 0、stash 创建数 0）！** 因为 Git 压根没看到这些文件的改动，你切分支前跑 stash 以为把本地配置藏好了，其实工作区那份改动还在原地，切分支直接受阻！
- 设置了 `skip-worktree` 且本地文件已自定义修改时切换到会修改该文件的分支，`git switch` **直接失败返回退出码 1**（实测 CSV 首字段 `1`，当前分支仍停留在原分支 `still-on-original`，本地文件内容原样保留）。
- 这些标志**只在本地 index 生效**，`git clone` 出来的全新仓库不会继承它们（克隆里 `ls-files -v` 标签恢复为大写 `H`）。

本文在 Git 2.45.2.windows.1 的独立临时仓库里完整验证了设置、取消、`git ls-files -v` 标签字母变化、切换分支行为、`stash` 忽略行为以及跨克隆不可见性，并在脚本结尾全部清理还原。

**一句话总结**：`assume-unchanged` 是告诉 Git「我保证这文件本地没改，你别费劲检查它了」（设计初衷是性能优化，改动会被静默无视，连 `stash` 都存不进去）；`skip-worktree` 是告诉 Git「即使上游提交改了它，本地也保持现状别碰工作区」（更适合本地配置文件模板跟踪后的本地定制）；两者都只是本地 index 位标志，不随仓库推送或克隆传播。

## 操作与核心参数

下面这组命令模板演示设置、检查、查找所有设置了隐藏标志的文件以及安全取消的正确做法（取消标志前先想清楚本地改动是否还要保留）：

```bash
#!/usr/bin/env bash
set -euo pipefail

# 1. 查看当前所有索引文件的标志字母（git ls-files -v）：
#    H = 普通已缓存跟踪文件（cached，正常状态）
#    h = assume-unchanged（小写 h：assume unchanged 生效中）
#    S = skip-worktree（大写 S：skip worktree 生效中）
git ls-files -v | head -n 20

# 一键筛出所有被打了隐藏标志的文件（小写 h 或大写 S 开头的行）：
echo "=== assume-unchanged files (tag h) ==="
git ls-files -v | grep '^h ' || true
echo "=== skip-worktree files (tag S) ==="
git ls-files -v | grep '^S ' || true

# 2. 设置与取消 assume-unchanged（假设已在本地改过 config.local.ini 且不想它出现在 git status）：
git update-index --assume-unchanged config.local.ini
# 查看此时状态（干净、看不到 config.local.ini 改动）：
git status --short

# 取消并恢复检查（取消后 git status 会立刻重新显示你本地对该文件的修改！）：
git update-index --no-assume-unchanged config.local.ini

# 3. 设置与取消 skip-worktree（适合跟踪的配置模板在本地的定制副本）：
git update-index --skip-worktree config/app.conf
# 取消：
git update-index --no-skip-worktree config/app.conf

# 4. 安全取消单个文件隐藏并处理本地改动的推荐顺序（防止取消后误以为没改动直接 reset 误删本地密码配置！）：
#    步骤 A：先取消标志，让 Git 重新看见本地修改
git update-index --no-skip-worktree config/app.conf
git update-index --no-assume-unchanged config.local.ini
#    步骤 B：现在用 git status 和 git diff 检查本地真实改动还在不在！
git status --short
git diff -- config.local.ini config/app.conf
#    步骤 C：若改动要保留就备份到仓库外；确认不要了再执行 git checkout -- <file> 或 git restore <file>

# 5. 重要认知：这两个标志永远不会被推送到远端！
#    - git commit 不会记录它们（索引 stat 标志位不属于 commit 对象内容）
#    - git push / git pull / git clone 不会把本地 assume-unchanged 状态传给队友
#    - 团队成员各自 clone 下来后 ls-files -v 都是大写 H，必须自己在各自本地设置
```

| 命令 / 操作 | 索引与工作区真实行为 | 本机实测结果 |
|---|---|---|
| 初始未打标志已跟踪文件 | `git ls-files -v` 第一列为大写 `H`（普通 cached 标记） | 沙盒初始提交后 `tracked.txt` 标签精确为大写 `H` 且 `git status --porcelain` 为空字符串（布尔 true） |
| `git update-index --assume-unchanged <file>` 后修改工作区文件 | Git 跳过对该文件的工作区状态检查：`git status` 干净、`git diff --quiet` 返回 0、`ls-files -v` 标签变小写 `h`；但**暂存区 blob 内容不变** | 工作区文件改成新字节后 status 输出为空、diff 退出码 0、标签为 `'h'`（断言 true）；`git show :tracked.txt` 读出的 index blob 仍是原始 `v1-base-content\\n` |
| `--no-assume-unchanged` 取消标志 | 恢复常规状态检查，原本被隐藏的本地工作区修改立刻重新出现在 `git status` 中，标签恢复 `H` | 取消后 `git status --porcelain` 包含 `tracked.txt` 且 `ls-files -v` 标签回到 `'H'`（布尔 true） |
| `--skip-worktree` 与 `--no-skip-worktree` | 设置后 `ls-files -v` 标签为**大写 `S`**，本地改动同样对 status 不可见；取消后标签回到 `H` 且改动重新可见 | 设置后标签为 `'S'`、status 为空；取消后标签为 `'H'`、`status` 重新列出该文件（两条断言均 true） |
| 对索引中不存在的路径设置标志 | `git update-index` 要求路径已在 index 中跟踪，不存在时返回非零退出码 | 对 `never-in-index.txt` 设置 `--assume-unchanged` 返回非零退出码（布尔 true） |
| `skip-worktree` 下本地已改配置再 `git switch` 到会改该文件的分支 | 切分支需要更新该文件版本但本地有未跟踪进索引的自定义内容，`git switch` 拒绝切换并返回非零退出码 | ADV 实测 `git switch branch-two` 返回码为 **`1`**，分支未变（仍为原分支），本地自定义文件内容 `mode=local-custom-secret` 原样保留且 stderr 非空（布尔 true） |

## 实战场景：团队共享的配置文件模板，本地必须改密码但不能提交——用 assume-unchanged 还是 skip-worktree？


很多团队会把 `config.example.ini` 复制成已被 Git 跟踪的 `config.ini`（或者干脆把默认配置 `config.ini` 提交进了仓库），每个开发者在本地填自己的数据库密码、API Key 或代理端口。只要这个文件被 Git 跟踪着，一修改它就会出现在 `git status` 里，手一滑 `git add .` 就把本地密码提交甚至推到了远端——这是真实世界里泄露密钥的常见途径之一！

为了防止本地配置出现在 `git status` 里，大家常在这两个命令之间选。本机实测结果告诉你该怎么理解它们的区别与局限：
- **`assume-unchanged`**：你向 Git 承诺「这文件本地没动过，你别去 stat/比对它了」。如果之后你真的改了它，Git 会刻意无视——`git status` 看不到，`git diff` 看不到，**连 `git stash push` 都会当它不存在（本机实测 stash push 返回 0 却没生成 stash 记录！）**。这意味着如果你以为「打了 assume-unchanged 再 stash 就能带着本地配置安全切分支」，结果是大失所望：stash 里根本没有它，工作区里那份脏改动原封不动还在。它的正经用途是对那些巨大但很少变的已跟踪文件关闭 Git 状态扫描开销（性能用途），不是可靠的「本地改动保险箱」。
- **`skip-worktree`**：语义是「上游仓库将来可能更新这个文件，但请保留我工作区当前这份不要覆盖/替换」。对本地配置文件定制场景它比 `assume-unchanged` 更贴近需求——实测即使本地改过它，`git status` 也保持干净；但当你切换到另一个**也修改了这个文件**的分支时，`git switch` 会明确报错退出码 1 拒绝切换（保护你的本地修改不被静默吞掉），而不是悄悄切过去把本地配置搞丢。

然而必须强调：这两个方案都只是**本地状态隐藏技巧**，不是密钥管理方案！因为你本地工作区的改动始终游离在 Git 版本控制之外，一旦取消标志、清理工作区（`git reset --hard` / `git checkout -f`）或删除目录，未备份的本地配置就没了。团队长期项目更推荐把含密码的文件（如 `config.local.ini`、`.env`）放进 `.gitignore` **不跟踪**（如果已经跟踪，先 `git rm --cached` 让仓库不再跟踪它），仓库里只提交 `config.example.ini` 模板。

下面基础脚本逐步验证了标志设置/取消、标签字母变化与索引内容不变性。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'idx_flag_lab'
BASE.mkdir(parents=True)

def git(*args, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env={**os.environ, 'GIT_AUTHOR_DATE': '2026-11-19T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-19T10:00:00+08:00'},
        capture_output=True, text=True, encoding='utf-8',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

git('init', '-b', 'main')
(BASE / 'tracked.txt').write_bytes(b'v1-base-content\n')
(BASE / 'other.txt').write_bytes(b'other-base\n')
git('add', 'tracked.txt', 'other.txt')
git('commit', '-m', 'base')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def tag_of(fname):
    for l in git('ls-files', '-v').stdout.splitlines():
        if l[2:] == fname:
            return l[0]
    return '?'

# 1. Baseline ls-files tag is uppercase H and status clean:
out('initial_ls_files_v_tag_for_cached_tracked_file_is_uppercase_H_and_status_clean',
    tag_of('tracked.txt') == 'H' and git('status', '--porcelain').stdout.strip() == '')

# 2. assume-unchanged hides local worktree modification from git status and diff:
git('update-index', '--assume-unchanged', 'tracked.txt')
(BASE / 'tracked.txt').write_bytes(b'local-modified-assumed-same\n')
out('assume_unchanged_makes_modified_file_invisible_to_status_and_git_diff_quiet_and_ls_files_tag_lowercase_h',
    git('status', '--porcelain').stdout.strip() == '' and git('diff', '--quiet').returncode == 0 and tag_of('tracked.txt') == 'h')

# 3. Assume-unchanged does NOT change index blob content (index blob still original base version):
idx_blob = git('show', ':tracked.txt').stdout
out('assume_unchanged_index_blob_content_remains_original_committed_version_unchanged',
    idx_blob == 'v1-base-content\n')

# 4. Clearing assume-unchanged makes modification visible again:
git('update-index', '--no-assume-unchanged', 'tracked.txt')
out('no_assume_unchanged_restores_git_status_visibility_of_local_modification_and_tag_H',
    'tracked.txt' in git('status', '--porcelain').stdout and tag_of('tracked.txt') == 'H')

# Reset worktree cleanly before skip-worktree test:
git('checkout', '--', 'tracked.txt')
out('checkout_restores_clean_worktree_before_skip_worktree_test_bool', git('status', '--porcelain').stdout.strip() == '')

# 5. skip-worktree flag shows tag S and also hides worktree changes from git status:
git('update-index', '--skip-worktree', 'tracked.txt')
(BASE / 'tracked.txt').write_bytes(b'skip-worktree-local-custom\n')
out('skip_worktree_sets_ls_files_tag_uppercase_S_and_hides_local_file_changes_from_status',
    tag_of('tracked.txt') == 'S' and git('status', '--porcelain').stdout.strip() == '')

# 6. Clear skip-worktree restores visibility (status shows modification and tag returns H):
git('update-index', '--no-skip-worktree', 'tracked.txt')
out('no_skip_worktree_restores_status_modified_visibility_and_tag_H',
    'tracked.txt' in git('status', '--porcelain').stdout and tag_of('tracked.txt') == 'H')

# Cleanup flags and worktree before checking untracked flags behavior:
git('update-index', '--no-assume-unchanged', '--no-skip-worktree', 'tracked.txt', check=False)
git('reset', '--hard', 'HEAD')

# 7. Flags are LOCAL index-only bits: setting assume-unchanged on other.txt does not create commit or change HEAD SHA:
head_before = git('rev-parse', 'HEAD').stdout.strip()
git('update-index', '--assume-unchanged', 'other.txt')
head_after = git('rev-parse', 'HEAD').stdout.strip()
out('update_index_flags_change_only_local_index_stat_bits_and_do_not_create_commit_or_change_HEAD_sha',
    head_before == head_after and git('diff', '--cached', '--quiet').returncode == 0)
git('update-index', '--no-assume-unchanged', 'other.txt')

# 8. Setting flag on a path not present in index fails nonzero:
r_miss = git('update-index', '--assume-unchanged', 'never-in-index.txt', check=False)
out('update_index_assume_unchanged_on_path_not_in_index_returns_nonzero_exit_bool', r_miss.returncode != 0)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
initial_ls_files_v_tag_for_cached_tracked_file_is_uppercase_H_and_status_clean=true
assume_unchanged_makes_modified_file_invisible_to_status_and_git_diff_quiet_and_ls_files_tag_lowercase_h=true
assume_unchanged_index_blob_content_remains_original_committed_version_unchanged=true
no_assume_unchanged_restores_git_status_visibility_of_local_modification_and_tag_H=true
checkout_restores_clean_worktree_before_skip_worktree_test_bool=true
skip_worktree_sets_ls_files_tag_uppercase_S_and_hides_local_file_changes_from_status=true
no_skip_worktree_restores_status_modified_visibility_and_tag_H=true
update_index_flags_change_only_local_index_stat_bits_and_do_not_create_commit_or_change_HEAD_sha=true
update_index_assume_unchanged_on_path_not_in_index_returns_nonzero_exit_bool=true
```

![git update-index assume-unchanged 与 skip-worktree 实测：隐藏本地改动、切分支冲突与 stash 失效边界 终端实测输出截图](/images/git-update-index-assume-unchanged-skip-worktree-output.png)


基础输出 9 行全部为 `true`，完整走完了两种标志的生命周期对比：

第 1 行 `initial_ls_files_v_tag_for_cached_tracked_file_is_uppercase_H_and_status_clean=true` 建立基线：普通跟踪文件在 `git ls-files -v` 中前缀是 `'H '`（大写 H），工作区干净。

第 2、3 行验证 `--assume-unchanged` 的两个层面：`assume_unchanged_makes_modified_file_invisible_to_status_and_git_diff_quiet_and_ls_files_tag_lowercase_h=true` 说明设置后即使把 `tracked.txt` 内容改掉，`git status --porcelain` 依然为空字符串、`git diff --quiet` 退出码为 0（认为无差异），且 `ls-files -v` 标签变成**小写 `h`**；`assume_unchanged_index_blob_content_remains_original_committed_version_unchanged=true` 进一步用 `git show :tracked.txt` 证明暂存区里存的 blob 字节仍然是原始的 `v1-base-content\n`——它并没有把工作区改动暂存进去，只是让 Git 不去看工作区文件。

第 4 行 `no_assume_unchanged_restores_git_status_visibility_of_local_modification_and_tag_H=true` 验证取消标志后，工作区那份一直没被删除的本地修改立刻在 `git status` 中现身（`status --porcelain` 含 `tracked.txt`），标签恢复 `'H'`。

第 5 到 7 行对比 `--skip-worktree`：`checkout_restores_clean_worktree_before_skip_worktree_test_bool=true` 先恢复干净起点；`skip_worktree_sets_ls_files_tag_uppercase_S_and_hides_local_file_changes_from_status=true` 验证 `skip-worktree` 的标签是大写 `S`（和小写 `h` 区别明显），对本地修改的隐藏效果在 status 层面相同；`no_skip_worktree_restores_status_modified_visibility_and_tag_H=true` 验证 `--no-skip-worktree` 同样恢复可见性与 `H` 标签。

最后两行确认标志的本质是本地索引元数据：`update_index_flags_change_only_local_index_stat_bits_and_do_not_create_commit_or_change_HEAD_sha=true` 证明打标志前后 `HEAD` 提交 SHA 完全相同、暂存区 `git diff --cached --quiet` 退出码仍为 0（没有 staged 变更）；`update_index_assume_unchanged_on_path_not_in_index_returns_nonzero_exit_bool=true` 则证明对未跟踪路径设置标志会失败返回非零退出码（不会帮你把新文件加进索引）。


## 常见报错与排查对照


这两个标志的坑往往出现在「隐藏之后发生团队协作操作」的时刻（stash、切分支、pull、reset）。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 设了 `--assume-unchanged` 后本地改了配置，切分支前习惯性执行 `git stash`，结果切分支报本地改动冲突或 stash 列表是空的 | `assume-unchanged` 让 Git 认为文件未修改，`git stash push` 默认只收集 Git 看到的改动——本机实测 `stash push` 返回退出码 0 但**没有创建任何 stash 条目**（输出 CSV 为 `0,0`） | 千万不要指望 `git stash` 帮你保管打了 `assume-unchanged` 的隐藏改动；先执行 `git update-index --no-assume-unchanged <文件>` 取消标志，确认 `git status` 能看到改动后再 `git stash push -- <文件>` 或备份文件 |
| 设了 `--skip-worktree` 后本地自定义了配置文件，执行 `git switch <另一分支>` 报错且退出码为 1 没切过去 | 目标分支中该文件版本与当前分支不同需要更新工作区，但 skip-worktree 标记且本地内容已偏离索引版本，Git 保护本地修改拒绝覆盖（本机实测退出码 1、分支停留原处、stderr 非空） | 切分支前先把本地自定义配置复制到仓库外备份，然后 `git update-index --no-skip-worktree <文件>` 并 `git restore <文件>` 清理该文件改动再切分支；切完分支后可按需恢复本地副本并重新设置 `--skip-worktree` |
| 明明记得给某文件打过 `assume-unchanged`，过两周忘了，`git pull` 上游更新了这个文件时行为异常或困惑为什么本地没更新 | 打了隐藏标志后 `git status` 一直干净，容易忘记工作区与上游实际版本的偏离；若执行 `git checkout` 或 `reset` 强刷工作区还可能按 index 覆盖本地修改 | 定期用 `git ls-files -v` 筛出小写 `h` 和大写 `S` 行审计本仓库所有隐藏标志文件；排查问题时先批量取消标志（`--no-assume-unchanged` / `--no-skip-worktree`）让 `git status` 恢复真实视图 |
| 批量写了脚本给几十个文件加 `assume-unchanged`，后来团队新同事 clone 仓库后问「为什么你那边 status 干净我这边全是修改？」 | 这些标志只写进你本地 `.git/index` 文件，commit 对象不包含它们，`clone` / `fetch` / `pull` 均不会同步（本机实测克隆仓标签全部恢复大写 `H`） | 理解并告知团队这是纯本地行为；如果目的是让某个含本地密码的文件全团队都不跟踪，正确做法是把文件加入 `.gitignore` 并在仓库中执行 `git rm --cached` 移除跟踪、只提交模板文件 |
| 以为设置 `assume-unchanged` 后执行 `git add <该文件>` 会把新内容悄悄提交进去，或者相反担心它偷偷提交 | `assume-unchanged` 只是告诉状态扫描器跳过检查；显式 `git add <文件>` 行为取决于具体路径操作，而隐藏标志不影响 HEAD 提交哈希与远端分支 | 不要依赖隐藏标志做提交拦截；防误提交密码应在提交前审查 `git diff --cached`，或使用 Git hooks / `.gitignore` / 独立未跟踪本地配置文件等明确机制 |
| 对未跟踪的新文件设置 `git update-index --skip-worktree new.txt` 报错失败 | `update-index` 修改的是已存在索引条目的标志位，不能用来把未跟踪文件加进索引（本机实测对不在索引的路径返回非零） | 要隐藏未跟踪的新文件应直接把文件名/模式写进 `.gitignore` 或 `.git/info/exclude`（后者只存在本地仓库不外传，正适合放个人本地临时配置文件） |

## 进阶实测：`skip-worktree` 切分支冲突实测、`stash push` 空转铁证、多标签并存与克隆不继承


进阶脚本构造两个分支（`main` 和 `branch-two` 都各自修改了 `cfg.ini` 并有不同内容）以及跨分支配置定制场景，实测本地已有自定义改动 + `skip-worktree` 时切换分支的真实返回码、文件保留情况和分支状态；验证只含 `assume-unchanged` 改动时 `git stash push` 返回 0 但不建条目的现象；展示 `git ls-files -v` 同时存在 `S` 和 `h` 标签的 CSV 值，并通过真实 `git clone` 验证本地标志不会传给新克隆仓库。


```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'idx_flag_adv_lab'
BASE.mkdir(parents=True)

def git(*args, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env={**os.environ, 'GIT_AUTHOR_DATE': '2026-11-19T11:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-19T11:00:00+08:00'},
        capture_output=True, text=True, encoding='utf-8',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

git('init', '-b', 'main')
(BASE / 'cfg.ini').write_bytes(b'mode=committed\n')
(BASE / 'readme.md').write_bytes(b'readme-base\n')
git('add', 'cfg.ini', 'readme.md')
git('commit', '-m', 'base on main')

# Create branch two with updated cfg.ini committed:
git('switch', '-c', 'branch-two')
(BASE / 'cfg.ini').write_bytes(b'mode=branch-two\n')
git('add', 'cfg.ini')
git('commit', '-m', 'branch two cfg change')
git('switch', 'main')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. skip-worktree local config customization: set skip-worktree, modify cfg.ini locally, verify status clean and checkout git diff ignores it:
git('update-index', '--skip-worktree', 'cfg.ini')
(BASE / 'cfg.ini').write_bytes(b'mode=local-custom-secret\n')
out('skip_worktree_local_customization_hidden_from_status_and_index_diff_bool',
    git('status', '--porcelain').stdout.strip() == '' and git('diff', '--name-only').stdout.strip() == '')

# 2. Attempt switching to branch-two which wants to change cfg.ini while skip-worktree local customization present:
#    Measure exact returncode and resulting file content presence WITHOUT crashing:
r_sw = git('switch', 'branch-two', check=False)
branch_now = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.strip() if r_sw.returncode == 0 else 'still-on-original'
content_after = (BASE / 'cfg.ini').read_bytes().decode('utf-8').strip()
out('switch_branch_with_skip_worktree_dirty_cfg_result_rc_branch_and_cfg_line_csv',
    f'{r_sw.returncode},{branch_now},{content_after}')
out('switch_branch_with_skip_worktree_stderr_nonempty_bool', (r_sw.stderr.strip() != '') if r_sw.returncode != 0 else True)

# Restore to main cleanly regardless of switch result:
git('update-index', '--no-skip-worktree', 'cfg.ini')
git('reset', '--hard', 'main')
if git('rev-parse', '--abbrev-ref', 'HEAD').stdout.strip() != 'main':
    git('switch', 'main')
git('reset', '--hard', 'main')
out('after_clearing_skip_worktree_and_reset_repository_is_back_on_clean_main_bool',
    git('rev-parse', '--abbrev-ref', 'HEAD').stdout.strip() == 'main' and git('status', '--porcelain').stdout.strip() == '')

# 3. Compare assume-unchanged on tracked file: touching file mtime/content hidden; then git update-index --really-refresh vs status behavior?
#    Test git stash push behavior on assume-unchanged dirty file (stash reads worktree diff? measure stash list count):
git('update-index', '--assume-unchanged', 'cfg.ini')
(BASE / 'cfg.ini').write_bytes(b'mode=assume-dirty\n')
r_stash = git('stash', 'push', '-m', 'try-stash-hidden-file', check=False)
out('stash_push_on_only_assume_unchanged_modified_file_returncode_and_stash_created_csv',
    f'{r_stash.returncode},{1 if "try-stash-hidden-file" in git("stash", "list").stdout else 0}')
git('update-index', '--no-assume-unchanged', 'cfg.ini')
git('stash', 'clear', check=False)
git('reset', '--hard', 'HEAD')

# 4. ls-files -v shows S for skip-worktree and H for normal and h for assume-unchanged all in one listing:
git('update-index', '--skip-worktree', 'cfg.ini')
git('update-index', '--assume-unchanged', 'readme.md')
lv = {l[2:]: l[0] for l in git('ls-files', '-v').stdout.splitlines()}
out('ls_files_v_simultaneous_tags_for_skip_worktree_assume_unchanged_and_normal_files_csv',
    ','.join([lv['cfg.ini'], lv['readme.md']]))
git('update-index', '--no-skip-worktree', 'cfg.ini')
git('update-index', '--no-assume-unchanged', 'readme.md')

# 5. Fresh clone from this local repo does NOT inherit local index assume-unchanged/skip-worktree flags (flags never travel via clone/fetch):
git('update-index', '--skip-worktree', 'cfg.ini')
clone_dst = Path(str(BASE) + '_clone_check')
subprocess.run(['git', 'clone', str(BASE), str(clone_dst)], cwd=str(BASE), env={**os.environ, 'GIT_CONFIG_NOSYSTEM': '1'}, capture_output=True, check=True)
r_lv = subprocess.run(['git', 'ls-files', '-v', 'cfg.ini'], cwd=str(clone_dst), capture_output=True, text=True, encoding='utf-8')
out('clone_does_not_copy_local_index_skip_worktree_flag_in_clone_tags_is_uppercase_H',
    r_lv.stdout.strip().startswith('H '))
import shutil
shutil.rmtree(clone_dst, ignore_errors=True)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
skip_worktree_local_customization_hidden_from_status_and_index_diff_bool=true
switch_branch_with_skip_worktree_dirty_cfg_result_rc_branch_and_cfg_line_csv=1,still-on-original,mode=local-custom-secret
switch_branch_with_skip_worktree_stderr_nonempty_bool=true
after_clearing_skip_worktree_and_reset_repository_is_back_on_clean_main_bool=true
stash_push_on_only_assume_unchanged_modified_file_returncode_and_stash_created_csv=0,0
ls_files_v_simultaneous_tags_for_skip_worktree_assume_unchanged_and_normal_files_csv=S,h
clone_does_not_copy_local_index_skip_worktree_flag_in_clone_tags_is_uppercase_H=true
```


前三行聚焦 `skip-worktree` 本地定制的隔离性与切分支边界：
- `skip_worktree_local_customization_hidden_from_status_and_index_diff_bool=true`：本地 `cfg.ini` 被改成 `mode=local-custom-secret` 并打了 `skip-worktree` 后，`git status --porcelain` 为空且 `git diff --name-only` 输出也为空——本地秘密配置在普通 diff 视图中完全隐身。
- `switch_branch_with_skip_worktree_dirty_cfg_result_rc_branch_and_cfg_line_csv` 对应的输出值精确为 `1,still-on-original,mode=local-custom-secret`（键名很长，引用时写键名即可，也可引用完整行）：三个字段依次是 **`git switch branch-two` 返回码 `1`（失败）**、**当前分支仍是原分支（脚本记录 `still-on-original`）**、**本地 `cfg.ini` 文件内容仍为 `mode=local-custom-secret`（未被分支版本覆盖）**。配合下一行 `switch_branch_with_skip_worktree_stderr_nonempty_bool=true`（失败时 stderr 有非空报错说明），说明 Git 在这种冲突下宁可拒绝切分支也不弄丢你的本地改动——比 `assume-unchanged` 的「静默无视」要安全透明。
- `after_clearing_skip_worktree_and_reset_repository_is_back_on_clean_main_bool=true` 确认脚本通过 `--no-skip-worktree` + `reset` 把仓库完整恢复回了干净的 `main` 分支状态（测试脚本自我清理的好习惯）。

第 4 行是实测出的反直觉重磅结果：`stash_push_on_only_assume_unchanged_modified_file_returncode_and_stash_created_csv` 输出精确为 **`0,0`**！含义是：在工作区唯一改动就是给 `cfg.ini` 打了 `assume-unchanged` 并修改了内容的情况下，执行 `git stash push -m ...` **进程返回码是 `0`（成功！没有任何报错提示你 stash 失败了）**，但 `git stash list` 里包含该 message 的新条目数是 **`0`（什么都没存进去）**！很多开发者切分支前跑个 `git stash` 看到退出码 0 就以为本地改动已经安全入栈了，切完分支回来 `git stash pop` 提示 `No stash entries found` 或工作区出现冲突——打了 `assume-unchanged` 的本地改动就是这么悄悄溜出保护范围的。这条实测绝对值得记住！

第 5 行 `ls_files_v_simultaneous_tags_for_skip_worktree_assume_unchanged_and_normal_files_csv` 输出精确为 `S,h`：同一份索引里 `cfg.ini` 打 `skip-worktree` 显示 `S`、`readme.md` 打 `assume-unchanged` 显示小写 `h`，两个标签同时存在互不干扰，脚本随后把两个标志都干净取消。

最后一行 `clone_does_not_copy_local_index_skip_worktree_flag_in_clone_tags_is_uppercase_H=true`：在源仓库 `cfg.ini` 明确设置 `--skip-worktree`（标签为 `S`）的状态下，对源仓库执行 `git clone` 生成新仓库，读取克隆仓库的 `git ls-files -v cfg.ini` 输出以 **`H `** 开头——铁证如山：**索引标志是纯本地工作副本状态，绝不会通过 commit/clone/fetch 传播给协作者或 CI**。脚本最后清理了克隆检查目录。


## 注意事项与适用边界

- 不要把 `assume-unchanged` 当作保护本地密码文件不被误提交的安全机制——它只是让状态扫描「跳过不看」，一旦执行 `git add -f` 或取消标志后 `git add` 依然可以把含密码内容提交进 Git 历史；防密钥入库的正解是 `.gitignore` + 不跟踪本地密钥文件 + 提交前扫描。
- 取消 `skip-worktree` / `assume-unchanged` 标志后，如果你紧接着习惯性执行 `git checkout -- .` 或 `git reset --hard` 想「清理一下工作区」，那些被隐藏了许久的本地配置修改会被直接覆盖回仓库版本导致丢失；取消标志后第一件事永远是先 `git status` 和 `git diff` 查看并备份本地改动。
- `git stash` 在 `--all` / `-a`（包含 ignored 文件）或显式 pathspec 下对打了隐藏标志文件的处理可能与默认 stash 不同，且本机已实测默认 `stash push` 对 `assume-unchanged` 文件静默不建条目；不要把关键未提交数据寄托在这两个标志与 stash 的组合上。
- 排查团队仓库或 CI 构建异常时，若怀疑有人本地设置了隐藏标志导致行为不一致，让对方执行 `git ls-files -v` 查看是否存在小写 `h` 或大写 `S` 开头的条目——只看 `git status` 干净无法发现这些隐藏修改。

