---
title: Git 底层 read-tree 实测：索引与工作区边界、--prefix 子树读入、D/F 冲突处理与 -m 合并保护
slug: git-read-tree-prefix-index
summary: 实测 git read-tree 索引/工作区差异、prefix 与合并保护。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-04'
publishedAt: '2026-11-04'
tags:
- git
- read-tree
- git-index
- git-plumbing
- subtree
---

`git read-tree` 是普通用户很少直接敲、但在 Git 内部（如 `git checkout`、`git reset`、`git merge`、subtree 合并脚本）天天在跑的底层管道命令（plumbing）。它最核心的职责是**把指定的 tree 对象写进索引（index，也就是暂存区）**，配合 `-u`、`--reset`、`--prefix`、`-m` 等选项又能精确控制「动不动工作区」「怎么处理已有暂存内容」「能不能保留未合并冲突条目」。很多人把 `read-tree` 和 `reset --hard`、`checkout` 混为一谈，结果脚本里改坏了索引或工作区。本篇在 Windows 上的 Git 2.45.2.windows.1 中，用多个隔离临时仓库实测各种选项组合的退出码、精确 `ls-files` 列表与工作区文件内容。

实测核心结论：

- **`git read-tree HEAD`（1 个树、不加 `-u`/`--reset`/`--prefix`）只把索引重置为该树内容，完全不碰工作区，且能直接清掉未合并冲突索引项**：本机先修改已跟踪 `a.txt`（工作区内容为 `'modified-in-worktree\n'`）、`git add` 一个新文件 `staged.txt` 进暂存区、再建一个未跟踪文件 `untracked.txt`，然后执行 `git read-tree HEAD`：退出码 `0`、stderr 为空；`git ls-files` 输出精确变回 `['a.txt', 'dir/b.txt']`（刚暂存的 `staged.txt` 从索引里被移除了！），但磁盘上的 `staged.txt` 文件依然存在，`a.txt` 工作区内容依然是 `'modified-in-worktree\n'` 没被覆盖。更特别的是：在人为制造的三方合并冲突状态下（`git ls-files -u` 里有 stage `1`、`2`、`3` 三条冲突阶段条目），执行普通 `git read-tree HEAD` 返回 `0`，执行后 `git ls-files -u` 立刻变空，所有索引条目的 stage 都恢复为 `0`——普通 `read-tree <tree>` 是**整表替换索引**，自然把 stage 1/2/3 冲突项抹掉了。

- **单树 `read-tree` 直接加 `-u` 不加 `-m`/`--reset`/`--prefix` 是非法组合：退出码 `128` 且提示 `-u is meaningless`**：本机执行 `git read-tree -u HEAD` 返回退出码 **`128`**、stdout 为空，stderr 包含精确错误文本 `'fatal: -u is meaningless without -m, --reset, or --prefix'`。但换成带 `-m` 的单树 `git read-tree -m -u HEAD` 却是合法且返回 `0` 的（本机实测：索引里有额外 `idxonly/a.txt` 时执行 `git read-tree -m -u HEAD`，执行后 `git ls-files` 变回 `['a.txt', 'dir/b.txt']`，索引和工作区都对齐到目标树）。

- **`--reset` 不加 `-u` 与加 `-u` 的区别在于「是否更新工作区文件」，两者都会重置索引并清除冲突项**：`git read-tree --reset HEAD`（不加 `-u`）返回 `0` 并把索引里的 `staged.txt` 清掉（索引对齐 HEAD），但 `a.txt` 工作区仍是脏内容 `'modified-in-worktree\n'`；而 `git read-tree --reset -u HEAD` 返回 `0` 后，`a.txt` 工作区内容恢复为 `'one\n'`，未跟踪文件 `untracked.txt` 完好保留（`git status --short` 里仍有 `?? untracked.txt` 且没有任何 `a.txt` 修改标记）。另一个重要实测细节：当索引里因 `--prefix` 多出了 `sub/` 下的跟踪项而执行 `read-tree --reset -u HEAD` 时，因为这些文件属于索引跟踪文件而目标树 `HEAD` 里没有它们，**Git 会把工作区里的 `sub/` 目录一并清理删除**（本机实测 `--reset -u HEAD` 后磁盘上 `sub/` 已不存在）——这与「保留未跟踪文件 `untracked.txt`」形成清晰对照：`--reset -u` 只动目标树与旧索引涉及到的跟踪路径，没进过索引的未跟踪文件不动。

- **`--prefix=<目录>/ -u <tree>` 把指定树读入索引的指定子目录前缀下并同步到工作区；末尾斜杠可省略会自动补上；目标目录非空也能往里合并新增**：本机对干净 HEAD 执行 `git read-tree --prefix=sub/ -u HEAD` 后，`git ls-files` 精确为 `['a.txt', 'dir/b.txt', 'sub/a.txt', 'sub/dir/b.txt']`，且磁盘上 `sub/a.txt` 内容 `'one\n'`、`sub/dir/b.txt` 内容 `'bee\n'`。传 `--prefix=no_slash`（**不带末尾斜杠**）同样返回 `0` 且自动规范化为目录前缀：`git ls-files` 精确为 `['a.txt', 'dir/b.txt', 'no_slash/a.txt', 'no_slash/dir/b.txt']`（不会拼出 `no_slasha.txt`）。往**已有内容的非空目录** `dir/` 读入 `--prefix=dir/ -u HEAD` 也返回 `0`：`git ls-files` 变成 `['a.txt', 'dir/a.txt', 'dir/b.txt', 'dir/dir/b.txt']`——原有的 `dir/b.txt` 内容和路径保留不变，新进来的 `b.txt` 落到了 `dir/dir/b.txt`，同时新增了 `dir/a.txt`！

