---
title: 'git reset 三种模式：--soft、--mixed、--hard 到底动了哪一层'
slug: git-reset-modes
summary: 'git reset 三模式区别在于是否动暂存区和工作区：用文件行数实测看清差异。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['git', 'git-workflow']
---

很多人分不清 `git reset --soft`、`--mixed`、`--hard` 的区别，背「软回退、混合回退、硬回退」背完下次还是忘。其实只要记住 Git 的三层结构——**HEAD（分支当前提交）、暂存区（Index）、工作区（磁盘文件）**，实测一遍数字就全明白了。

## 三层结构对照表

| 模式 | HEAD（分支指针） | 暂存区（Index） | 工作区（文件内容） | 适用场景 |
|---|---|---|---|---|
| `git reset --soft <目标>` | 移动 | **不动** | **不动** | 合并连续几个本地提交为一个，所有改动已处在待提交状态 |
| `git reset --mixed <目标>`（默认） | 移动 | 重置为目标 | **不动** | 想保留代码修改，但把之前的 `git add` 全部取消重新挑选 |
| `git reset --hard <目标>` | 移动 | 重置为目标 | **重置为目标** | 彻底放弃某个提交之后的所有改动（**未提交内容会丢**） |

## 实测记录：用三层行数对比 reset 模式差异

为了直观看到三种模式各自改了哪一层，我们在 `r.txt` 里准备了「HEAD 有 2 行、暂存区（INDEX）有 3 行、工作区（WORKTREE）有 4 行」的初始状态，分别执行 `--soft` 和 `--mixed` 回退一个提交，统计每一层 `r.txt` 的行数。

```powershell
./measure-reset.ps1
```

```text
before reset       HEAD=2  INDEX=3  WORKTREE=4
after --soft       HEAD=1  INDEX=3  WORKTREE=4
after --mixed      HEAD=1  INDEX=1  WORKTREE=4
```

```text
# 行数 = 该层 r.txt 中的文本行数
```

![git reset 三种模式：--soft、--mixed、--hard 到底动了哪一层 终端实测输出截图](/images/git-reset-modes-output.png)

三行数字放在一起，规律非常清楚：

- **初始状态**：`HEAD=2 INDEX=3 WORKTREE=4`，后加的改动一部分在暂存区、一部分只在工作区；
- **`--soft` 回退**：HEAD 退回 1 行（`HEAD=1`），而 `INDEX=3`、`WORKTREE=4` 原封不动——后提交的改动全部进了暂存区，紧接着敲一次 `git commit` 就能把它们合成一笔提交；
- **`--mixed` 回退**：HEAD 退回 1 行，暂存区也被重置回与 HEAD 相同的 1 行（`INDEX=1`），只有工作区文件内容没动。

如果换作 `--hard`，三层会全部变成和 HEAD 一致的 1 行，工作区多出来的两行**立即消失**。区分记忆的方法很简单：soft 只动分支指针，mixed 多动一层暂存区，hard 连你的工作区文件一起覆盖。

## 安全提醒

- **`--hard` 的代价**：上面两组例子里工作区一直没被碰；如果换成 `git reset --hard HEAD~1`，工作区那几行没提交的新内容会立刻被抹掉。万一执行完后悔了，**已经 `git add` 过的**内容有时还能在 `git fsck --lost-found` 的悬空 blob 里找到，**从没 `add` 过的**内容 Git 完全没有备份。所以放弃改动前，如果不确定以后还要不要，先用 `git stash -u` 存一份底更稳妥。
- **回退已推送的提交**：`reset` 改写了公共分支历史，团队协作分支上更推荐用 `git revert <commit>` 生成一个反向新提交，而不是 reset 后强推。

## 常见报错与排查对照

