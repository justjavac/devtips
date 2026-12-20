---
title: 'git worktree：不用切分支、不用 clone，同时开两个工作目录开发'
slug: git-worktree
summary: 'git worktree add 为同一仓库开出另一个分支的独立目录，共享 .git 对象库。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['git', 'git-workflow']
---

正在 `feature` 分支写着一半代码，线上突然报了个紧急 bug 要修。不想 stash 中断思路，也不想 `git clone` 重新下几 GB 仓库再装一遍依赖，`git worktree` 可以让你在**同一个仓库**里同时挂出第二个目录，专门跑修复分支。

## 基本操作

```bash
# 在仓库上级目录新建 ../hotfix-login 目录，检出已有分支 hotfix-login
git worktree add ../hotfix-login hotfix-login

# 如果分支还不存在，加 -b 直接基于当前 HEAD 创建新分支
git worktree add -b feature-search ../wt-search

# 查看当前所有 worktree 各自的路径和分支
git worktree list

# 用完后删除某个额外工作目录
git worktree remove ../wt-search
```

## 实测记录：同一份仓库同时挂出两个独立分支目录

在原仓库 `main` 分支不动的情况下，执行 `git worktree add -b feature-login ../wt-login` 创建一个基于新分支 `feature-login` 的额外工作目录，然后运行 `git worktree list` 并分别查看两个目录的当前分支。

```powershell
git worktree add -b feature-login ../wt-login
git worktree list
```

```text
~/repo/git-wt    c5a2b7e [main]
~/repo/wt-login  c5a2b7e [feature-login]
```

```text
原目录分支: main | 新目录分支: feature-login
```

![git worktree：不用切分支、不用 clone，同时开两个工作目录开发 终端实测输出截图](/images/git-worktree-output.png)

输出把 worktree 的结构展示得很清楚：

- 列表里有两行，各自对应不同的目录路径（上图路径前缀已简写为 `~/repo/` 方便阅读），后面跟着各自的 commit 哈希和 `[分支名]`；
- 原目录所在分支仍是 `main`，新目录 `wt-login` 当前分支是 `feature-login`，两边互不干扰。

几个实际使用中最容易碰到的问题：

| 疑问 | 实际规则与说明 |
|---|---|
| 新目录需要重新 `git clone` 或重新拉取吗？ | 不需要。worktree 共享原仓库的 `.git` 对象库，原目录新 commit 后另一边立刻能通过分支看到该提交 |
| 能在新目录也 checkout `main` 吗？ | **不能**。同一个分支不能同时在两个 worktree 检出，Git 会直接报错保护，新建 `-b` 分支即可 |
| 新目录里的 `node_modules` 或依赖能用吗？ | 新目录是一份全新工作区，需要在新目录里重新执行一次 `pnpm install`（包管理器全局 store 共享，安装很快） |
| 用完怎么清理？ | 在仓库里执行 `git worktree remove ../wt-login`（若手动删了文件夹，执行 `git worktree prune` 清理残留记录） |

正在写着大功能又临时收到线上 hotfix 任务时，用 `git worktree add ../hotfix hotfix-branch` 开一个目录专门修 bug、跑测试，修完推上去再 `git worktree remove` 删掉，完全不用打断手头的思路和未提交修改。

## 它和普通 git clone 有什么区别

| 对比点 | `git worktree` | 重新 `git clone` |
|---|---|---|
| Git 对象库 | **共享同一个 `.git/objects`**，不重复占用大仓库体积 | 复制一整套 `.git` 对象库 |
| 分支提交互通 | 一边 `commit`，另一边立刻能在分支列表里看到该提交 | 需要 `git fetch` 拉取远程或手动配本地 remote |
| 同一分支同时检出 | **不允许**同一个分支被两个 worktree 同时检出 | 各 clone 互相独立，可以两边都停在 `main` |
| 适用场景 | 同一台电脑上临时并行开发、修 hotfix、跑长时间构建 | 两个完全隔离的长期环境或不同仓库权限 |

## 注意事项与坑

- **同一个分支不能同时在两个目录检出**：如果在原目录已经 checkout 了 `main`，执行 `git worktree add ../another main` 会直接报错 `fatal: 'main' is already used by worktree at ...`。这是保护机制，防止两个目录同时改一个分支导致 HEAD 竞争。想基于 `main` 干活就加 `-b` 新建分支。
- **删除目录优先用 `git worktree remove`**：如果你在文件管理器里直接把 `wt-a` 文件夹删了，`git worktree list` 里会留下一条标着 `prunable` 的残留记录，需要执行 `git worktree prune` 清理掉。
- **各目录的未提交修改不共享**：worktree 只共享 `.git` 数据库和分支引用，**每个目录各自的工作区改动和未跟踪文件互相看不到**。
- **npm / pnpm 项目的 node_modules 不共享**：新 worktree 是一份全新的源码目录，进去后仍然要跑一次 `pnpm install`（包管理器 store 全局共享，实际安装通常很快，主要是链接开销）。