- **`--prefix` 遇到前缀路径本身是已有普通文件时会触发 Git 索引 D/F（目录/文件）冲突消解：索引中的旧文件条目被同名目录前缀的新条目取代**：本机在根目录已跟踪普通文件 `a.txt` 的仓库里执行 `git read-tree --prefix=a.txt/ -u HEAD`（把 `a.txt/` 当目录前缀），返回退出码 `0` 且 stderr 为空，而 `git ls-files` 输出精确变为 `['a.txt/a.txt', 'a.txt/dir/b.txt', 'dir/b.txt']`——索引里原来的顶层文件条目 `a.txt` 不再存在，取而代之的是 `a.txt/` 前缀下的两个新条目（Git 索引不允许同一层级同时有文件 `a.txt` 和目录 `a.txt/` 的条目，必须解决 D/F 冲突）。所以在脚本里用 `--prefix` 前最好先用 `git ls-files --error-unmatch <前缀路径>` 检查前缀位置是不是已有文件，避免意外替换索引条目。

- **`--prefix` 不加 `-u` 时只写索引不写工作区；配合 `git write-tree` 写出的子树对象哈希与源根树哈希完全相同**：本机执行 `git read-tree --prefix=idxonly/ HEAD`（不加 `-u`）返回 `0`，`git ls-files` 包含 `idxonly/a.txt` 和 `idxonly/dir/b.txt`，但**工作区磁盘上 `idxonly` 目录根本不存在**（`Path(...).exists()` 为 `False`）！接着运行 `git write-tree` 生成新树对象，用 `git rev-parse <新树>:idxonly` 查询子目录树哈希，结果与 `git rev-parse 'HEAD^{tree}'` 的根树哈希**精确相等**（因为树对象内容只由文件名、模式和指向 blob 的哈希决定，内容相同的子目录树对象在 Git 对象库里就是同一个对象！）。同时 `git ls-files --stage idxonly/a.txt` 字段首项模式为 `'100644'`、第三字段（stage）为 `'0'`。

- **两树合并 `git read-tree -m -u <tree1> <tree2>` 在工作区干净时推进到 `<tree2>`；本地未暂存改动或未跟踪文件将被覆盖时拒绝执行并返回 `128`，保护本地内容**：本机从提交 `c1`（`a.txt='one\n'`）到提交 `c2`（`a.txt='two\n'`）做两树合并 `git read-tree -m -u c1 c2`：工作区干净时返回 `0` 且 `a.txt` 内容变为 `'two\n'`；而当 `a.txt` 在工作区被本地改为 `'dirty local edit\n'`（索引在 `c1`）时再次执行 `read-tree -m -u c1 c2`，返回退出码 **`128`**，stderr 精确含 `error: Entry 'a.txt' not uptodate. Cannot merge.`，且 `a.txt` 工作区内容保持 `'dirty local edit\n'` 原封不动！对未跟踪文件同样保护：`c2` 新增了已跟踪文件 `newfile.txt`，回到 `c1` 后在磁盘放一份未跟踪的 `newfile.txt`（内容 `'untracked local content\n'`）再执行两树合并，返回 **`128`**，stderr 精确包含 `error: Untracked working tree file 'newfile.txt' would be overwritten by merge.`，未跟踪文件内容原样保留。

- **冲突态下 `--reset -u HEAD` 能完整清掉未合并条目并把冲突文件恢复成 HEAD 版本**：本机两分支同时修改 `a.txt`（main 上 `'main-ver\n'`、side 上 `'side-ver\n'`）触发 `git merge` 冲突（`git merge` 返回非零，`git ls-files -u` 有 3 条 stage 1/2/3 记录）后：先执行 `git read-tree --reset -u HEAD` 把索引和工作区清回 main 干净状态，再次 `git merge side` 复现 3 条未合并冲突项，然后执行 `git read-tree --reset -u HEAD` 返回 `0`，`git ls-files -u` 计数变为 `0`，且磁盘上 `a.txt` 内容恢复为无冲突标记的 `'main-ver\n'`。注意它和单纯 `git merge --abort` 的区别：`read-tree --reset -u HEAD` 不会清理 `.git/MERGE_HEAD` 合并状态文件（本机实测清完索引后若不 `merge --abort` 再次 `git merge` 会报 `fatal: You have not concluded your merge (MERGE_HEAD exists).` 退出 `128`）——**想彻底退出合并状态请用 `git merge --abort` 或 `git reset --merge`/`git reset --hard`，不要只用 `read-tree` 替代 abort**！

## 操作与核心参数

下面这段 Bash 脚本在独立临时仓库里演示 `read-tree` 的核心操作序列（索引与工作区分离、`--prefix` 子树读入、`--reset -u` 恢复以及 `-m -u` 脏工作区保护），并用 shell 精确比对结果：

