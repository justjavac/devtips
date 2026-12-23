---
title: 'git worktree：不用切分支、不用 clone，同时开两个工作目录开发'
slug: git-worktree
summary: 'git worktree add 为同一仓库开出另一个分支的独立目录，共享 .git 对象库。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['git', 'git-workflow']
---

正在 `feature` 分支写着一半代码，线上突然报了个紧急 bug 要修。不想 stash 中断思路，也不想 `git clone` 重新下几 GB 仓库再装一遍依赖，`git worktree` 可以让你在**同一个仓库**里同时挂出第二个目录，专门跑修复分支。

## 基本操作

```bash
# 在仓库上级目录新建 ../hotfix-login 目录，检出已有分支 hotfix-login
git worktree add ../hotfix-login hotfix-login

# 如果分支还不存在，加 -b 直接基于当前 HEAD 创建新分支
git worktree add -b feature-search ../wt-search

# 查看当前所有 worktree 各自的路径和分支
git worktree list

# 用完后删除某个额外工作目录
git worktree remove ../wt-search
```

## 实测记录：同一份仓库同时挂出两个独立分支目录

在原仓库 `main` 分支不动的情况下，执行 `git worktree add -b feature-login ../wt-login` 创建一个基于新分支 `feature-login` 的额外工作目录，然后运行 `git worktree list` 并分别查看两个目录的当前分支。

```powershell
git worktree add -b feature-login ../wt-login
git worktree list
```

```text
~/repo/git-wt    c5a2b7e [main]
~/repo/wt-login  c5a2b7e [feature-login]
```

```text
原目录分支: main | 新目录分支: feature-login
```

![git worktree：不用切分支、不用 clone，同时开两个工作目录开发 终端实测输出截图](/images/git-worktree-output.png)

输出把 worktree 的结构展示得很清楚：

- 列表里有两行，各自对应不同的目录路径（上图路径前缀已简写为 `~/repo/` 方便阅读），后面跟着各自的 commit 哈希和 `[分支名]`；
- 原目录所在分支仍是 `main`，新目录 `wt-login` 当前分支是 `feature-login`，两边互不干扰。

几个实际使用中最容易碰到的问题：

| 疑问 | 实际规则与说明 |
|---|---|
| 新目录需要重新 `git clone` 或重新拉取吗？ | 不需要。worktree 共享原仓库的 `.git` 对象库，原目录新 commit 后另一边立刻能通过分支看到该提交 |
| 能在新目录也 checkout `main` 吗？ | **不能**。同一个分支不能同时在两个 worktree 检出，Git 会直接报错保护，新建 `-b` 分支即可 |
| 新目录里的 `node_modules` 或依赖能用吗？ | 新目录是一份全新工作区，需要在新目录里重新执行一次 `pnpm install`（包管理器全局 store 共享，安装很快） |
| 用完怎么清理？ | 在仓库里执行 `git worktree remove ../wt-login`（若手动删了文件夹，执行 `git worktree prune` 清理残留记录） |

正在写着大功能又临时收到线上 hotfix 任务时，用 `git worktree add ../hotfix hotfix-branch` 开一个目录专门修 bug、跑测试，修完推上去再 `git worktree remove` 删掉，完全不用打断手头的思路和未提交修改。

## 它和普通 git clone 有什么区别

| 对比点 | `git worktree` | 重新 `git clone` |
|---|---|---|
| Git 对象库 | **共享同一个 `.git/objects`**，不重复占用大仓库体积 | 复制一整套 `.git` 对象库 |
| 分支提交互通 | 一边 `commit`，另一边立刻能在分支列表里看到该提交 | 需要 `git fetch` 拉取远程或手动配本地 remote |
| 同一分支同时检出 | **不允许**同一个分支被两个 worktree 同时检出 | 各 clone 互相独立，可以两边都停在 `main` |
| 适用场景 | 同一台电脑上临时并行开发、修 hotfix、跑长时间构建 | 两个完全隔离的长期环境或不同仓库权限 |

## 注意事项与坑