正文用行数讲了 `--soft` 和 `--mixed` 的区别，下面补充三层内容标签、`--hard` 边界与「路径限定 reset」在真实使用中的误区对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 --mixed 回退「新增了文件」的提交后，新文件变成 ?? 未跟踪状态，以为文件丢了 | --mixed 把索引（暂存区）退回目标提交——目标提交里还没有这个新文件，所以暂存区移除了它的条目；但 --mixed 不动工作区，磁盘上的新文件还在，因此显示为未跟踪 ?? | 文件内容一点没丢，需要时重新 git add 即可；若想连工作区新文件也一并保留成「已暂存新增」状态，应该用 --soft |
| 执行 git reset --hard 后，发现 untracked-note.txt 之类的未跟踪文件还在，怀疑 reset 没生效 | reset --hard 只重置「Git 已跟踪内容」的三层结构（HEAD、索引、已跟踪文件工作区版本），它从不动未跟踪文件和 .gitignore 忽略的文件 | 这是 Git 刻意的安全保护（所以上方实测 --hard 后 untracked-note.txt 仍然保留）；想清理未跟踪文件要用 git clean，且同样先 -n 预览 |
| 执行 git reset HEAD~1 -- 某文件 后 git log 看分支指针根本没动，以为命令坏了 | 一旦在 git reset 后面跟了 `-- <路径>`，它就是「路径限定 reset」：不移动分支指针 HEAD，只把指定路径在暂存区（索引）里的版本重置成指定提交的版本（隐含 --mixed 语义） | 利用这一点做精确回滚某个文件到暂存区或取消暂存；如果目的是把分支整体回退到上一笔提交，不要加 `-- 路径` 参数 |
| 在非仓库根目录的子目录里跑 git reset --hard 后文件恢复不符合预期，或路径参数找不到 | git reset 后跟路径参数时，路径是相对「当前所在子目录」解析的；而不带路径的 reset --hard 则是整棵工作树都重置（不受当前子目录位置限制） | 执行前先 git rev-parse --show-toplevel 确认仓库根路径；路径参数建议统一在仓库根目录用相对根目录的路径或显式 cd 过去再执行 |
| reset 之后后悔了想找回原提交，试 git checkout 旧分支名发现 HEAD 游离或分支指针没回来 | reset --hard 移动的是分支指针本身，普通 checkout 分支名只会切到该分支当前（已被回退）的位置 | 用 `git reflog` 找 reset 前的提交 SHA（或直接用 `ORIG_HEAD`，Git 在 reset 时会把移动前的 HEAD 存到 ORIG_HEAD 里，如 `git reset --hard ORIG_HEAD` 立即撤回上一次 reset 指针移动） |

## 进阶实战：同一三层脏状态克隆三份对比三模式（含 `--hard` 实测）与路径限定 reset

为了做到严格同起点对比，脚本先在一个模板仓库里提交 `v1` 和 `v2`（`v2` 修改 `f.txt` 并新增 `added.txt`），再克隆出三份独立副本并给每份制造完全相同的三层状态：暂存区改过 `f.txt`、工作区又改了一次 `f.txt`、外加一个未跟踪文件 `untracked-note.txt`。随后三份分别执行 `--soft`、`--mixed`、`--hard` 回退到 `v1`，直接打印三层各自的真实文件内容而不仅是行数，最后测试路径限定 reset 是否移动分支指针。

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

git init -q -b main template-repo
cd template-repo
git config --local commit.gpgsign false
printf 'line-v1\n' > f.txt
git add f.txt
git commit -q -m "v1 base"
echo "v2 line" > added.txt
git add added.txt
printf 'line-v2-committed\n' > f.txt
git commit -q -am "v2 commit to undo"
cd ..

make_dirty_state() {
  local dir=$1
  git clone -q template-repo "$dir"
  cd "$dir"
  git config --local commit.gpgsign false
  printf 'line-staged-edit\n' > f.txt
  git add f.txt
  printf 'line-worktree-edit\n' > f.txt
  echo "never tracked" > untracked-note.txt
  cd ..
}

for mode in soft mixed hard; do
  make_dirty_state "repo-$mode"
  cd "repo-$mode"
  BEFORE_HEAD=$(git rev-parse HEAD)
  git reset -q "--$mode" HEAD~1
  AFTER_HEAD=$(git rev-parse HEAD)
  HEAD_CONTENT=$(git show HEAD:f.txt | tr -d '\n')
  INDEX_CONTENT=$(git show :f.txt | tr -d '\n')
  WORK_CONTENT=$(cat f.txt | tr -d '\n')
  HAS_ADDED_COMMITTED_FILE=$(test -f added.txt && echo yes || echo no)
  UNTRACKED_KEPT=$(test -f untracked-note.txt && echo yes || echo no)
  echo "mode=--$mode"
  echo "  HEAD_is_v1=$([ "$(git rev-parse HEAD)" != "$BEFORE_HEAD" ] && echo moved_back || echo same) f_HEAD=[$HEAD_CONTENT] f_INDEX=[$INDEX_CONTENT] f_WORKTREE=[$WORK_CONTENT]"
  echo "  added.txt_kept=$HAS_ADDED_COMMITTED_FILE untracked_kept=$UNTRACKED_KEPT"
  git status --short | sed 's/^/  status: [/; s/$/]/'
  echo "$BEFORE_HEAD" > /dev/null
  cd ..
done