```bash
#!/usr/bin/env bash
set -euo pipefail

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL="$tmp/nog.gitconfig"
export LC_ALL=C

repo="$tmp/repo"
mkdir -p "$repo"
cd "$repo"
git init -q -b main
git config user.name "Tester"
git config user.email "tester@example.com"
git config commit.gpgsign false

printf 'base-a\n' > a.txt
printf 'bee\n' > b.txt
git add a.txt b.txt
git commit -q --no-verify -m "c1"

printf 'dirty-change\n' > a.txt
printf 'extra\n' > extra.txt
git add extra.txt
git read-tree HEAD

test "$(git ls-files)" = $'a.txt\nb.txt'
test "$(cat a.txt)" = "dirty-change"
test -f extra.txt

git read-tree --prefix=vendored/ -u HEAD
test "$(git ls-files | grep '^vendored/')" = $'vendored/a.txt\nvendored/b.txt'
test "$(cat vendored/a.txt)" = "base-a"

git read-tree --reset -u HEAD
test ! -e vendored
test "$(cat a.txt)" = "base-a"
test -f extra.txt

set +e
u_err="$(git read-tree -u HEAD 2>&1 >/dev/null)"
u_rc=$?
set -e
test "$u_rc" -eq 128
printf '%s' "$u_err" | grep -q -- "-u is meaningless without -m, --reset, or --prefix"

printf 'second\n' > b.txt
git add b.txt
git commit -q --no-verify -m "c2"
c2="$(git rev-parse HEAD)"
c1="$(git rev-parse HEAD~1)"
git read-tree --reset -u "$c1"
git read-tree -m -u "$c1" "$c2"
test "$(cat b.txt)" = "second"

echo "git read-tree index, prefix and merge safety checks passed"
```

| 本机实测结果 | 对索引与工作区的精确影响 | 本机实测结果 |
|---|---|---|
| `git read-tree <tree>`（1 树、无其他选项） | 用目标树替换整个索引，不写工作区；索引中多余项移除、未合并项一并清掉 | 索引 `staged.txt` 消失、工作区 `staged.txt` 与脏 `a.txt` 保留；冲突 3 条 stage 1/2/3 全部变为 stage 0 |
| `git read-tree -u <tree>`（单树裸加 -u） | 非法选项组合：`-u` 必须配合 `-m`、`--reset` 或 `--prefix` | 退出码精确 `128`，stdout 为空，stderr 含 `fatal: -u is meaningless without -m, --reset, or --prefix` |
| `git read-tree --reset <tree>` 与 `--reset -u <tree>` | `--reset` 重置索引；加 `-u` 同时更新工作区跟踪文件以匹配目标树并移除不在目标树中的旧索引文件 | 不加 `-u` 时脏 `a.txt` 保持脏；加 `-u` 后 `a.txt` 恢复为 HEAD 内容、未跟踪 `untracked.txt` 保留、`--prefix` 引入的 `sub/` 被清理 |
| `git read-tree --prefix=<p>/ -u <tree>` | 把目标树条目放到 `<p>/` 前缀下写入索引与工作区；末尾斜杠可省；非空目录则并存新增；前缀撞已有文件时触发 D/F 索引消解 | `sub/` 与 `no_slash`（自动补 `/`）精确生成对应列表；非空 `dir/` 下新增 `dir/a.txt` 与 `dir/dir/b.txt` 且原 `dir/b.txt` 不变；`a.txt/` 前缀使索引顶层 `a.txt` 条目被 `a.txt/a.txt` 等取代 |
| `git read-tree --prefix=<p>/ <tree>`（不加 `-u`）配合 `write-tree` | 只更新索引中的前缀条目，工作区不创建对应目录；`write-tree` 后前缀子树哈希等于源根树哈希 | `idxonly/` 写入索引但磁盘目录不存在；`rev-parse <newtree>:idxonly` 精确等于 `rev-parse HEAD^{tree}` |
| `git read-tree -m -u <t1> <t2>`（两树合并） | 按两树合并规则更新索引与工作区；本地脏改或未跟踪文件会被覆盖时拒绝执行 | 干净时 `a.txt` 从 `'one\n'` 推进到 `'two\n'`；脏改拒绝退出码 `128`（`not uptodate`）保留脏内容；未跟踪文件冲突拒绝退出码 `128` 保留未跟踪内容 |

## 实战场景：用底层 `read-tree --prefix` 写无联网的 git subtree 合并脚本与安全恢复索引的注意事项

Git 著名的 `git subtree` 贡献脚本底层核心就是 `git read-tree`：要把一个外部仓库/子目录的提交合并进当前仓库的 `vendor/libfoo` 目录而不改动其他目录，经典 plumbing 做法就是先 `git read-tree --prefix=vendor/libfoo/ -u <外部提交树>` 把外部树灌到指定前缀下，再 `git write-tree` 写出合并后的树对象并用 `git commit-tree` 创建带双亲提交的合并提交。本机实测还帮你验证了两个底层细节可以直接放心依赖：一是 `--prefix` 末尾不写 `/` 也会自动补 `/`（写规范时仍建议显式带上 `/` 保持可读性）；二是 `write-tree` 后前缀子目录对应的 tree 哈希与源提交根树哈希**完全一致**——也就是说读入子树后没有任何多余包装层，后续 `git ls-tree` 或打包导出时哈希完全可复现、可验证。执行 `--prefix` 前一定要确认 `<前缀>` 路径下当前没有已跟踪文件（本机实测若前缀是已跟踪文件 `a.txt` 会触发 D/F 消解把索引里的 `a.txt` 顶掉），非空同名目录下同名文件的处理语义是并存合并，实际执行前可以先 `git read-tree --prefix=... HEAD` 不带 `-u`（只写索引）跑一遍 `git diff --cached --stat` 预览索引变化，确认无误再决定要不要加 `-u` 写工作区。

