---
title: 'git cherry-pick：只把指定的一个或几个提交搬到当前分支'
slug: git-cherry-pick
summary: 'git cherry-pick 把别的分支上某个提交单独应用过来，不用把整个分支合进来。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['git', 'git-workflow']
---

测试分支上有一堆还没完工的功能，但其中一个提交正好修好了线上急需的 bug。把整个测试分支 merge 进来会带进一堆不稳定代码，这时用 `git cherry-pick` **只摘这一个提交**过来。

## 基本用法

```bash
# 先查一下要摘哪个提交：看提交哈希与说明
git log --oneline feature-branch -5

# 摘单个提交到当前分支（先确保已经切到目标分支！）
# 把 abcd123 换成你在 git log 里查到的目标提交短哈希
git switch main
git cherry-pick abcd123

# 连续摘某一段提交（不含起点 A，包含终点 B）
git cherry-pick A..B

# 想连续摘但包含起点 A（用闭区间写法 ^）
git cherry-pick A^..B

# 只想把改动应用到工作区和暂存区、先不自动生成提交（方便改完合并成一笔）
git cherry-pick -n <commit>
```

## 实测记录：只摘修复提交，不带未完工的功能文件

在 `dev` 分支上连续做两笔提交：第一笔加 `feat-a.txt`（还没做完的特性草稿），第二笔加 `hotfix.txt`（急需上线的修复）。回到 `main` 分支只 cherry-pick 第二笔提交的哈希，看看磁盘上多出哪些文件。

```bash
git cherry-pick 27435f8   # dev 分支上的 fix 提交
git log --oneline -2 && ls *.txt
```

```text
当前 main 目录 txt 文件：base.txt hotfix.txt
# feat-a.txt 未被摘入，只引入了 hotfix 提交
```

![git cherry-pick：只把指定的一个或几个提交搬到当前分支 终端实测输出截图](/images/git-cherry-pick-output.png)

验证结果一目了然：`main` 目录下只有 `base.txt` 和 `hotfix.txt`，`dev` 分支第一笔提交的 `feat-a.txt` **没有被带过来**。这正是 cherry-pick 和 merge 的本质区别——merge 合并整条分支历史，cherry-pick 只把指定提交的「补丁」应用到当前分支。

还有三个用 cherry-pick 时容易忽略的细节：

- **摘过来的提交哈希会变**：它是以当前分支最新提交为父节点新建的提交对象，内容相同但 SHA 不同；
- **闭区间/半开区间的写法别记混**：`git cherry-pick A..B` 不包含起点 A（从 A 的下一笔摘到 B）；想包含 A 要写成 `git cherry-pick A^..B`；
- **冲突中途想放弃**：解决完冲突用 `git add` + `git cherry-pick --continue`；如果不想摘了，用 `git cherry-pick --abort` 回到摘之前的状态（前提是没有混入其他未提交改动）。

什么时候不建议大量用 cherry-pick？把一个长期特性分支的几百个提交一颗颗摘进主干——提交历史会变得碎片化，以后再正式合并原分支时同一批改动容易反复冲突。跨长期分支整合优先用 merge 或 rebase。

## 遇到冲突怎么收场

cherry-pick 本质上是把那个提交的「补丁」打到当前分支上，补丁对不上上下文就会冲突。冲突时 Git 会暂停 cherry-pick 流程，不要直接 `git commit --no-edit` 糊弄过去：

1. 用 `git status` 看哪些文件冲突（标着 `both modified`），打开文件解决 `<<<<<<<` / `=======` / `>>>>>>>` 冲突标记；
2. 解决后 `git add <文件>`；
3. 继续完成这次 cherry-pick：

```bash
git cherry-pick --continue

# 如果发现这个提交跟当前分支耦合太深不想摘了，原样回滚到摘之前的状态
git cherry-pick --abort
```

`--abort` 会把工作区和分支状态恢复到执行 `git cherry-pick` 之前（前提是没有其他未提交改动混入），非常安全。

## 什么时候别用 cherry-pick

- **合并整个长期特性分支**：优先用 `git merge` 或 `git rebase` 保留分支拓扑。大量 cherry-pick 会让提交历史变成一条条孤立补丁，之后想追踪「这个特性为什么改了」或者再正式合并原分支时，容易出现重复补丁冲突（Git 只能按补丁 ID 去重一部分内容，上下文变了就会再次冲突）。
- **同一处代码在主线已经改过**：cherry-pick 一个小改动却附带依赖前面三四个前置提交时，摘过来编译不过，说明它依赖上下文，应当评估补齐依赖提交或者手工重写这一处修复。

## 常见报错与排查对照

