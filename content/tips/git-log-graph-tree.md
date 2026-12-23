---
title: 'git log --graph：在终端画出分支分叉与合并的 ASCII 拓扑图'
slug: git-log-graph-tree
summary: 'git log --graph --oneline --decorate --all 一张图看清分支从哪分叉在哪合并。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
updatedAt: 2026-12-23
tags: ['git', 'git-workflow']
---
多人在同一个仓库里开分支开发时，只看 `git log --oneline` 的一条直线列表，根本分不清哪几笔提交属于哪个分支、谁和谁在哪合并的。加上 `--graph` 参数，Git 会用 ASCII 字符直接在终端里画出**分支分叉与汇合的拓扑图**，不需要打开任何图形客户端（GitKraken、Git GUI 或网页）就能看懂分支走向。

## 最常用的组合命令

```bash
# 最经典的一组四件套：画分支图 + 单行精简 + 显示分支/tag 指针 + 包含所有分支
git log --graph --oneline --decorate --all
```

也可以写参数短横线组合（Git 支持把短参数连写，这里用的是长参数好认）或加条数限制避免图太长：`git log --graph --oneline -15`。

## 本机实测：两个分支并行开发后 `--no-ff` 合并的场景

我们在临时仓库里构造了一个典型的分支结构：

1. 主干 `main` 先有一笔初始提交；
2. 从初始提交拉出分支 `feature-ui`，在上面提交了 2 笔 UI 改动；
3. 与此同时，主干 `main` 上自己也往前走了 1 笔 API 改动；
4. 最后把 `feature-ui` 用 `git merge --no-ff`（保留合并提交的方式）合回 `main`。

执行 `git log --graph --oneline --decorate --all`，本机真实输出如下图：

```bash
git log --graph --oneline --decorate --all
```

```text
*   ea9a68f (HEAD -> main) merge: combine feature-ui into main
|\  
| * 5433bbe (feature-ui) feat(ui): refine color
| * 85f76b8 feat(ui): add button style
* | 48cb1bb feat(api): add endpoint
|/  
* 47d6b50 chore: initial commit
```

![git log --graph：在终端画出分支分叉与合并的 ASCII 拓扑图 终端实测输出截图](/images/git-log-graph-tree-output.png)

## 逐行读懂这张 ASCII 分支图

从顶上往下看（最新提交在最上面），对照输出里的每一行符号：