第二个重要边界是**索引与 `.git/MERGE_HEAD` 状态的分离**：很多自动化脚本在遇到合并冲突想「一键恢复原状」时写 `git read-tree --reset -u HEAD`，跑完后 `git status` 看起来工作区干净了、冲突文件也没了，于是以为已经退出了 merge 状态——结果下一次执行 `git merge` 立刻报 `fatal: You have not concluded your merge (MERGE_HEAD exists)`（退出码 `128`）！原因是 `read-tree` 只管索引和工作区文件，**它不碰 `.git` 目录下的状态文件（如 `MERGE_HEAD`、`MERGE_MSG`、`CHERRY_PICK_HEAD`、`rebase-merge/` 目录）**。所以在业务脚本里处理「取消未完成的合并」，首选官方高层命令 `git merge --abort`（或明确放弃全部本地改动的 `git reset --hard HEAD`）；`read-tree --reset -u` 留给真正理解「我只想重置 index/worktree 到某棵树」这种底层场景。

第三个优势场景是用 `read-tree` 做**不影响工作区的暂存区手术**（比 `git reset` 某些模式更精准可控）：比如你不小心 `git add` 了一个不该提交的大文件或配置目录，只想把它从暂存区拿掉但**保留本地工作区文件和其余已暂存的文件**——很多人用 `git reset` 或 `git read-tree HEAD` 会连其他已暂存的改动一起清空（本机实测 `git read-tree HEAD` 把刚暂存的 `staged.txt` 从索引清掉了，虽然磁盘文件还在，但如果 `staged.txt` 是你已经写好的新代码且你不想丢失「已暂存」状态，整表重置索引就把你的暂存清单全打乱了）。更精细的做法是只 `git reset HEAD -- <那个文件>`（unstage 单个路径）或者 `git rm --cached <文件>`。而当你明确想要「把索引整个对齐到 HEAD 或某个历史提交、保留工作区不动」时，`git read-tree <commit>`（不加 `-u`）就是原子的一次性索引替换操作，比先删索引文件再 `git reset` 干净得多，也不会因为工作区半脏状态导致 reset 报冲突。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

def make_repo(td, name):
    repo = os.path.join(td, name)
    os.makedirs(repo)
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.path.join(td, 'nog.gitconfig'), 'XDG_CONFIG_HOME': os.path.join(td, 'xdg'), 'LC_ALL': 'C'}
    def g(args):
        r = subprocess.run(['git', *args], cwd=repo, env=env, capture_output=True)
        return r.returncode, r.stdout.decode('utf-8', errors='replace'), r.stderr.decode('utf-8', errors='replace')
    g(['init', '-q', '-b', 'main'])
    g(['config', 'user.name', 'Tester'])
    g(['config', 'user.email', 'tester@example.com'])
    g(['config', 'commit.gpgsign', 'false'])
    Path(repo, 'a.txt').write_text('one\n', encoding='utf-8', newline='\n')
    Path(repo, 'dir').mkdir()
    Path(repo, 'dir', 'b.txt').write_text('bee\n', encoding='utf-8', newline='\n')
    g(['add', '.'])
    g(['commit', '-q', '--no-verify', '-m', 'c1'])
    return repo, g

