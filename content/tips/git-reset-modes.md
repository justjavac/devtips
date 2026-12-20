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
