---
title: 'git push --force-with-lease：防止强推覆盖同事代码的安全强推'
slug: git-force-with-lease-lab
summary: '用 --force-with-lease 替代 --force 强推，远程有他人新提交时自动拒绝覆盖。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
updatedAt: 2026-12-23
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

## 常见报错与排查对照

正文讲了 `--force-with-lease` 能挡住「远端被别人推了新提交而你没 fetch」的情况，但实测发现 **`git fetch` 本身也会刷新租约依据**——下面这几个边界更重要：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 我明明用了 --force-with-lease 没加 --force，还是把同事刚推的提交覆盖了（本机实测可复现！） | 默认 --force-with-lease 检查的「期望远端值」是你本地的远程跟踪引用 origin/分支。如果你刚执行了 git fetch（例如 IDE 自动后台 fetch）把本地 origin/main 更新到了同事的提交，但你本地 HEAD 并没有合并同事的提交，此时 lease 认为「我知道远端在 origin/main 这个值」，于是照样允许强推覆盖！ | 两种解法：① 强推时同时加 --force-if-includes（要求远端跟踪引用包含在你本地分支历史/reflog 可达范围内才放行）；② 最稳妥用显式租约 git push --force-with-lease=refs/heads/main:<你亲眼确认过的远端SHA> |
| 报错 ! [rejected] main -> main (stale info)，退出码 1 | 你本地记录的远程跟踪引用（origin/main）落后于服务器真实位置：同事推了新提交而你还没 fetch，lease 判定你对远端状态的预期已经过期 | 这是安全保护在正常工作！先 git fetch origin 拉取最新引用，再 git log HEAD..origin/main 看同事推了什么，把远端新提交 rebase 或 merge 进本地分支后再正常 push（不要为了绕过保护直接改 --force） |
| 报错提示 remote ref updated since checkout 并伴随 --force-if-includes 拒绝 | 加了 --force-if-includes 后，Git 检查远端当前值是否出现在本地分支历史（或自上次 checkout 以来的 reflog 可达历史）里；你 fetch 了但没 merge 进本地分支，所以不包含 | 先 git merge origin/main（或 git rebase origin/main）把远端新提交真正纳入本地分支历史，确认代码融合正确后再 push |
| 团队协作分支（如 main / develop / release 分支）执行强推后，别人 pull 时大量冲突或历史错乱 | 重写公共分支历史会让所有已经基于旧提交开发的人本地分支与远端分叉，别人 pull 会把旧历史又 merge 回来造成「幽灵提交复活」 | 公共主分支严禁任何强推（仓库平台设置 Branch Protection 勾选 Block force pushes 并在服务端禁止强推，不要只靠本地自觉）；只有个人 feature 分支在 rebase/amend 后才用带租约的强推 |
| 显式 --force-with-lease=分支:SHA 语法在 Windows CMD / PowerShell 里写错冒号或 ref 路径导致拒绝或语法错误 | refspec 格式要求完整的远端引用名（如 refs/heads/feature-x，写全 refs/heads/ 前缀最不容易歧义）加英文冒号加 40 位（或可唯一解析的完整）提交 SHA，中间不能有空格 | 标准写法：git push origin HEAD:refs/heads/feature-x --force-with-lease=refs/heads/feature-x:<完整40位SHA>；先 git ls-remote origin refs/heads/feature-x 查看服务器此刻真实的 SHA 再填入期望 SHA |

## 进阶实战：实测「fetch 后纯 lease 失效」陷阱与 `--force-if-includes` 救场对比

这段实验在本地 bare 远端上演示正文没展开、但在现代 IDE 自动 fetch 背景下极易踩中的场景：Carol 推了一笔新提交到远端 `main`；Bob 本地有一笔重写历史的提交，此时 Bob 执行了 `git fetch`（本地 `origin/main` 已更新成 Carol 的提交，但 Bob 的 HEAD **不包含** Carol 的代码）。接着对比：① 加 `--force-if-includes` 强推会发生什么；② 只加纯 `--force-with-lease` 会发生什么；③ 显式 `--force-with-lease=refs/heads/main:<期望SHA>` 在错误和正确期望 SHA 下的表现。