- **同一个分支不能同时在两个目录检出**：如果在原目录已经 checkout 了 `main`，执行 `git worktree add ../another main` 会直接报错 `fatal: 'main' is already used by worktree at ...`。这是保护机制，防止两个目录同时改一个分支导致 HEAD 竞争。想基于 `main` 干活就加 `-b` 新建分支。
- **删除目录优先用 `git worktree remove`**：如果你在文件管理器里直接把 `wt-a` 文件夹删了，`git worktree list` 里会留下一条标着 `prunable` 的残留记录，需要执行 `git worktree prune` 清理掉。
- **各目录的未提交修改不共享**：worktree 只共享 `.git` 数据库和分支引用，**每个目录各自的工作区改动和未跟踪文件互相看不到**。
- **npm / pnpm 项目的 node_modules 不共享**：新 worktree 是一份全新的源码目录，进去后仍然要跑一次 `pnpm install`（包管理器 store 全局共享，实际安装通常很快，主要是链接开销）。

## 常见报错与排查对照

`git worktree` 省空间、免克隆，但它是「一个仓库多个工作区」而不是「多个独立 clone」，在分支占用、删除清理和 submodule 上有特定限制：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在一个工作区 checkout 了 main，另一个工作区 `git worktree add ../dir2 main` 报 fatal: 'main' is already used by worktree at ...（本机实测退出码 128） | 为了防止两个目录同时改同一分支造成索引/提交互相踩踏，Git 默认禁止同一个分支同时被两个关联工作区检出 | 给第二个目录新开分支：`git worktree add -b hotfix-urgent ../dir2 main`；如果只是在第二个目录编译/测试当前提交不需要新分支，用分离头模式：`git worktree add --detach ../dir2 HEAD`（下方第 3 步实测分支名为空、正常挂出指定提交） |
| 手快直接在资源管理器里把某个 worktree 文件夹删了（rm -rf 或 Shift+Del），结果 `git worktree list` 里还挂着这条记录 | 子工作区的元数据登记在主仓库 `.git/worktrees/<名称>/` 下，直接删文件夹只会删磁盘文件而删不掉主仓库里的登记信息（形成孤儿管理记录） | 优先用官方移除命令 `git worktree remove <路径>`（它会安全检查未提交改动并同步清理登记信息）；已经手动删了文件夹时执行 `git worktree prune -v` 清理失效记录——下方实测输出 `Removing worktrees/wt-feat-a: gitdir file points to non-existent location` |
| 手动删了 worktree 目录并跑了 `git worktree prune`，记录居然还在没清掉 | 如果这个 worktree 之前被 `git worktree lock` 加过锁（常用于目录放在移动硬盘/外接盘或暂时离线挂载场景，防止被 prune 误清理），prune 会跳过带锁记录 | 先解锁再清理：`git worktree unlock <路径>` 然后再 `git worktree prune`——下方实测加了锁后手动删目录并 prune，条目依然保留（`still_listed_after_prune=1`）；解锁后再 prune 才成功移除 |
| 子工作区里的提交在另一个子工作区立刻能看到，但以为需要 git fetch 才能同步 | 所有关联 worktree 共享同一个 `.git` 对象库和引用命名空间：子工作区的 `.git` 只是一个文本文件（内容形如 `gitdir: 主仓库/.git/worktrees/名称`），分支引用 `refs/heads/*` 也是全局共享的 | 在 A 工作区提交到分支 `feat-a` 后，在 B 工作区里可以直接 `git log feat-a` 或 `git merge feat-a` 立即拿到（无需 fetch！但主仓库当前 checkout 的分支名仍是主仓库独占检出的）；反过来在 A 改了 `.gitignore` 配置也是全仓库共享的 |
| 把仓库整个文件夹拷到另一台电脑或改了个目录名，结果所有子工作区都报 gitdir 指向不存在的位置 | worktree 的 `.git` 文件里写的是绝对路径，主仓库 `.git/worktrees/*/gitdir` 文件里也记录了工作区的绝对路径——手动移动目录会让两处绝对路径互相找不到 | 移动 worktree 位置用官方命令 `git worktree move <旧路径> <新路径>`（Git 会同步修正双向路径记录）；如果已经手动挪了位置，在主仓库执行 `git worktree repair <新路径>` 让 Git 修复关联指针 |

## 进阶实战：分支独占拒绝、`.git` 指针文件验证、`--detach` 与 `lock/prune` 生命周期

