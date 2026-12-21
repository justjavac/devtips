---
title: 'git push --force-with-lease：防止强推覆盖同事代码的安全强推'
slug: git-force-with-lease-lab
summary: '用 --force-with-lease 替代 --force 强推，远程有他人新提交时自动拒绝覆盖。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
tags: ['git', 'git-workflow', 'troubleshooting']
---
改写历史后想强推（比如刚执行了 `git commit --amend` 或本地 rebase），很多人图省事直接敲 `git push --force`。但如果就在你改历史的这几分钟里，同事往同一个分支推了一笔新提交，`--force` 会**把同事刚推的提交无声覆盖掉**。

`git push --force-with-lease`（带「租约」的强推）就是为了堵这个漏洞设计的：只有当你以为的远程分支位置**和远端当前真实位置一致**时，才允许改写历史推送；一旦发现远端被别人动过，直接拒绝推送。

## 用本地双仓库模拟「同事中途推送」的真实场景

我们在临时目录建了一个裸仓库充当远程 `origin`，再模拟三个角色：

1. 你（Bob）clone 下来，amend 改写了最后一个提交，第一次执行 `git push --force-with-lease`——因为远端没被别人动过，推送成功；
2. 期间你的同事 Carol 在另一个 clone 里向远端 `main` 推送了一笔新提交（`feat: add carol feature`）；
3. 你完全不知道同事推了代码，又在本地 amend 了一次，再次执行 `git push --force-with-lease`——看 Git 会不会放行。

```bash
git push --force-with-lease   # 第 1 次：远程没人动过，允许推送改写
```

```text
To D:\Cache\temp\dt-shots-16\fwl\remote.git
   90ec9d3..c64cd47  main -> main
```

```bash
# 期间同事 Carol 向远程 main 推送了一个新提交
git push --force-with-lease   # 第 2 次：Bob 不知道远程变了，尝试强推
```

```text
To D:\Cache\temp\dt-shots-16\fwl\remote.git
 ! [rejected]        main -> main (stale info)
error: failed to push some refs to 'D:\Cache\temp\dt-shots-16\fwl\remote.git'
[退出码 = 1：被拒绝，Carol 的提交安全保住]
```

![git push --force-with-lease：防止强推覆盖同事代码的安全强推 终端实测输出截图](/images/git-force-with-lease-lab-output.png)

## 实测输出说明：stale info 拒绝覆盖

第一次推送显示 `90ec9d3..c64cd47 main -> main`，正常更新成功；第二次推送返回了：

- `! [rejected] main -> main (stale info)`（租约过期，信息已陈旧）；
- 退出码为 **1**，推送失败——**Carol 刚刚推上去的那笔提交被完整保住了**，没有被覆盖。

## 为什么本地还没 fetch 也会被拦下（lease 的工作原理）

`--force-with-lease` 的判断依据是：**你本地记录的「远程跟踪引用」（remote-tracking ref，如 `origin/main`）所指向的 SHA，是否等于远端当前实际的 SHA**。

平时执行 `git push` 成功后，Git 会顺手把本地的 `origin/main` 更新为刚推上去的 SHA。因此：

- 没人动过远端时，远端真实 SHA 还等于你本地 `origin/main`，租约有效，强推放行；
- Carol 中途 push 后，**远端 SHA 已经变了，而你的本地 `origin/main` 还停留在旧位置**（你没做 `git fetch`），两边一比对不一致，租约立即失效。

比单纯 `--force-with-lease` 更严格还有显式指定预期值的写法：

```bash
# 明确声明「我认为远端当前在 <期望SHA>」，即使别人已经 fetch 更新了本地 origin/main 也不受影响
git push --force-with-lease=refs/heads/main:<你确认的期望SHA> origin main
```

日常裸写 `git push --force-with-lease` 很方便，但要注意一个边界：**如果你刚刚执行过 `git fetch` 或 `git pull`，本地的 `origin/main` 已经被更新成了包含别人新提交的位置**，这时 `git status` 里能看到落后信息，普通 `--force-with-lease` 只会校验「远端是不是你 fetch 时的样子」——如果你 fetch 完没看就强推，仍可能把刚 fetch 下来的同事提交顶掉。所以强推前看清 `git log HEAD..origin/main` 永远是好习惯。

## 被租约拒绝后正确的处理流程

```bash
# 1. 先拉取远端最新引用（不会改动本地工作区）
git fetch origin

# 2. 看看本地 origin/main 上多了哪些你没有的提交（这里就是 Carol 的那笔提交）
git log --oneline HEAD..origin/main

# 3. 把你的本地改写提交 rebase 到同事的最新提交之上
git rebase origin/main

# 4. 历史整合干净了，用普通 push 即可（无需再强推）
git push origin main
```

把 `--force-with-lease` 当成强推的唯一默认姿势（可以写进 Git 别名 `git config --global alias.pushf "push --force-with-lease"`），只在脚本里确认非共享分支的极端场景才考虑 `--force`。
