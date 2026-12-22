---
title: 'git log --graph：在终端画出分支分叉与合并的 ASCII 拓扑图'
slug: git-log-graph-tree
summary: 'git log --graph --oneline --decorate --all 一张图看清分支从哪分叉在哪合并。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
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