- **第一行 `* ... (HEAD -> main) merge: ...`**：星号 `*` 代表一笔提交，这行旁边标了 `(HEAD -> main)` 说明当前 `main` 分支指针正指在这次合并提交上；
- **第二行 `|\`（反斜杠分叉）**：从主干分出去了一条线——这正是 `feature-ui` 分支拉出去的地方；
- **第三、四行 `| * ...`（右边那条竖线上的星号）**：属于 `feature-ui` 分支的 2 笔提交，其中最新那笔右边标了 `(feature-ui)` 分支标签，清楚显示 `feature-ui` 还停在这个位置；
- **第五行 `* | ...`（左边主干上的星号）**：`main` 主干在分叉期间自己独立提交的 `feat(api): add endpoint`，它在图里位于左侧主干线上、跟右边 `feature-ui` 的提交平行；
- **倒数第二行 `|/`（斜杠汇合）**：两条平行线重新汇合到同一个节点——对应那次合并动作；
- **最后一行 `* ... chore: initial commit`**：所有分支共同的分叉起点（base 祖先提交）。

如果你把命令里的 `--all` 去掉只看当前分支历史，`git log --graph` 仍然会把**合并进来的分支祖先**画出来，但 `--all` 额外的好处是**把那些还没合并的分支也一起画出来**，看全仓库谁在哪一眼看清。

## 几个提升可读性的参数搭配

- **只看最近 N 条不刷屏**：`git log --graph --oneline --all -20`（只画最近 20 笔涉及的分支节点）；
- **显示每个提交的作者和相对时间**：加 `--format="%h %an %ar %s"`，例如 `git log --graph --format="%h %an %ar %s" --all`（注意这时行首还是会有 `*` 图形符号）；
- **只想看主线不看合并细节分支拓扑（化直视图）**：加 `--first-parent`（`git log --first-parent --oneline main`）——这是维护者看发版历史特别喜欢的参数，只列主干第一父线合并记录，忽略每个特性分支内部细碎的 commit 步骤，看版本演进非常清爽；
- **过滤特定时间/作者的分支变更**：`git log --graph --oneline --all --author="Lin"` 或加 `--since="3 days ago"`。

把这条命令设成 Git 短别名能省很多敲字：`git config --global alias.lg "log --graph --oneline --decorate --all"`，以后在任何仓库敲 `git lg` 直接出拓扑图（全局 alias 写好后跨终端通用）。

## 常见报错与排查对照

分支图本身能画出来，大家看懵的地方通常在「线交叉读不懂」「只想看主干却被特性分支细节刷屏」「图里全是 40 位哈希或说明太长换行乱套」：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 分支多的时候 git log --graph 线条弯来弯去连成一片，根本看不出哪个分支合进哪个 | 拓扑图忠实展示了真实 DAG（有向无环图），如果分支长期不 rebase、互相跨分支乱 merge 且合完不删分支，图自然会变成蜘蛛网；另外 --all 会把所有远程跟踪分支（origin/xxx）也画进来 | 日常聚焦当前分支加 HEAD 而不是 --all；只关心主干发布脉络时加 --first-parent 把合并进来的侧支内部提交折叠掉（下方实测提交数从 7 降到 4） |
| 执行 git log --graph --oneline 后提示符卡住不动（进入了 less 分页器），以为命令死机了 | git log 默认把输出交给分页器 less（当行数超过一屏时）：按键 j/k 或上下箭头滚动，按 q 退出 | 只想在终端直接看完整图不进入分页器加 --no-pager（git --no-pager log --graph ...）；在 less 里按 / 输入关键词回车可以搜索跳到对应提交 |
| 想把自定义作者、相对时间和分支指针塞进图里，或者把短哈希写进脚本解析 | 含 ANSI 颜色或 --graph 竖线前缀的行不适合直接 cut/awk 当机器数据解析（图线条本身会混进字段） | 脚本解析数据时去掉 --graph（用 git rev-list / git log --format 拿纯哈希列表），画图只给人看；自定义格式用 --format='%h %ad %an %d %s' --date=short（%d 是引用装饰位置） |
| 用 --all 时图里把已删除的远程分支 origin/feature-x 也画出来了，明明本地分支已经删了 | git branch -d 只删本地分支引用，不会自动删除远程仓库分支，也不会清理你本地缓存的 remote-tracking 引用（refs/remotes/origin/*） | 先执行 git fetch --prune（或 git remote prune origin）清理远端已不存在的分支跟踪引用，再跑 git log --graph --all |
| 合并提交在图里显示 * 但没连出两条线（以为没合进来分支，实际是默认历史简化剪掉了侧支） | 默认 git log 对合并提交做的是完整遍历；如果你加了 --first-parent 或某些路径过滤（git log -- path）会做历史简化（history simplification），把不影响该路径的父分支线剪掉 | 画拓扑图时尽量不在同一条命令里混入窄路径过滤（如 -- src/foo.js 加 --graph 只会显示触及该文件的历史线，分支拓扑会残缺）；想看完整图就去掉路径参数或加 --full-history |

## 进阶实战：双分支合入拓扑、`--first-parent` 主干降噪与装饰节点简图

下面脚本构造了一个比正文稍复杂的图：`main` 主干上有 `v1.0` 标签和一笔主线工作提交，侧支 `hotfix-b`（1 笔提交）和 `dev`（2 笔提交）先后以 `--no-ff` 合入 `main` 并打上 `v2.0` 标签。依次打印完整 ASCII 拓扑图、`--first-parent` 主干视图以及 `--simplify-by-decoration` 简图，并对比三者的提交数差异。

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
export LC_ALL=C
WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"
git init -q -b main repo
cd repo
git config --local commit.gpgsign false

echo base > base.txt
git add base.txt
git commit -q -m "chore: base commit"
git tag v1.0
git branch hotfix-b

git switch -q -c dev
echo d1 > d1.txt
git add d1.txt
git commit -q -m "feat(dev): commit D1"
echo d2 > d2.txt
git add d2.txt
git commit -q -m "feat(dev): commit D2"

git switch -q hotfix-b
echo h1 > hotfix.txt
git add hotfix.txt
git commit -q -m "fix(hotfix): H1 urgent fix"

git switch -q main
echo m1 > main-api.txt
git add main-api.txt
git commit -q -m "feat(api): mainline work"
git merge -q --no-ff hotfix-b -m "merge: hotfix-b into main"
git merge -q --no-ff dev -m "merge: dev into main"
git tag v2.0

echo "== 1. 完整拓扑 ASCII 分支图 =="
git log --graph --oneline --decorate --all

echo "== 2. 完整历史提交数 vs --first-parent 主干视图提交数 =="
ALL_CNT=$(git rev-list --count HEAD)
FP_CNT=$(git rev-list --count --first-parent HEAD)
echo "full_ancestry_count=$ALL_CNT first_parent_count=$FP_CNT"
git log --first-parent --format='  [mainline] %s'

echo "== 3. --simplify-by-decoration：只显示带标签/分支引用的关键节点 =="
git log --graph --oneline --simplify-by-decoration --all | head -10

[ "$FP_CNT" -lt "$ALL_CNT" ]
FIRST_SUBJECTS=$(git log --first-parent --format='%s')
echo "$FIRST_SUBJECTS" | grep -q "merge: dev into main"
if echo "$FIRST_SUBJECTS" | grep -q "commit D1"; then
  echo "unexpected side commit in first-parent" >&2
  exit 1
fi
echo "side_commits_excluded_from_first_parent=True"
echo "ALL_ASSERTIONS_PASSED"
```

