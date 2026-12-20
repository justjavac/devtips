---
title: 'git restore：取消暂存（--staged）又不丢工作区修改'
slug: git-restore
summary: 'git restore --staged 只把文件撤出暂存区，工作区改动原样保留，比 reset 更精准。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['git', 'git-workflow']
---

文件已经 `git add` 放进暂存区（Index），准备 commit 前发现「这个文件先别提交」，但文件内容是你刚改好的，**绝不能丢**。用 `git restore --staged <文件>` 正好只动暂存区。

## 操作

```bash
# 1. 只把 a.txt 撤出暂存区，工作区里的修改保留
git restore --staged a.txt

# 2. 把多个文件一起撤出暂存区
git restore --staged file1.txt file2.txt

# 3. 把工作区的修改也丢弃（危险操作，会覆盖未提交的本地改动，执行前想清楚）
git restore a.txt
```

不带 `--staged` 的 `git restore <文件>` 是用暂存区的内容覆盖工作区（丢弃未暂存的修改）；加上 `--staged` 后则是用 HEAD（当前提交）覆盖暂存区。**要分清源和目标，方向别记反。**

## 本机实测对比

在测试仓库里，我们先修改已跟踪文件 `a.txt` 并 `git add`，同时新建一个文件 `staged.txt` 也加入暂存区。执行前后对比 `git status --short`：

```text
# 执行前：a.txt 处于已暂存修改状态（M 在第一列），staged.txt 为新增已暂存（A 在第一列）
before: M  a.txt A  staged.txt

# 执行 git restore --staged a.txt 后：a.txt 的 M 退到了第二列（工作区已修改但未暂存）
after restore --staged a.txt:  M a.txt A  staged.txt
```

可以看到 `git status --short` 的两个字符把状态表达得很清楚：

- 第一列代表**暂存区相对 HEAD** 的状态（`M` 已暂存修改、`A` 新增待提交、` ` 无变化）；
- 第二列代表**工作区相对暂存区** 的状态。

`a.txt` 从 `M ` 变成 ` M`，正是「改动从暂存区退回到了工作区」；而 `staged.txt` 没动，依然是 `A `。

## 为什么不推荐直接用老写法 reset HEAD

以前很多人会写 `git reset HEAD a.txt` 来取消暂存，它在功能上和 `git restore --staged a.txt` 等价（默认就是 `--mixed` 到 HEAD）。但在脚本和日常肌肉记忆里，`git reset` 同时承担「移动分支指针」和「动暂存区/工作区」两件事，参数一不小心写错（比如忘了写文件路径直接 `git reset`）就会把当前分支的**所有**暂存文件一起清掉。

`git restore` 专门负责**文件级**恢复，不带路径通配符时不允许省略目标文件（会报错要求指定路径），相对更安全直观。

## 补充场景

如果暂存区里是一个**刚新建还没被 HEAD 跟踪的文件**，`git restore --staged` 会把它变回未跟踪状态（`??`），文件本身依然完好留在磁盘上：

```bash
git restore --staged staged.txt
# git status --short 显示：?? staged.txt
```
