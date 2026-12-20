---
title: 'git reset 三种模式：--soft、--mixed、--hard 到底动了哪一层'
slug: git-reset-modes
summary: 'git reset 三模式区别在于是否动暂存区和工作区：用文件行数实测看清差异。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['git', 'git-workflow']
---

很多人分不清 `git reset --soft`、`--mixed`、`--hard` 的区别，背「软回退、混合回退、硬回退」背完下次还是忘。其实只要记住 Git 的三层结构——**HEAD（分支当前提交）、暂存区（Index）、工作区（磁盘文件）**，实测一遍数字就全明白了。

## 三层结构对照表

| 模式 | HEAD（分支指针） | 暂存区（Index） | 工作区（文件内容） | 适用场景 |
|---|---|---|---|---|
| `git reset --soft <目标>` | 移动 | **不动** | **不动** | 合并连续几个本地提交为一个，所有改动已处在待提交状态 |
| `git reset --mixed <目标>`（默认） | 移动 | 重置为目标 | **不动** | 想保留代码修改，但把之前的 `git add` 全部取消重新挑选 |
| `git reset --hard <目标>` | 移动 | 重置为目标 | **重置为目标** | 彻底放弃某个提交之后的所有改动（**未提交内容会丢**） |

## 本机实测：用文件行数看三层变化

我们在测试仓库准备一个跟踪文件 `r.txt`：

1. 第一次提交写入 1 行（`base commit`）；
2. 第二次提交追加到 2 行（`second commit`）；
3. 再往暂存区放第 3 行（已 `git add`），再往工作区追加第 4 行（**未** `git add`）。

此时 HEAD 里 2 行、暂存区 3 行、工作区 4 行。分别执行 `--soft` 和 `--mixed` 回退一个提交，实测输出如下：

```bash
git show HEAD:r.txt | wc -l   # 查看 HEAD 中的行数
git show :r.txt | wc -l       # 查看暂存区中的行数
wc -l < r.txt                 # 查看工作区中的行数
```

```text
before:      HEAD=2 INDEX=3 WT=4 msg=second commit
after --soft: HEAD=1 INDEX=3 WT=4 msg=base commit
after --mixed: HEAD=1 INDEX=1 WT=5 msg=base commit
```

（第二次测量前我们把状态整理后重新加了一行暂存内容，所以 `--mixed` 测量时工作区是 5 行。）

读这组数字就能看懂一切：

- **`--soft`**：HEAD 从 `second commit` 退回 `base commit`（行数从 2 变 1），但 `INDEX` 仍是 3、`WT` 仍是 4——**后加的 2 行全都进了暂存区**，你紧接着敲 `git commit` 就能把合并后的改动一次性提交。
- **`--mixed`**：HEAD 退回了 1 行，`INDEX` 也跟着退回成和 HEAD 一样的 1 行，而工作区 `WT` 一行没动——**多出来的内容从暂存区退回了工作区**。

## 安全提醒

- **`--hard` 的代价**：上面两组例子里工作区一直没被碰；如果换成 `git reset --hard HEAD~1`，工作区那几行没提交的新内容会立刻被抹掉。万一执行完后悔了，**已经 `git add` 过的**内容有时还能在 `git fsck --lost-found` 的悬空 blob 里找到，**从没 `add` 过的**内容 Git 完全没有备份。所以放弃改动前，如果不确定以后还要不要，先用 `git stash -u` 存一份底更稳妥。
- **回退已推送的提交**：`reset` 改写了公共分支历史，团队协作分支上更推荐用 `git revert <commit>` 生成一个反向新提交，而不是 reset 后强推。