下面是在 git 2.45.2.windows.1（Git Bash 本地仓库：2 个特性分支 --no-ff 合入主干的拓扑图） 环境实测执行这段脚本后的真实输出（进程正常结束，退出码 0）：

```text
== 1. 完整拓扑 ASCII 分支图 ==
*   baa5a76 (HEAD -> main, tag: v2.0) merge: dev into main
|\  
| * 029e3c2 (dev) feat(dev): commit D2
| * d5ca8c7 feat(dev): commit D1
* |   27d7b54 merge: hotfix-b into main
|\ \  
| * | 53b22b2 (hotfix-b) fix(hotfix): H1 urgent fix
| |/  
* / 6cd77b2 feat(api): mainline work
|/  
* b71d29d (tag: v1.0) chore: base commit
== 2. 完整历史提交数 vs --first-parent 主干视图提交数 ==
full_ancestry_count=7 first_parent_count=4
  [mainline] merge: dev into main
  [mainline] merge: hotfix-b into main
  [mainline] feat(api): mainline work
  [mainline] chore: base commit
== 3. --simplify-by-decoration：只显示带标签/分支引用的关键节点 ==
*   baa5a76 merge: dev into main
|\  
| * 029e3c2 feat(dev): commit D2
* | 53b22b2 fix(hotfix): H1 urgent fix
|/  
* b71d29d chore: base commit
side_commits_excluded_from_first_parent=True
ALL_ASSERTIONS_PASSED
```

第 1 步 ASCII 图非常标准：`v2.0` 合并 `dev` 在最上方形成一条 `|\` 分叉线，`dev` 的 `D2`、`D1` 两笔侧支提交挂在左侧 `| *` 下；往下嵌套着 `merge: hotfix-b into main` 的第二处分叉 `|\ \`（竖线交叉处 `|/ ` 表示侧支历史在此并入主干），底部交汇于带 `tag: v1.0` 的初始提交。第 2 步 `--first-parent` 数字对比很直观：完整祖先历史共 `7` 笔提交（含 D1、D2、H1），而 `--first-parent` 只有 `4` 笔，打印出的 4 条 `[mainline]` 全部是主干上的合并提交和主线提交（`merge: dev into main`、`merge: hotfix-b into main`、`feat(api): mainline work`、`chore: base commit`），侧支内部的 `commit D1`、`commit D2` 完全没出现——发布复盘、写 CHANGELOG 时给 `git log` 加 `--first-parent` 可以只看每个版本合入了哪些 PR 而不陷入 PR 内部的零碎 wip 提交。第 3 步 `--simplify-by-decoration` 保留了 4 个节点（`v2.0`/main、`dev` 分支头 D2、`hotfix-b` 分支头 H1、`v1.0`），注意它**保留了分支尖端提交 D2 和 H1**，因为它们身上带着 `dev` 和 `hotfix-b` 分支引用（decoration），只省略了没有任何分支/tag 指向的中间提交。

## 实战取舍：什么时候用这个方法，什么时候换

ASCII 分支图是给人快速建立拓扑直觉的，分支一多它也会变乱，按目的选对视图比死记参数重要。

- 排查「我的分支从哪分叉、合进了哪几个分支」：用 `git log --graph --oneline --decorate` 聚焦当前分支拓扑（别急着加 `--all` 把远程跟踪分支全画进来）。
- 写月度/版本发布总结，只想看合入了哪些特性而不想陷入特性内部 wip 提交：加 `--first-parent` 只看主干合并线，配合 `--merges` 只列合并提交更清爽。
- 写脚本解析历史或统计提交数：去掉 `--graph`（图线条符会混进文本列），用 `git log --format` 或 `git rev-list` 输出纯数据字段再处理。
- 图里远程分支引用杂乱（已删分支还显示）：先跑 `git fetch --prune` 清理失效的远端跟踪引用，再重新画图，比肉眼忽略乱线省心。