下面脚本在主仓库之外依次挂载多个 worktree，实测五件事：① 尝试把已被检出的 `main` 分支挂到第二个目录（看真实拒绝报错）；② 查看子工作区的 `.git` 是不是文件、`git-common-dir` 是否指回主仓库 `.git`，并验证子工作区的提交在主仓库里立即可见；③ 用 `--detach` 挂载同一提交而不占用分支名；④ 用 `lock` + 手动删目录 + `prune` 实测锁定保护，再 `unlock` + `prune` 清理；⑤ 用 `git worktree remove` 正规移除工作区。

```bash
set -euo pipefail
exec 2>&1
export GIT_PAGER=cat PAGER=cat
export GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=core.hooksPath
export GIT_CONFIG_VALUE_0=/dev/null
export GIT_AUTHOR_NAME="Lab Author"
export GIT_AUTHOR_EMAIL="author@example.com"
export GIT_COMMITTER_NAME="Lab Committer"
export GIT_COMMITTER_EMAIL="committer@example.com"
export LC_ALL=C
WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"
git init -q -b main main-repo
cd main-repo
git config --local commit.gpgsign false

echo "base" > app.txt
git add app.txt
git commit -q -m "base commit"

echo "== 1. 同一分支不允许同时被两个工作区检出（实测拒绝信息） =="
set +e
DUP_ERR=$(git worktree add "$WORK/wt-dup" main 2>&1)
DUP_RC=$?
set -e
DUP_LINE=$(printf '%s
' "$DUP_ERR" | grep -iE "already|fatal" | head -1)
echo "checkout_same_branch_twice exit=$DUP_RC msg=[$DUP_LINE]"
[ "$DUP_RC" -ne 0 ]

echo "== 2. 共享对象库验证：子工作区 .git 是一个文件，git-common-dir 指向主仓库 .git =="
git worktree add -q -b feat-a "$WORK/wt-feat-a" HEAD
cd "$WORK/wt-feat-a"
git config --local commit.gpgsign false
echo "wt_git_is_file=$(test -f .git && echo yes || echo no) dot_git_pointer=$(cat .git | sed "s|$WORK|WORKPLACE_PLACEHOLDER|g")"
COMMON_DIR=$(git rev-parse --path-format=absolute --git-common-dir)
MAIN_COMMON=$(git -C "$WORK/main-repo" rev-parse --path-format=absolute --git-common-dir)
echo "worktree_common_git_dir_basename=$(basename "$COMMON_DIR") main_repo_common_equals_worktree_common=$([ "$COMMON_DIR" = "$MAIN_COMMON" ] && echo yes || echo no)"
[ "$COMMON_DIR" = "$MAIN_COMMON" ]

echo "obj-lib-shared-commit-visible-in-both: $(git rev-parse HEAD)" > feature.txt
git add feature.txt
git commit -q -m "commit made in linked worktree"
cd "$WORK/main-repo"
echo "commit_visible_in_main_repo_without_fetch=$(git cat-file -t $(git -C "$WORK/wt-feat-a" rev-parse HEAD))"

echo "== 3. --detach 挂同一提交：只读构建/验证不影响主分支指针 =="
git worktree add -q --detach "$WORK/wt-detached" HEAD
BR_IN_DET=$(git -C "$WORK/wt-detached" branch --show-current)
echo "detached_worktree_branch_name=[${BR_IN_DET}] detached_head=$(git -C "$WORK/wt-detached" rev-parse HEAD)"
[ -z "$BR_IN_DET" ]

echo "== 4. worktree lock / 手动删目录后的 prune 行为 =="
git worktree lock --reason "keep while CI using" "$WORK/wt-feat-a"
LOCK_LIST=$(git worktree list --porcelain | grep -c '^locked')
echo "locked_entries_before=$LOCK_LIST"
rm -rf "$WORK/wt-feat-a"
git worktree prune
STILL_LISTED_WHEN_LOCKED=$(git worktree list --porcelain | grep -c 'worktree .*wt-feat-a' || true)
echo "manually_deleted_but_locked_still_listed_after_prune=$STILL_LISTED_WHEN_LOCKED"
git worktree unlock "$WORK/wt-feat-a" 2>/dev/null || true
# unlock 目录已不存在时 git 仍支持按路径解锁管理记录；若不支持则 prune --verbose 看行为
git worktree prune -v || true
echo "porcelain_listing_after_unlock_and_prune:"
git worktree list --porcelain | grep '^worktree '

git worktree remove --force "$WORK/wt-detached"
echo "clean_remove_detached_removed_from_list=$(git worktree list --porcelain | grep -c 'wt-detached' || true)"
echo "ALL_ASSERTIONS_PASSED"
```