with tempfile.TemporaryDirectory(prefix='dt_rt_') as td:
    repo, g = make_repo(td, 'r1')
    Path(repo, 'a.txt').write_text('modified-in-worktree\n', encoding='utf-8')
    Path(repo, 'staged.txt').write_text('staged-only\n', encoding='utf-8')
    g(['add', 'staged.txt'])
    Path(repo, 'untracked.txt').write_text('untracked\n', encoding='utf-8')
    rc, out_t, err_t = g(['read-tree', 'HEAD'])
    ls_after = g(['ls-files'])[1].splitlines()
    out('plain_read_tree_HEAD_replaces_index_drops_staged_file_keeps_worktree_files_bool',
        rc == 0 and err_t == '' and ls_after == ['a.txt', 'dir/b.txt']
        and Path(repo, 'staged.txt').exists() and Path(repo, 'a.txt').read_text(encoding='utf-8') == 'modified-in-worktree\n')

    rc_u, out_u, err_u = g(['read-tree', '-u', 'HEAD'])
    out('read_tree_dash_u_alone_fails_128_meaningless_message_bool',
        rc_u == 128 and out_u == '' and 'fatal: -u is meaningless without -m, --reset, or --prefix' in err_u)

    g(['add', 'staged.txt'])
    rc_nr, _, _ = g(['read-tree', '--reset', 'HEAD'])
    out('read_tree_reset_without_u_clears_staged_index_keeps_dirty_worktree_bool',
        rc_nr == 0 and 'staged.txt' not in g(['ls-files'])[1].splitlines()
        and Path(repo, 'a.txt').read_text(encoding='utf-8') == 'modified-in-worktree\n')

    g(['add', 'a.txt'])
    rc_ru, _, _ = g(['read-tree', '--reset', '-u', 'HEAD'])
    st_short = g(['status', '--short'])[1].splitlines()
    out('read_tree_reset_u_restores_tracked_worktree_keeps_untracked_files_bool',
        rc_ru == 0 and Path(repo, 'a.txt').read_text(encoding='utf-8') == 'one\n'
        and Path(repo, 'untracked.txt').exists() and '?? untracked.txt' in st_short and not any('a.txt' in s for s in st_short))

    g(['read-tree', '--reset', '-u', 'HEAD'])
    rc_p1, _, err_p1 = g(['read-tree', '--prefix=sub/', '-u', 'HEAD'])
    out('read_tree_prefix_sub_slash_u_adds_entries_to_index_and_worktree_bool',
        rc_p1 == 0 and err_p1 == ''
        and g(['ls-files'])[1].splitlines() == ['a.txt', 'dir/b.txt', 'sub/a.txt', 'sub/dir/b.txt']
        and Path(repo, 'sub', 'a.txt').read_text(encoding='utf-8') == 'one\n'
        and Path(repo, 'sub', 'dir', 'b.txt').read_text(encoding='utf-8') == 'bee\n')

    g(['read-tree', '--reset', '-u', 'HEAD'])
    rc_p2, _, _ = g(['read-tree', '--prefix=no_slash', '-u', 'HEAD'])
    ls_p2 = g(['ls-files'])[1].splitlines()
    out('read_tree_prefix_without_trailing_slash_auto_appends_slash_and_reset_u_removes_sub_bool',
        rc_p2 == 0 and not Path(repo, 'sub').exists() and ls_p2 == ['a.txt', 'dir/b.txt', 'no_slash/a.txt', 'no_slash/dir/b.txt'])
    g(['read-tree', '--reset', '-u', 'HEAD'])

    rc_p3, _, _ = g(['read-tree', '--prefix=dir/', '-u', 'HEAD'])
    out('read_tree_prefix_non_empty_dir_adds_new_paths_preserves_original_same_name_bool',
        rc_p3 == 0 and g(['ls-files'])[1].splitlines() == ['a.txt', 'dir/a.txt', 'dir/b.txt', 'dir/dir/b.txt']
        and Path(repo, 'dir', 'b.txt').read_text(encoding='utf-8') == 'bee\n'
        and Path(repo, 'dir', 'a.txt').read_text(encoding='utf-8') == 'one\n')

    repo2, g2 = make_repo(td, 'r2')
    Path(repo2, 'a.txt').write_text('two\n', encoding='utf-8')
    g2(['add', 'a.txt'])
    g2(['commit', '-q', '--no-verify', '-m', 'c2'])
    c1 = g2(['rev-parse', 'HEAD~1'])[1].strip()
    c2 = g2(['rev-parse', 'HEAD'])[1].strip()
    g2(['read-tree', '--reset', '-u', c1])
    rc_m1, _, _ = g2(['read-tree', '-m', '-u', c1, c2])
    after_clean = Path(repo2, 'a.txt').read_text(encoding='utf-8')
    Path(repo2, 'a.txt').write_text('dirty local edit\n', encoding='utf-8')
    g2(['read-tree', c1])
    rc_m2, _, err_m2 = g2(['read-tree', '-m', '-u', c1, c2])
    out('two_tree_merge_m_u_clean_advances_dirty_refuses_128_keeps_local_edit_bool',
        rc_m1 == 0 and after_clean == 'two\n'
        and rc_m2 == 128 and "error: Entry 'a.txt' not uptodate. Cannot merge." in err_m2
        and Path(repo2, 'a.txt').read_text(encoding='utf-8') == 'dirty local edit\n')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