```bash
set -euo pipefail
exec 2>&1
export GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=core.hooksPath
export GIT_CONFIG_VALUE_0=/dev/null
export GIT_AUTHOR_NAME="Lab Author"
export GIT_AUTHOR_EMAIL="author@example.com"
export GIT_COMMITTER_NAME="Lab Committer"
export GIT_COMMITTER_EMAIL="committer@example.com"
export LC_ALL=C
WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"

git init --bare -q -b main remote.git
git clone -q remote.git bob
cd bob
git config --local commit.gpgsign false
echo base > shared.txt
git add shared.txt
git commit -q -m "base commit"
git push -q origin main
BASE_SHA=$(git rev-parse HEAD)
cd ..

git clone -q remote.git carol
cd carol
git config --local commit.gpgsign false
echo "carol work" > carol.txt
git add carol.txt
git commit -q -m "carol: add feature"
git push -q origin main
CAROL_SHA=$(git rev-parse HEAD)
cd ..

cd bob
echo "bob rewrite" > bob.txt
git add bob.txt
git commit -q -m "bob: rewritten local work"
BOB_SHA=$(git rev-parse HEAD)

echo "== 1. Bob 只执行了 fetch（更新了本地 origin/main 跟踪引用）但没合并 Carol 代码 =="
git fetch -q origin
echo "bob_HEAD_contains_carol=$(git merge-base --is-ancestor "$CAROL_SHA" HEAD && echo yes || echo no) bob_origin_main_is_carol=$([ "$(git rev-parse origin/main)" = "$CAROL_SHA" ] && echo yes || echo no)"

echo "-- 纯 --force-with-lease（租约锚在已被 fetch 更新的 origin/main 上）+ --force-if-includes："
set +e
OUT_INC=$(git push --force-with-lease --force-if-includes origin main 2>&1)
RC_INC=$?
set -e
echo "push_with_force_if_includes exit=$RC_INC"
echo "$OUT_INC" | grep -E 'rejected|updated since' | head -3 | sed 's/^/  /'
REMOTE_AFTER_INC=$(git -C "$WORK/remote.git" rev-parse main)
echo "remote_main_after_force_if_includes_still_carol=$([ "$REMOTE_AFTER_INC" = "$CAROL_SHA" ] && echo yes || echo no)"
[ "$RC_INC" -ne 0 ]
[ "$REMOTE_AFTER_INC" = "$CAROL_SHA" ]

echo "== 2. 不带 --force-if-includes：因为本地跟踪引用已被 fetch 刷新，lease 会放行覆盖！ =="
set +e
OUT_PLAIN_LEASE=$(git push --force-with-lease origin main 2>&1)
RC_PLAIN=$?
set -e
REMOTE_AFTER_PLAIN=$(git -C "$WORK/remote.git" rev-parse main)
echo "plain_force_with_lease_after_fetch exit=$RC_PLAIN remote_overwrote_carol=$([ "$REMOTE_AFTER_PLAIN" = "$BOB_SHA" ] && echo yes || echo no)"
[ "$RC_PLAIN" -eq 0 ]
[ "$REMOTE_AFTER_PLAIN" = "$BOB_SHA" ]

echo "== 3. 显式期望 SHA 租约：指定错误期望 SHA 拒绝；指定当前远端正确 SHA 才放行 =="
cd "$WORK/carol"
git fetch -q origin
git switch -q -c carol-recovery origin/main
echo "carol rebuilt on top" > rebuild.txt
git add rebuild.txt
git commit -q -m "carol: rebuilt commit on top"
REBUILT_SHA=$(git rev-parse HEAD)

set +e
git push --force-with-lease=refs/heads/main:"$BASE_SHA" origin carol-recovery:main >/dev/null 2>&1
RC_WRONG_EXPECT=$?
set -e
REMOTE_NOW=$(git -C "$WORK/remote.git" rev-parse main)
echo "explicit_lease_wrong_expected exit=$RC_WRONG_EXPECT remote_unchanged=$([ "$REMOTE_NOW" = "$BOB_SHA" ] && echo yes || echo no)"
[ "$RC_WRONG_EXPECT" -ne 0 ]
[ "$REMOTE_NOW" = "$BOB_SHA" ]

git push -q --force-with-lease=refs/heads/main:"$BOB_SHA" origin carol-recovery:main
REMOTE_FINAL=$(git -C "$WORK/remote.git" rev-parse main)
echo "explicit_lease_correct_expected exit=0 remote_matches_rebuilt=$([ "$REMOTE_FINAL" = "$REBUILT_SHA" ] && echo yes || echo no) history_keeps_bob=$(git merge-base --is-ancestor "$BOB_SHA" "$REMOTE_FINAL" && echo yes || echo no)"
[ "$REMOTE_FINAL" = "$REBUILT_SHA" ]
echo "ALL_ASSERTIONS_PASSED"
```