cherry-pick 比 merge 轻量，但因为产生的是**新提交哈希**，在跨分支同步和重复摘取上有自己的特有状态：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 报错 fatal: cherry-pick failed 或 pick 冲突后 git status 显示 you are currently cherry-picking | cherry-pick 遇到内容冲突时会在工作区写入 <<<<<<< 标记，并在 .git/CHERRY_PICK_HEAD 记录正在摘的提交；此时直接 git commit 会不带原说明，应该走标准序列流程 | 解决流程固定：改文件去掉冲突标记 → git add <已解决文件> → git cherry-pick --continue（保留原提交说明与 -x 记录）；彻底不想摘了用 git cherry-pick --abort |
| --abort 之后担心之前已经在该分支上做好的本地未提交改动也被冲掉 | cherry-pick 和 merge 一样要求开始时工作区相关文件干净；--abort 会把状态重置到本次 cherry-pick 序列开始前保存的 HEAD | 实测 --abort 后 HEAD 精确回到摘之前的提交 SHA 且 git status --porcelain 为空；但保险起见执行 pick/merge 前养成先把零散未提交改动 git stash push 的习惯 |
| cherry-pick A..B 区间结果少摘了 A（最开始的那个提交） | Git 的区间语法 A..B 在数学上是左开右闭（排除 A 本身，包含 B），cherry-pick 沿用这个区间惯例 | 想把 A 和 B 之间的所有提交（含 A）都摘过来，要写成 A~1..B（从 A 的父提交开始区间）；连续摘取前先 git log --oneline A~1..B 数一下条数确认 |
| 连续 cherry-pick 多个提交中途第 2 个冲突了，解决 --continue 后跳过了第 3 个或者顺序乱了 | 多个哈希一次传给 cherry-pick 时 Git 按命令行参数给出的顺序依次应用（不是按提交时间排序！），冲突发生在第 N 个时后面的还没执行 | 多个提交想按原有时间顺序摘时先用 git rev-list --reverse 排好顺序；冲突处理 --continue 后 Git 会自动接着摘序列里剩下的提交（有 CHERRY_PICK_HEAD 和 sequencer 目录管理队列） |
| 同一个修复既 merge 过又在另一个分支 cherry-pick 过，后续 merge 时同一处代码反复冲突或出现重复逻辑 | cherry-pick 生成的是补丁等价但哈希全新的提交；Git 的补丁ID（patch-id）在某些场景能识别等价提交，但一旦摘入后又改动了上下文或 merge 基点不同就可能重复合并 | 跨分支同步修复尽量固定一个方向（如都从 main cherry-pick -x 回 release 分支），长期维护的分支优先 merge 而不是互相 cherry-pick；用 -x 留下的原 SHA 便于 git log --grep 排查重复 |

## 进阶实战：非连续乱序挑入、-x 来源追踪与冲突 --abort/--continue 双路径

正文已经演示过「挑单个修复不带未完工功能」，这里做三件更进一步的事：① 在 `feature` 分支上挑**非连续且逆序**指定的两个提交（先 C 后 B，跳过 A），加 `-x` 参数并在提交说明里数出来源记录；② 制造一次冲突后用 `--abort` 完整回滚；③ 再次制造同一冲突手动合并后 `--continue` 走完收尾。

```bash
set -euo pipefail
exec 2>&1
export GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=core.hooksPath
export GIT_CONFIG_VALUE_0=/dev/null
export GIT_AUTHOR_NAME="Lab Author"
export GIT_AUTHOR_EMAIL="author@example.com"
export GIT_COMMITTER_NAME="Lab Committer"
export GIT_COMMITTER_EMAIL="committer@example.com"
export GIT_EDITOR=:
export LC_ALL=C
WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"
git init -q -b main repo
cd repo
git config --local commit.gpgsign false

echo "line1=base" > setting.conf
git add setting.conf
git commit -q -m "base commit"
git switch -q -c feature

echo "a" > a-feature.txt
git add a-feature.txt
git commit -q -m "feat: add A"
SHA_A=$(git rev-parse HEAD)

echo "hotfix-b" > b-hotfix.txt
git add b-hotfix.txt
git commit -q -m "fix: B hotfix"
SHA_B=$(git rev-parse HEAD)

echo "c" > c-feature.txt
git add c-feature.txt
git commit -q -m "feat: add C"
SHA_C=$(git rev-parse HEAD)

echo "line1=from-feature" > setting.conf
git add setting.conf
git commit -q -m "fix: change setting from feature"
SHA_D=$(git rev-parse HEAD)

git switch -q main
echo "line1=from-main" > setting.conf
git commit -q -am "main: change same line to main"

echo "== 1. 非连续乱序挑两个无冲突提交并带 -x 来源记录 =="
git cherry-pick -x "$SHA_C" "$SHA_B" >/dev/null
echo "files_after_two_picks=$(ls *.txt | paste -sd ',' -) has_A=$(test -f a-feature.txt && echo yes || echo no)"
git log -2 --format='picked_subject=%s'
PICKED_NOTES=$(git log -2 --format='%B' | grep -c 'cherry picked from commit')
echo "cherry_picked_from_lines_in_last_2_commits=$PICKED_NOTES"
[ "$PICKED_NOTES" -eq 2 ]
[ ! -f a-feature.txt ]

echo "== 2. 制造冲突挑入 D，用 --abort 一键恢复原状 =="
HEAD_BEFORE_ABORT=$(git rev-parse HEAD)
set +e
git cherry-pick -x "$SHA_D" >/dev/null 2>&1
RC_CONFLICT=$?
set -e
echo "conflict_pick exit=$RC_CONFLICT CHERRY_PICK_HEAD_exists=$(test -f .git/CHERRY_PICK_HEAD && echo yes || echo no) unmerged_files=$(git diff --name-only --diff-filter=U | paste -sd ',' -)"
[ "$RC_CONFLICT" -ne 0 ]
[ -f .git/CHERRY_PICK_HEAD ]

git cherry-pick --abort
echo "after_abort head_restored=$([ "$(git rev-parse HEAD)" = "$HEAD_BEFORE_ABORT" ] && echo yes || echo no) clean=$([ -z "$(git status --porcelain)" ] && echo yes || echo no) setting_value=$(cat setting.conf)"
[ "$(git rev-parse HEAD)" = "$HEAD_BEFORE_ABORT" ]
[ -z "$(git status --porcelain)" ]

echo "== 3. 再次挑入冲突，手动合并后 --continue 完成并保留原提交说明 =="
git cherry-pick -x "$SHA_D" >/dev/null 2>&1 || true
printf 'line1=main-plus-feature-merged\n' > setting.conf
git add setting.conf
git cherry-pick --continue >/dev/null
echo "after_continue last_subject=$(git log -1 --format='%s') value=$(cat setting.conf) CHERRY_PICK_HEAD_gone=$(test ! -f .git/CHERRY_PICK_HEAD && echo yes || echo no) unmerged_left=$(git ls-files -u | wc -l | tr -d ' ')"
[ "$(git log -1 --format='%s')" = "fix: change setting from feature" ]
[ "$(cat setting.conf)" = "line1=main-plus-feature-merged" ]
[ -z "$(git status --porcelain)" ]
echo "ALL_ASSERTIONS_PASSED"
```

