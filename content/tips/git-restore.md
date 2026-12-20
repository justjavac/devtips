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

## 实测对比：`git restore --staged` 前后的两列状态码

准备两个已暂存的文件：一个修改过的 `a.txt`（已 `git add`），一个刚 `git add` 的新文件 `new.txt`。执行 `git restore --staged a.txt` 只把 `a.txt` 撤出暂存区，对比前后的 `git status --short`：

```bash
git status --short
```

```text
M  a.txt
A  new.txt
```

```bash
git restore --staged a.txt && git status --short
```

```text
 M a.txt
A  new.txt
# a.txt 的 M 从第 1 列退到第 2 列，文件内容未丢
```

![git restore：取消暂存（--staged）又不丢工作区修改 终端实测输出截图](/images/git-restore-output.png)

看 `a.txt` 左边那列字符的变化就能秒懂：

- 执行前 `M  a.txt`：`M` 在**第 1 列**（表示「暂存区相对 HEAD 有修改」），第 2 列是空格（工作区与暂存区一致）；
- 执行 `git restore --staged a.txt` 后变成 **` M a.txt`**：第 1 列变成空格、第 2 列变成 `M`——意思是「**暂存区已经和 HEAD 恢复原样，但磁盘工作区里我改的内容还在**」；
- `new.txt` 没有指定在命令里，依然是 `A `（新增待提交状态）不受影响。

`git status --short` 的两列记忆法：**左列看暂存区（即将提交什么），右列看工作区（磁盘上改成什么样了）**。掌握这两列，以后看状态一眼就知道改动卡在哪一层。

两个方向的区分再提醒一次：

- `git restore --staged <文件>`：用 HEAD 覆盖**暂存区**（取消暂存），不碰工作区文件内容，安全不丢代码；
- `git restore <文件>`（不加 `--staged`）：用暂存区覆盖**工作区**，会丢弃未暂存的本地修改——执行前先想清楚。

## 为什么不推荐直接用老写法 reset HEAD

以前很多人会写 `git reset HEAD a.txt` 来取消暂存，它在功能上和 `git restore --staged a.txt` 等价（默认就是 `--mixed` 到 HEAD）。但在脚本和日常肌肉记忆里，`git reset` 同时承担「移动分支指针」和「动暂存区/工作区」两件事，参数一不小心写错（比如忘了写文件路径直接 `git reset`）就会把当前分支的**所有**暂存文件一起清掉。

`git restore` 专门负责**文件级**恢复，不带路径通配符时不允许省略目标文件（会报错要求指定路径），相对更安全直观。

## 补充场景

如果暂存区里是一个**刚新建还没被 HEAD 跟踪的文件**，`git restore --staged` 会把它变回未跟踪状态（`??`），文件本身依然完好留在磁盘上：

```bash
git restore --staged staged.txt
# git status --short 显示：?? staged.txt
```