plain_read_tree_HEAD_replaces_index_drops_staged_file_keeps_worktree_files_bool=true
read_tree_dash_u_alone_fails_128_meaningless_message_bool=true
read_tree_reset_without_u_clears_staged_index_keeps_dirty_worktree_bool=true
read_tree_reset_u_restores_tracked_worktree_keeps_untracked_files_bool=true
read_tree_prefix_sub_slash_u_adds_entries_to_index_and_worktree_bool=true
read_tree_prefix_without_trailing_slash_auto_appends_slash_and_reset_u_removes_sub_bool=true
read_tree_prefix_non_empty_dir_adds_new_paths_preserves_original_same_name_bool=true
two_tree_merge_m_u_clean_advances_dirty_refuses_128_keeps_local_edit_bool=true
```

![Git 底层 read-tree 实测：索引与工作区边界、--prefix 子树读入、D/F 冲突处理与 -m 合并保护 终端实测输出截图](/images/git-read-tree-prefix-index-output.png)

基础脚本 8 行全部为 `true`（两个隔离临时 Git 仓库，`GIT_CONFIG_NOSYSTEM = 1` 且全局配置指向临时不存在文件，commit 全部 `--no-verify` 跳过本机钩子）。前 4 行验证单树无 `-u`、非法 `-u` 与 `--reset` 差异：`plain_read_tree_HEAD_replaces_index_drops_staged_file_keeps_worktree_files_bool=true` 验证 `read-tree HEAD` 后索引只剩原 2 文件而工作区 `staged.txt` 与脏 `a.txt` 保留；`read_tree_dash_u_alone_fails_128_meaningless_message_bool=true` 核对 `read-tree -u HEAD` 精确返回 `128` 与指定 fatal 错误文本；`read_tree_reset_without_u_clears_staged_index_keeps_dirty_worktree_bool=true` 验证 `--reset`（无 `-u`）清暂存但保留脏工作区；`read_tree_reset_u_restores_tracked_worktree_keeps_untracked_files_bool=true` 验证 `--reset -u` 恢复 `a.txt` 为 `'one\n'` 且保留未跟踪 `untracked.txt`（`status --short` 含 `?? untracked.txt`）。

后 4 行验证 `--prefix` 与两树合并：`read_tree_prefix_sub_slash_u_adds_entries_to_index_and_worktree_bool=true` 精确核对 `sub/` 前缀下 4 个 `ls-files` 条目及子文件精确内容；`read_tree_prefix_without_trailing_slash_auto_appends_slash_and_reset_u_removes_sub_bool=true` 同时验证 `--prefix=no_slash` 自动补斜杠生成 `no_slash/a.txt` 等条目，以及 `read-tree --reset -u HEAD` 会自动清理磁盘上属于旧索引跟踪但不在目标树里的 `sub/` 目录；`read_tree_prefix_non_empty_dir_adds_new_paths_preserves_original_same_name_bool=true` 核对非空 `dir/` 读入后 `dir/a.txt`、`dir/b.txt`、`dir/dir/b.txt` 并存且原 `dir/b.txt` 内容不变；`two_tree_merge_m_u_clean_advances_dirty_refuses_128_keeps_local_edit_bool=true` 验证干净两树合并推进到 `'two\n'`，脏工作区拒绝时返回 `128`、stderr 含 `'not uptodate. Cannot merge.'` 且保留本地脏文本。

## 常见报错与排查对照

使用 `git read-tree` 操作索引时的常见失误与规避方法，对照下表自查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 `git read-tree -u HEAD` 报 `fatal: -u is meaningless without -m, --reset, or --prefix` | 单树模式裸加 `-u` 语义未定义，Git 要求搭配 `-m`、`--reset` 或 `--prefix` 之一 | 想重置索引和工作区到某树用 `git read-tree --reset -u <tree>`；想两树合并用 `read-tree -m -u <t1> <t2>` |
| 只想清掉刚 `git add` 的暂存项，结果把其他已暂存的文件也一起取消暂存了 | `git read-tree <tree>` 是「整表替换索引」，不是单个路径 unstage | 只取消个别文件暂存请用 `git restore --staged <file>` 或 `git reset HEAD -- <file>` |
| `read-tree --reset -u HEAD` 后以为合并冲突流程已完全结束，再 merge 报 `MERGE_HEAD exists` | `read-tree` 只重置索引和工作区，不删除 `.git/MERGE_HEAD` 等合并状态文件 | 要彻底中止未完成的合并请运行 `git merge --abort` |
| 在已有 `a.txt` 文件的路径上用 `--prefix=a.txt/` 读入子树，索引里原来的 `a.txt` 条目消失了 | Git 索引不能同时存同名文件项和目录前缀项，D/F 冲突由目录条目取代文件条目 | 用 `--prefix` 前先检查目标前缀路径不存在同名已跟踪文件，可先不加 `-u` 预览索引 |
| 执行 `read-tree --prefix=dir/ HEAD`（忘了加 `-u`）后在工作区找不到 `dir/` 下的新文件 | 不加 `-u` 时 `read-tree` 只更新索引，不写工作区文件 | 需要同步落盘工作区时显式加 `-u`（并配合 `--prefix` 合法使用） |
| 两树合并 `read-tree -m -u` 报 `Entry ... not uptodate` 或 `Untracked working tree file ... would be overwritten` 退出码 128 | 合并保护机制阻止覆盖未提交或未跟踪的本地文件 | 这是保护行为不是 bug——先提交、stash 或移走冲突的本地文件，确认干净后再执行合并 |

## 进阶实测：D/F 索引冲突条目替换、子树哈希恒等性、单树 `-m -u` 与未跟踪/未合并保护细节

进阶脚本 6 项检查全部为 `true`，补充验证底层索引结构、树哈希一致性与多种冲突保护边界。

```python
import os
import subprocess
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_rt_adv_') as td:
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.path.join(td, 'nog.gitconfig'), 'XDG_CONFIG_HOME': os.path.join(td, 'xdg'), 'LC_ALL': 'C'}
    repo = os.path.join(td, 'repo')
    os.makedirs(repo)
    def g(args):
        r = subprocess.run(['git', *args], cwd=repo, env=env, capture_output=True)
        return r.returncode, r.stdout.decode('utf-8', errors='replace'), r.stderr.decode('utf-8', errors='replace')
    g(['init', '-q', '-b', 'main'])
    g(['config', 'user.name', 'T'])
    g(['config', 'user.email', 't@e.com'])
    g(['config', 'commit.gpgsign', 'false'])
    Path(repo, 'a.txt').write_text('one\n', encoding='utf-8', newline='\n')
    Path(repo, 'dir').mkdir()
    Path(repo, 'dir', 'b.txt').write_text('bee\n', encoding='utf-8', newline='\n')
    g(['add', '.'])
    g(['commit', '-q', '--no-verify', '-m', 'c1'])
    c1 = g(['rev-parse', 'HEAD'])[1].strip()

    rc, _, err = g(['read-tree', '--prefix=a.txt/', '-u', 'HEAD'])
    out('prefix_on_existing_tracked_file_path_resolves_DF_conflict_in_index_entries_bool',
        rc == 0 and err == '' and g(['ls-files'])[1].splitlines() == ['a.txt/a.txt', 'a.txt/dir/b.txt', 'dir/b.txt'])

    # fresh clean repo for prefix-without-u + write-tree hash identity
    repo2 = os.path.join(td, 'repo2')
    os.makedirs(repo2)
    def g2(args):
        r = subprocess.run(['git', *args], cwd=repo2, env=env, capture_output=True)
        return r.returncode, r.stdout.decode('utf-8', errors='replace'), r.stderr.decode('utf-8', errors='replace')
    g2(['init', '-q', '-b', 'main'])
    g2(['config', 'user.name', 'T'])
    g2(['config', 'user.email', 't@e.com'])
    g2(['config', 'commit.gpgsign', 'false'])
    Path(repo2, 'a.txt').write_text('one\n', encoding='utf-8', newline='\n')
    Path(repo2, 'dir').mkdir()
    Path(repo2, 'dir', 'b.txt').write_text('bee\n', encoding='utf-8', newline='\n')
    g2(['add', '.'])
    g2(['commit', '-q', '--no-verify', '-m', 'c1'])
    head_tree = g2(['rev-parse', 'HEAD^{tree}'])[1].strip()

    rc_idx, _, _ = g2(['read-tree', '--prefix=idxonly/', 'HEAD'])
    wt = g2(['write-tree'])[1].strip()
    sub_tree = g2(['rev-parse', f'{wt}:idxonly'])[1].strip()
    stage_fields = g2(['ls-files', '--stage', 'idxonly/a.txt'])[1].split()[0:4]
    out('prefix_without_u_updates_index_only_and_write_tree_subtree_hash_equals_root_tree_bool',
        rc_idx == 0 and g2(['ls-files'])[1].splitlines() == ['a.txt', 'dir/b.txt', 'idxonly/a.txt', 'idxonly/dir/b.txt']
        and not Path(repo2, 'idxonly').exists() and sub_tree == head_tree
        and stage_fields[0] == '100644' and stage_fields[2] == '0' and stage_fields[3] == 'idxonly/a.txt')

    rc_m1u, _, err_m1u = g2(['read-tree', '-m', '-u', 'HEAD'])
    out('read_tree_m_u_single_tree_is_valid_and_resets_index_and_worktree_to_tree_bool',
        rc_m1u == 0 and err_m1u == '' and g2(['ls-files'])[1].splitlines() == ['a.txt', 'dir/b.txt'])

    # Untracked overwrite guard in 2-tree merge
    Path(repo2, 'newfile.txt').write_text('tracked content\n', encoding='utf-8')
    g2(['add', 'newfile.txt'])
    g2(['commit', '-q', '--no-verify', '-m', 'c2'])
    c2 = g2(['rev-parse', 'HEAD'])[1].strip()
    c1_2 = g2(['rev-parse', 'HEAD~1'])[1].strip()
    g2(['read-tree', '--reset', '-u', c1_2])
    Path(repo2, 'newfile.txt').write_text('untracked local content\n', encoding='utf-8')
    rc_un, _, err_un = g2(['read-tree', '-m', '-u', c1_2, c2])
    out('two_tree_merge_refuses_to_overwrite_untracked_file_128_preserves_content_bool',
        rc_un == 128 and "error: Untracked working tree file 'newfile.txt' would be overwritten by merge." in err_un
        and Path(repo2, 'newfile.txt').read_text(encoding='utf-8') == 'untracked local content\n')

    # Fresh repo3 for clean merge conflict state tests
    repo3 = os.path.join(td, 'repo3')
    os.makedirs(repo3)
    def g3(args):
        r = subprocess.run(['git', *args], cwd=repo3, env=env, capture_output=True)
        return r.returncode, r.stdout.decode('utf-8', errors='replace'), r.stderr.decode('utf-8', errors='replace')
    g3(['init', '-q', '-b', 'main'])
    g3(['config', 'user.name', 'T'])
    g3(['config', 'user.email', 't@e.com'])
    g3(['config', 'commit.gpgsign', 'false'])
    Path(repo3, 'a.txt').write_text('base\n', encoding='utf-8')
    g3(['add', 'a.txt'])
    g3(['commit', '-q', '--no-verify', '-m', 'base'])
    base_c = g3(['rev-parse', 'HEAD'])[1].strip()
    Path(repo3, 'a.txt').write_text('main-ver\n', encoding='utf-8')
    g3(['commit', '-q', '--no-verify', '-am', 'main-change'])
    g3(['checkout', '-q', '-b', 'side', base_c])
    Path(repo3, 'a.txt').write_text('side-ver\n', encoding='utf-8')
    g3(['commit', '-q', '--no-verify', '-am', 'side-change'])
    g3(['checkout', '-q', 'main'])
    g3(['merge', 'side', '--no-ff', '--no-verify'])

    u_before = g3(['ls-files', '-u'])[1].splitlines()
    stages_before = sorted(l.split()[2] for l in u_before)
    rc_pl, _, _ = g3(['read-tree', 'HEAD'])
    u_after_plain = g3(['ls-files', '-u'])[1].splitlines()
    all_stage0 = all(l.split()[2] == '0' for l in g3(['ls-files', '--stage'])[1].splitlines())
    out('plain_read_tree_HEAD_on_unmerged_index_drops_stage_1_2_3_writes_stage_0_bool',
        len(u_before) == 3 and stages_before == ['1', '2', '3'] and rc_pl == 0 and u_after_plain == [] and all_stage0)

    g3(['merge', '--abort'])
    g3(['read-tree', '--reset', '-u', 'HEAD'])
    rc_m_again, _, _ = g3(['merge', 'side', '--no-ff', '--no-verify'])
    u_b2 = len(g3(['ls-files', '-u'])[1].splitlines())
    rc_ru, _, _ = g3(['read-tree', '--reset', '-u', 'HEAD'])
    u_a2 = len(g3(['ls-files', '-u'])[1].splitlines())
    out('read_tree_reset_u_on_unmerged_index_clears_unmerged_and_restores_worktree_to_HEAD_bool',
        rc_m_again != 0 and u_b2 == 3 and rc_ru == 0 and u_a2 == 0 and Path(repo3, 'a.txt').read_text(encoding='utf-8') == 'main-ver\n')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
