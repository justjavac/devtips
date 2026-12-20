---
title: 'git reflog：找回被 reset 误删的提交与分支指针'
slug: git-reflog
summary: 'git reflog 记录 HEAD 每次移动历史，误 reset --hard 丢掉的提交可以从这里找回。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['git', 'git-workflow']
---

执行了 `git reset --hard HEAD~1` 把刚写好的提交回滚没了，或者误删了本地分支发现提交跟着不见了——先别慌，只要这些提交曾经在本地 HEAD 上出现过，`git reflog` 就能把它们找回来。

## reflog 是什么

`git log` 查看的是「提交之间的父子关系链」，而 `git reflog` 查看的是**本地 HEAD 指针的移动轨迹**：你每次 commit、checkout、reset、merge、rebase，Git 都会在本地的 reflog 日志里记下一行「指针从哪里移到了哪里」。它只存在于本地，不会推送到远程，默认保留 90 天（具体天数由 `gc.reflogExpire` 配置决定）。

## 找回误删提交的实测过程

在一个测试仓库中，我们故意制造「提交后立刻 reset 回退」的场景，再完整走一遍找回流程：

```bash
# 1. 查看最近的 HEAD 移动记录
git reflog -4 --date=short

# 2. 找到误删前那次提交的 SHA，直接让分支指回去
git reset --hard b2439b8
```

在本机（git 2.45.2）实测中，测试仓库 HEAD 原本在一个提交 `b2439b8`（提交说明 `feat: add v2 line`）上，执行 `git reset --hard HEAD~1` 后 `a.txt` 末尾那一行新内容立刻消失了：

```text
after reset HEAD=096f89b, last line=line2
096f89b HEAD@{2026-12-20}: reset: moving to HEAD~1
b2439b8 HEAD@{2026-12-20}: commit: feat: add v2 line
096f89b HEAD@{2026-12-20}: commit (amend): docs: complete a.txt content
25e13e7 HEAD@{2026-12-20}: commit (initial): initial commit
```

上面 `reflog` 输出里第一行清楚记录了这次破坏性操作：`reset: moving to HEAD~1`。紧接着的下一行 `b2439b8` 就是移动前的位置。对它执行 `git reset --hard b2439b8` 后，本机确认文件末尾的 `v2 line` 恢复，HEAD 重新指回 `b2439b8`。

## 恢复误删分支更安全的写法

如果只是误删了本地分支（例如 `git branch -D feature-x`），恢复时**优先建一个新分支指回原提交**，而不是在当前工作区直接硬重置：

```bash
# 从 reflog 里找到 feature-x 最后一次的提交 SHA
git reflog show feature-x   # 若分支已删，在完整 git reflog 里找对应 commit 信息

git switch -c feature-x <找到的旧SHA>
```

这样如果当前分支上有未提交改动，也不会被 `reset --hard` 连带清掉。

## 注意事项

- **`git reflog` 只能找回提交对象，救不回未提交的内容**：如果你 `git reset --hard` 时工作区还有没 `add` 也没 `commit` 的修改，那部分改动没有被 Git 存成对象，reflog 救不了。养成改大功能前先随手 commit 或 `git stash` 的习惯。
- **reflog 里的 `HEAD@{2}` 写法**：`HEAD@{1}` 代表「上一次 HEAD 所在的位置」，`HEAD@{2}` 是上上次。可以直接用 `git show HEAD@{1}` 查看刚才的位置，但别在脚本里硬编码数字，因为每做一次 Git 操作序号就会往前挪。
- **执行 `git gc --prune=now` 或清理脚本**会提前清掉没有分支引用的旧对象，找回操作要尽快做。