下面是在 git 2.45.2.windows.1（本地 bare 远端 + bob/carol 两个独立克隆沙盒） 环境实测执行这段脚本后的真实输出（进程正常结束，退出码 0）：

```text
warning: You appear to have cloned an empty repository.
== 1. Bob 只执行了 fetch（更新了本地 origin/main 跟踪引用）但没合并 Carol 代码 ==
bob_HEAD_contains_carol=no bob_origin_main_is_carol=yes
-- 纯 --force-with-lease（租约锚在已被 fetch 更新的 origin/main 上）+ --force-if-includes：
push_with_force_if_includes exit=1
   ! [rejected]        main -> main (remote ref updated since checkout)
  hint: Updates were rejected because the tip of the remote-tracking branch has
  hint: been updated since the last checkout. If you want to integrate the
remote_main_after_force_if_includes_still_carol=yes
== 2. 不带 --force-if-includes：因为本地跟踪引用已被 fetch 刷新，lease 会放行覆盖！ ==
plain_force_with_lease_after_fetch exit=0 remote_overwrote_carol=yes
== 3. 显式期望 SHA 租约：指定错误期望 SHA 拒绝；指定当前远端正确 SHA 才放行 ==
explicit_lease_wrong_expected exit=1 remote_unchanged=yes
explicit_lease_correct_expected exit=0 remote_matches_rebuilt=yes history_keeps_bob=yes
ALL_ASSERTIONS_PASSED
```

这组实测结果每一个都应该刻进 Git 使用习惯里：第 1 步 Bob `git fetch` 后状态是 `bob_HEAD_contains_carol=no`（Bob 代码里没有 Carol 的提交），但 `bob_origin_main_is_carol=yes`（本地 `origin/main` 已经被 fetch 刷成了 Carol 的 SHA）。这时如果 Bob 执行 **纯 `--force-with-lease`**（第 2 步），结果 `exit=0 remote_overwrote_carol=yes`——**Carol 的远端提交被直接覆盖掉了**！因为 lease 检查的基准 `origin/main` 已经被 fetch 更新成了最新值，租约「不知道你还没把别人的代码合进来」。而第 1 步加 `--force-if-includes` 后，同样的推送被明确拒绝（`exit=1`，提示 `remote ref updated since checkout`），远端稳稳保住了 Carol 的提交（`remote_main_after_force_if_includes_still_carol=yes`）——强烈建议把 `git config --global push.useForceIfIncludes true` 了解并开启（或在命令里带上这个参数）。第 3 步显式期望 SHA 租约也验证得很准：填旧 `BASE_SHA` 拒绝（`exit=1` 远端不动），填远端此刻真实的 Bob 的 SHA 后推送成功（`exit=0`），且 Carol 的新提交是在远端最新代码之上重建的（`history_keeps_bob=yes`，既推上去了又没丢别人的工作）。

## 什么时候选它，什么时候换别的

`--force-with-lease` 只是把「盲推」升级成「有条件推」，有条件不代表条件永远站在你这边，先理解租约锚在哪。

- 个人 feature 分支本地 rebase/amend 后更新远端：常规默认加 `--force-with-lease`（以及 `--force-if-includes`），比裸 `--force` 多一层防误覆盖保护。
- 刚执行过 `git fetch`（或 IDE 后台自动 fetch）但没把远端新提交合进本地：别只信裸 lease，用显式期望 SHA 的 `--force-with-lease=refs/heads/分支:<确认过的SHA>` 最保险。
- 团队协作的 main/release 分支：任何 force 都不该用，通过 GitHub/GitLab 分支保护规则在服务端禁止强推，历史修正一律走 revert。
- 被 lease 拒绝（`stale info`）后：先去 `git fetch` 并 `git log HEAD..origin/分支` 看远端多了什么，把别人提交整合进本地再推，不要用升级 `--force` 来「解决」拒绝。