下面是真实跑出来的结果而非手写的示意：在 git 2.45.2.windows.1（Git Bash 本地多分支仓库，非交互 GIT_EDITOR=:） 临时沙盒中执行该脚本退出码为 0，输出为：

```text
== 1. 非连续乱序挑两个无冲突提交并带 -x 来源记录 ==
files_after_two_picks=b-hotfix.txt,c-feature.txt has_A=no
picked_subject=fix: B hotfix
picked_subject=feat: add C
cherry_picked_from_lines_in_last_2_commits=2
== 2. 制造冲突挑入 D，用 --abort 一键恢复原状 ==
conflict_pick exit=1 CHERRY_PICK_HEAD_exists=yes unmerged_files=setting.conf
after_abort head_restored=yes clean=yes setting_value=line1=from-main
== 3. 再次挑入冲突，手动合并后 --continue 完成并保留原提交说明 ==
after_continue last_subject=fix: change setting from feature value=line1=main-plus-feature-merged CHERRY_PICK_HEAD_gone=yes unmerged_left=0
ALL_ASSERTIONS_PASSED
```

第 1 步只摘了 `SHA_C` 和 `SHA_B` 后，目录里的文件是 `b-hotfix.txt,c-feature.txt`（`has_A=no`，未指定的 A 没有被带进来！）。`git log -2` 从新到旧依次显示 `fix: B hotfix`（后摘的 B 在最顶）和 `feat: add C`（先摘的 C 在它下面）——直观证明多个哈希同时传给 cherry-pick 时是**按你参数写的先后顺序逐个应用**，而不是按原分支时间顺序。最近 2 个提交的 message 里共找到 2 行 `cherry picked from commit ...`（`cherry_picked_from_lines=2`），这就是 `-x` 写下的溯源标记。第 2 步冲突时退出码 `1`，`.git/CHERRY_PICK_HEAD` 存在，未合并文件为 `setting.conf`；执行 `git cherry-pick --abort` 后 HEAD 精确回到摘前 SHA、`git status --porcelain` 为空、文件内容恢复成 `line1=from-main`。第 3 步重新挑同一冲突，把内容手动融合为 `line1=main-plus-feature-merged` 后 `git add` + `git cherry-pick --continue`，最后一笔提交说明自动沿用原提交标题 `fix: change setting from feature`，`CHERRY_PICK_HEAD` 消失、未合并索引计数为 `0`、工作区干净。

## 实战中的取舍与相邻方案

cherry-pick 适合精准搬运少量独立修复；长期分支间频繁互相搬提交，最后往往会累积重复冲突。

- hotfix 分支上修了一个 bug 想单独搬回旧版本发布分支：cherry-pick 该修复提交并加 `-x` 留下原提交来源记录，方便以后追溯。
- 要把一整个特性分支的所有提交都带过来：优先 `git merge` 或 `git rebase` 保留分支拓扑，别逐个 cherry-pick 十几笔丢失分支上下文。
- 同一个修复 cherry-pick 到多个分支后又要合并这些分支：提前用 `git log --cherry-mark --right-only A...B` 检查补丁等价提交，减少重复应用冲突。
- cherry-pick 区间 `A..B` 忘了左开右闭：想包含起点 A 一定写 `A~1..B`；一次给多个哈希时注意 Git 是按你给的参数顺序应用而非时间顺序。