echo "== 路径限定 reset（git reset <commit> -- <file>）不会移动分支指针！ =="
git clone -q template-repo repo-pathscope
cd repo-pathscope
git config --local commit.gpgsign false
HEAD_BEFORE_PATH_RESET=$(git rev-parse HEAD)
git reset -q HEAD~1 -- f.txt
HEAD_AFTER_PATH_RESET=$(git rev-parse HEAD)
STAGED_FILE=$(git diff --cached --name-only | tr '
' ',')
echo "path_scoped_reset branch_HEAD_moved=$([ "$HEAD_BEFORE_PATH_RESET" != "$HEAD_AFTER_PATH_RESET" ] && echo yes || echo no) staged_files=[$STAGED_FILE] worktree_f_unchanged=$(cat f.txt | tr -d '
')"
[ "$HEAD_BEFORE_PATH_RESET" = "$HEAD_AFTER_PATH_RESET" ]
echo "ALL_ASSERTIONS_PASSED"
```

在干净的临时沙盒环境（git 2.45.2.windows.1（Git Bash 本地克隆出三份完全相同的脏状态仓库逐一对比））中跑完这段脚本后返回码为 0，控制台输出逐行如下：

```text
mode=--soft
  HEAD_is_v1=moved_back f_HEAD=[line-v1] f_INDEX=[line-staged-edit] f_WORKTREE=[line-worktree-edit]
  added.txt_kept=yes untracked_kept=yes
  status: [A  added.txt]
  status: [MM f.txt]
  status: [?? untracked-note.txt]
mode=--mixed
  HEAD_is_v1=moved_back f_HEAD=[line-v1] f_INDEX=[line-v1] f_WORKTREE=[line-worktree-edit]
  added.txt_kept=yes untracked_kept=yes
  status: [ M f.txt]
  status: [?? added.txt]
  status: [?? untracked-note.txt]
mode=--hard
  HEAD_is_v1=moved_back f_HEAD=[line-v1] f_INDEX=[line-v1] f_WORKTREE=[line-v1]
  added.txt_kept=no untracked_kept=yes
  status: [?? untracked-note.txt]
== 路径限定 reset（git reset <commit> -- <file>）不会移动分支指针！ ==
path_scoped_reset branch_HEAD_moved=no staged_files=[f.txt,] worktree_f_unchanged=line-v2-committed
ALL_ASSERTIONS_PASSED
```

把同一文件 `f.txt` 的三层内容直接打印出来，三模式差异没有任何模糊空间：`--soft` 时 HEAD 是 `line-v1`，但索引仍是 `line-staged-edit`、工作区仍是 `line-worktree-edit`，而且 `status` 里 `added.txt` 是 `A `（已暂存新增）、`f.txt` 是 `MM`（暂存与工作区相对各自基准都有改动）；`--mixed` 时索引退回 `line-v1` 与 HEAD 一致，工作区保留 `line-worktree-edit`（状态变成 ` M f.txt`），最直观的是 `added.txt` 从已暂存新增变成了 `?? added.txt`（文件还在磁盘上但不在暂存区了）；`--hard` 时三层全部变成 `line-v1`，`added.txt` 直接从磁盘消失（`added.txt_kept=no`），唯独未跟踪的 `untracked-note.txt` 完整保留（`untracked_kept=yes`，状态只剩一行 `?? untracked-note.txt`）。最后路径限定 reset 的结果也验证了：`git reset HEAD~1 -- f.txt` 执行前后 `branch_HEAD_moved=no`（分支指针一步没动），但 `f.txt` 已进入暂存修改列表（`staged_files=[f.txt,]`），而磁盘工作区的 `f.txt` 内容仍然是原来的 `line-v2-committed` 未被改动。

## 落地使用建议：选对场景用对工具

三种 reset 模式的选择，核心就一句话：「你接下来是想直接 commit、重新挑选 add，还是彻底丢弃」？

- 把连续 3 个本地 wip 提交合并成一个干净提交：`reset --soft HEAD~3` 让所有改动留在暂存区，接着一次 `commit` 就完成合并，最干净快捷。
- 撤销最近一次 commit 但想重新整理暂存哪些文件：`reset --mixed`（或直接用 `git restore --staged`）保留工作区代码，只重置暂存区与 HEAD。
- 只想把某一个文件的暂存改动撤出、不碰其他文件也不动分支指针：优先用 `git restore --staged <文件>`，语义比 `reset HEAD -- 文件` 直观明确。
- 已推送的公共分支想撤销改动：不要用 `reset` 移动远端指针，改用 `git revert` 生成反向新提交；本地 `--hard` 前若犹豫先 `git stash -u` 或记一下原 SHA。