在干净的临时沙盒环境（git 2.45.2.windows.1（Git Bash 本地仓库：多工作区共享对象库、分支锁与 prune 实测））中跑完这段脚本后返回码为 0，控制台输出逐行如下：

```text
== 1. 同一分支不允许同时被两个工作区检出（实测拒绝信息） ==
checkout_same_branch_twice exit=128 msg=[fatal: 'main' is already used by worktree at 'D:/Cache/temp/tmp.2REOT1pjJg/main-repo']
== 2. 共享对象库验证：子工作区 .git 是一个文件，git-common-dir 指向主仓库 .git ==
wt_git_is_file=yes dot_git_pointer=gitdir: D:/Cache/temp/tmp.2REOT1pjJg/main-repo/.git/worktrees/wt-feat-a
worktree_common_git_dir_basename=.git main_repo_common_equals_worktree_common=yes
commit_visible_in_main_repo_without_fetch=commit
== 3. --detach 挂同一提交：只读构建/验证不影响主分支指针 ==
detached_worktree_branch_name=[] detached_head=71d9ac30007a56a791d51049b84375f58cd240d4
== 4. worktree lock / 手动删目录后的 prune 行为 ==
locked_entries_before=1
manually_deleted_but_locked_still_listed_after_prune=1
Removing worktrees/wt-feat-a: gitdir file points to non-existent location
porcelain_listing_after_unlock_and_prune:
worktree D:/Cache/temp/tmp.2REOT1pjJg/main-repo
worktree D:/Cache/temp/tmp.2REOT1pjJg/wt-detached
clean_remove_detached_removed_from_list=0
ALL_ASSERTIONS_PASSED
```

结果非常整齐：第 1 步重复检出 `main` 立即报 `exit=128`（`fatal: 'main' is already used by worktree at '.../main-repo'`）。第 2 步证实子工作区的 `.git` 确实是一个文件（`wt_git_is_file=yes`），内容写着 `gitdir: D:/.../main-repo/.git/worktrees/wt-feat-a`；`git rev-parse --git-common-dir` 与主仓库的公共 `.git` 目录完全一致（`main_repo_common_equals_worktree_common=yes`）——这就是 worktree 不重复下载和存储 Git 对象的原因。在子工作区提交的 commit 回到主仓库立刻能用 `git cat-file -t` 读到（`commit` 类型存在），无需任何网络同步。第 3 步 `--detach` 挂出的工作区 `branch_name=[]`（空字符串）而 HEAD 精确等于指定提交哈希，非常适合给 CI 或本地开多个并行编译目录跑不同 commit 测试而不占用分支名。第 4 步生命周期对照最实用：`lock` 之后即使手动 `rm -rf` 删掉整个目录，`prune` 后条目依然保留（`still_listed_after_prune=1`）；执行 `unlock` 再 `prune` 后 Git 才打印 `Removing worktrees/wt-feat-a: gitdir file points to non-existent location` 并清除记录，之后 porcelain 列表只剩主仓库和 `wt-detached` 两条；最后 `git worktree remove` 把 `wt-detached` 干净移除（列表中匹配 `wt-detached` 的计数为 `0`）。

## 实战取舍：什么时候用这个方法，什么时候换

`worktree` 让你「一个仓库同时开几份不同分支的目录」，适合并行任务，但不是隔离一切配置的独立 clone。

- 主分支正在跑开发服务不方便停，临时切去修 hotfix 或给同事看另一个分支效果：开 worktree 挂另一个分支目录，原目录进程和未提交改动完全不动。
- CI 或本地需要并行编译多个 commit/分支（各自独立构建产物）：用 `git worktree add --detach` 挂分离头指针，跑完用 `git worktree remove` 清理，不占分支名也不互相锁分支。
- 两个目录想 checkout 同一个分支：`worktree add` 默认拒绝重复检出同一分支；确实需要两份相同分支代码（如分别部署两套环境）时用独立 `git clone` 更合适。
- 直接在资源管理器删了 worktree 目录留下残留记录：先 `git worktree prune` 清理（若加过 `lock` 先 `unlock`）；移动目录位置用 `git worktree move` / `repair` 而不是手动剪切。