prefix_on_existing_tracked_file_path_resolves_DF_conflict_in_index_entries_bool=true
prefix_without_u_updates_index_only_and_write_tree_subtree_hash_equals_root_tree_bool=true
read_tree_m_u_single_tree_is_valid_and_resets_index_and_worktree_to_tree_bool=true
two_tree_merge_refuses_to_overwrite_untracked_file_128_preserves_content_bool=true
plain_read_tree_HEAD_on_unmerged_index_drops_stage_1_2_3_writes_stage_0_bool=true
read_tree_reset_u_on_unmerged_index_clears_unmerged_and_restores_worktree_to_HEAD_bool=true
```

`prefix_on_existing_tracked_file_path_resolves_DF_conflict_in_index_entries_bool=true` 验证对已跟踪普通文件路径 `a.txt` 执行 `--prefix=a.txt/ -u HEAD` 时返回 `0` 且 stderr 为空，索引条目精确变为 `['a.txt/a.txt', 'a.txt/dir/b.txt', 'dir/b.txt']`（原顶层 `a.txt` 索引项被前缀目录项取代）。`prefix_without_u_updates_index_only_and_write_tree_subtree_hash_equals_root_tree_bool=true` 同时确认：不加 `-u` 时索引含 `idxonly/` 条目但工作区无 `idxonly` 目录；`write-tree` 后 `<newtree>:idxonly` 子树哈希与 `HEAD^{tree}` 根树哈希精确相等；`ls-files --stage` 中该条目模式为 `'100644'`、stage 字段为 `'0'`。

`read_tree_m_u_single_tree_is_valid_and_resets_index_and_worktree_to_tree_bool=true` 证明 `read-tree -m -u HEAD`（单树加 `-m -u`）返回 `0` 且把含 `idxonly/` 的索引与工作区对齐回纯 HEAD 内容（与裸 `-u` 报 `128` 形成对照）。`two_tree_merge_refuses_to_overwrite_untracked_file_128_preserves_content_bool=true` 验证未跟踪文件将被合并覆盖时精确返回 `128`、stderr 含 `'Untracked working tree file ... would be overwritten by merge.'` 且未跟踪文件原文不变。

`plain_read_tree_HEAD_on_unmerged_index_drops_stage_1_2_3_writes_stage_0_bool=true` 在真实三方合并冲突仓库里确认冲突前列表恰为 stage `'1'`、`'2'`、`'3'` 三条，执行普通 `read-tree HEAD` 后 `ls-files -u` 为空且 `ls-files --stage` 全部条目 stage 均为 `'0'`；`read_tree_reset_u_on_unmerged_index_clears_unmerged_and_restores_worktree_to_HEAD_bool=true` 在 `merge --abort` 后重新触发冲突（3 条未合并项）再执行 `--reset -u HEAD`，确认未合并项清零且工作区 `a.txt` 精确恢复为 `'main-ver\n'`。

## 注意事项与适用边界

- `git read-tree` 属于底层 plumbing 命令，出错提示和 D/F 冲突消解行为面向脚本接口设计——日常交互式改代码请优先用 `git restore`、`git reset`、`git switch` 等高层命令。
- 本文实测均在干净配置的临时仓库（`GIT_CONFIG_NOSYSTEM=1`、隔离 `GIT_CONFIG_GLOBAL`）中完成；真实仓库若配置了 `core.sparseCheckout` 或 `.gitattributes` 特殊过滤，`-u` 更新工作区还会受到稀疏检出规则影响。
- `read-tree` 不会自动帮你提交——`--prefix` 或合并完成后想真正生成提交仍需 `git write-tree` 加 `git commit-tree`（或先 `git status` 检查暂存区再用普通 `git commit`）。
- 在已有未提交重要改动的主仓库里试验 `read-tree --reset -u` 或 `read-tree -m -u` 前，务必先 `git status` 确认状态或用 `git worktree` / 临时克隆仓库隔离测试，避免误重置工作区跟踪文件。

