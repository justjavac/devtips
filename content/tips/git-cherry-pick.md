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
git switch main
git cherry-pick 676674f

# 连续摘某一段提交（不含起点 A，包含终点 B）
git cherry-pick A..B

# 想连续摘但包含起点 A（用闭区间写法 ^）
git cherry-pick A^..B

# 只想把改动应用到工作区和暂存区、先不自动生成提交（方便改完合并成一笔）
git cherry-pick -n <commit>
```

## 本机实测验证

在测试仓库里建 `side` 分支提交两次：先写 `c1.txt`（`feat: part one`），再写 `c2.txt`（`fix: part two`），记录第二个提交的哈希后切回 `main` 单独摘第二个提交：

```bash
git checkout main
git cherry-pick <part-two的SHA>
git log --oneline -2
```

本机实际输出：

```text
[main 676674f] fix: part two
 Date: Sun Dec 20 10:00:00 2026 +0800
 1 file changed, 1 insertion(+)
 create mode 100644 c2.txt
676674f fix: part two
4d8cdef base commit
```

可以看到 `main` 上多出了 `fix: part two` 和文件 `c2.txt`，而 `side` 上的 `feat: part one` **没有被带过来**。同时注意新提交的哈希（`676674f`）和原提交**不一样**：因为 cherry-pick 是以当前分支为父节点重新创建了一个新的提交对象，虽然内容一样，但 SHA 已经变了。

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
