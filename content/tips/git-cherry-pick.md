---
title: 'git cherry-pick：只把指定的一个或几个提交搬到当前分支'
slug: git-cherry-pick
summary: 'git cherry-pick 把别的分支上某个提交单独应用过来，不用把整个分支合进来。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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
