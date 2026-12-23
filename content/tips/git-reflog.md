---
title: 'git reflog：找回被 reset 误删的提交与分支指针'
slug: git-reflog
summary: 'git reflog 记录 HEAD 每次移动历史，误 reset --hard 丢掉的提交可以从这里找回。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['git', 'git-workflow']
---

执行了 `git reset --hard HEAD~1` 把刚写好的提交回滚没了，或者误删了本地分支发现提交跟着不见了——先别慌，只要这些提交曾经在本地 HEAD 上出现过，`git reflog` 就能把它们找回来。

## reflog 是什么

`git log` 查看的是「提交之间的父子关系链」，而 `git reflog` 查看的是**本地 HEAD 指针的移动轨迹**：你每次 commit、checkout、reset、merge、rebase，Git 都会在本地的 reflog 日志里记下一行「指针从哪里移到了哪里」。它只存在于本地，不会推送到远程，默认保留 90 天（具体天数由 `gc.reflogExpire` 配置决定）。

## 实测记录：用 reflog 找回被 reset 抹掉的提交

先在测试仓库提交一个改动（`feat: upgrade to v2`），随后故意执行破坏性操作 `git reset --hard HEAD~1` 把它丢掉。只要曾经提交过，reflog 里就留有 HEAD 移动轨迹，可以顺着记录把分支指针拉回去。

```bash
git reset --hard HEAD~1
```

```text
HEAD is now at cd3bd0b feat: stable version
```

```bash
git reflog -3
```

```text
cd3bd0b reset: moving to HEAD~1
758d494 commit: feat: upgrade to v2
cd3bd0b commit (initial): feat: stable version
```

```bash
git reset --hard 758d494
```

```text
HEAD is now at 758d494 feat: upgrade to v2
```

```bash
cat app.js
```

```text
const version = 2;
```

![git reflog：找回被 reset 误删的提交与分支指针 终端实测输出截图](/images/git-reflog-output.png)

看这三行 `reflog` 记录就能定位救回点：

| reflog 记录（截取说明） | 代表的事件 | 操作意义 |
|---|---|---|
| `reset: moving to HEAD~1`（第一行） | 刚发生了硬回退，HEAD 移到了 `cd3bd0b` | 确认「事故就是这一步造成的」 |
| `commit: feat: upgrade to v2`（第二行，SHA `758d494`） | 回退之前 HEAD 所在的位置 | **这就是被误删提交的精确地址** |
| `commit (initial)`（第三行） | 更早一次初始化提交的位置 | 提供历史上下文 |

示例用 `git reset --hard <旧SHA>` 把当前分支拉了回去，`cat app.js` 验证内容恢复成了 `const version = 2;`。日常操作时如果你的工作区还有别的未提交改动，**更稳妥的写法是 `git switch -c rescue <旧SHA>`** 先拉一个救援分支，避免 `reset --hard` 误伤其他未提交文件。

另外记住边界：reflog 只保存**提交指针的移动历史**，如果你 `reset --hard` 丢掉的是从来没 `git add` 过的新代码，那部分没有 Git 对象备份，reflog 也救不回来。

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

## 常见报错与排查对照

reflog 是本地救命稻草，但它既不是万能的备份，也不是所有引用都有自己的历史日志：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 分支被 `git branch -D` 删掉后执行 `git reflog show 分支名`，报 fatal: ambiguous argument 或无法访问（本机实测退出码 128） | 分支一旦被删除，它专属的 reflog 文件（.git/logs/refs/heads/分支名）也会被一起删除！但注意：**HEAD 的全局移动日志（.git/logs/HEAD）并没有被删**，你 checkout 过该分支和在上面提交的记录仍然在里面！ | 分支删了别用 git reflog show <已删分支名>，改用完整的 `git reflog`（查看 HEAD 历史）或 `git log -g` 搜索提交说明/分支移动记录找到提交 SHA，再执行 `git branch <新分支名> <找到的SHA>` 恢复 |
| 搞混了 HEAD@{1} 和 分支名@{1}（如 main@{1}），以为它们指的是同一个东西，或者报 fatal: log for 'main' only has 1 entries | `HEAD@{n}` 追踪的是「HEAD 指针本身」的移动历史（你切到别的分支再切回来，HEAD 也会移动）；而 `分支名@{n}` 追踪的是「那个分支引用指针」的移动历史（只提交/switch 不影响分支指针移动） | 下方实测：从 main 切去新分支提交一笔再切回 main 后，`HEAD@{1}` 指向另一个分支的提交（相等验证为 yes），而 `main@{1}` 因为 main 分支指针一次都没移动过只有 1 条初始日志，访问 `main@{1}` 直接报 `fatal: log for main only has 1 entries`（exit 128）——平时恢复本地历史用 `HEAD@{n}` 最直观 |
| 执行 `git clone` 下来的新仓库跑 `git reflog` 记录很少或想找回克隆前远端历史里的提交 | reflog 只记录**本机仓库本地操作**产生的 HEAD/分支移动历史（clone 只写一条 clone: from ... 记录），它不会从远端把别人的 reflog 同步下来 | 如果误 reset 的提交曾经推送过远端，除了 reflog 也可以去 GitHub 网页查看分支历史或 PR 页面找原提交 SHA，再本地 fetch 后用 `git branch recover <SHA>` 恢复 |
| 找回的提交用 `git reset --hard <旧SHA>` 恢复了，结果本地未提交的新改动全没了，或者分支还是没建回来 | 只 reset --hard 到某个游离提交（detached HEAD 状态）后如果你没切回命名分支，下次再 checkout 别处这个找回的提交又会变成游离状态面临 GC；若执行 reset --hard 时工作区有未提交修改则会被覆盖 | 找回分支最安全的命令是 `git branch <分支名> <找回SHA>`（或者 `git switch -c <分支名> <SHA>` 一步新建并切过去）：只移动分支指针指向那个提交，不动当前工作区文件，零丢失风险 |
| reflog 里的条目过段时间找不到了，怀疑 reflog 永久保留 | Git 会定期垃圾回收（gc）：默认 HEAD reflog 条目保留 90 天（gc.reflogExpire=90 days），不可达对象相关的 reflog 条目默认保留 30 天（gc.reflogExpireUnreachable=30 days），执行 git gc --prune=now 或 gc.reflogExpire 设很短都会提前清理 | 尽快恢复别拖过几周；误操作后不要再跑 git gc 或 git prune；服务器仓库通过 hooks 或备份策略保护，不要把 reflog 当成生产级备份系统 |

## 进阶实战：`HEAD@{1}` vs `分支@{1}` 实测与 `-D` 强删分支后从 HEAD 日志找回

正文演示了 `reset --hard` 丢提交的找回，这里补两个更真实的事故场景：① 切换分支提交后再切回来，对比 `HEAD@{1}` 和 `main@{1}` 到底各自指向哪；② 用 `git branch -D` 强删一个未合并的分支（分支引用和分支专属 reflog 都没了），看看怎么从仍然保留的 **HEAD 移动日志**里按提交说明反查丢失提交的完整 SHA 并重建分支。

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
git init -q -b main repo
cd repo
git config --local commit.gpgsign false

echo base > base.txt
git add base.txt
git commit -q -m "initial commit"

echo "== 1. HEAD@{1} 与 main@{1} 的区别（切换分支后 HEAD 动而 main 分支指针没动） =="
git switch -q -c other
echo other > other.txt
git add other.txt
git commit -q -m "commit on other"
OTHER_TIP=$(git rev-parse HEAD)
git switch -q main
echo "HEAD@{1} (上一次 HEAD 所在位置) = $(git rev-parse --short 'HEAD@{1}') equals_other_tip=$([ "$(git rev-parse 'HEAD@{1}')" = "$OTHER_TIP" ] && echo yes || echo no)"
set +e
MREF=$(git rev-parse --short 'main@{1}' 2>&1)
MRC=$?
set -e
echo "main@{1} exit=$MRC msg=[$MREF] (因为 main 分支指针从建分支后一次都没移动过！HEAD 移动了不代表 main 移动了)"

echo "== 2. 强制删除一个未合并的分支，再找回它的尖端提交恢复分支 =="
git switch -q -c feature-lost main
echo "important lost work" > lost-feature.txt
git add lost-feature.txt
git commit -q -m "feat: add lost feature precious commit"
LOST_TIP=$(git rev-parse HEAD)
git switch -q main
git branch -D feature-lost

set +e
VERIFY_GONE=$(git rev-parse --verify refs/heads/feature-lost 2>&1)
RC_GONE=$?
git reflog show feature-lost >/dev/null 2>&1
RC_BRANCH_REFLOG=$?
set -e
echo "after_branch_-D ref_exists_rc=$RC_GONE (非0=分支引用已删) branch_reflog_rc=$RC_BRANCH_REFLOG (分支专属 reflog 随分支删除)"

echo "-- 从仍保留的 HEAD 移动日志（git reflog）里按提交说明反查丢失提交的 SHA："
FOUND_SHA=""
while read -r sha subject; do
  if [ "$subject" = "commit: feat: add lost feature precious commit" ]; then
    FOUND_SHA="$sha"
    break
  fi
done < <(git reflog --format='%H %gs')
echo "recovered_sha_from_head_reflog=$FOUND_SHA expected_matches=$([ "$FOUND_SHA" = "$LOST_TIP" ] && echo yes || echo no)"
[ "$FOUND_SHA" = "$LOST_TIP" ]

git branch feature-lost "$FOUND_SHA"
echo "recovered_branch_exists=$(git rev-parse --verify refs/heads/feature-lost >/dev/null && echo yes) file_content=[$(git show feature-lost:lost-feature.txt)]"
[ "$(git show feature-lost:lost-feature.txt)" = "important lost work" ]

echo "== 3. amend 前后的提交也能在 reflog 里区分（commit (amend) 动作标签） =="
git switch -q feature-lost
git commit -q --amend -m "feat: amended precious commit"
git reflog -4 --format='%h | %gs'
echo "ALL_ASSERTIONS_PASSED"
```

脚本放进临时目录隔离运行（git 2.45.2.windows.1（Git Bash 本地仓库：HEAD reflog、分支 reflog、已删分支恢复、amend 轨迹实测）），执行结果为退出码 0，输出内容原样贴在下面：

```text
== 1. HEAD@{1} 与 main@{1} 的区别（切换分支后 HEAD 动而 main 分支指针没动） ==
HEAD@{1} (上一次 HEAD 所在位置) = ada9bdf equals_other_tip=yes
main@{1} exit=128 msg=[fatal: log for 'main' only has 1 entries] (因为 main 分支指针从建分支后一次都没移动过！HEAD 移动了不代表 main 移动了)
== 2. 强制删除一个未合并的分支，再找回它的尖端提交恢复分支 ==
Deleted branch feature-lost (was 8da6716).
after_branch_-D ref_exists_rc=128 (非0=分支引用已删) branch_reflog_rc=128 (分支专属 reflog 随分支删除)
-- 从仍保留的 HEAD 移动日志（git reflog）里按提交说明反查丢失提交的 SHA：
recovered_sha_from_head_reflog=8da67163cb4326e454d98e5870875ae99210445a expected_matches=yes
recovered_branch_exists=yes file_content=[important lost work]
== 3. amend 前后的提交也能在 reflog 里区分（commit (amend) 动作标签） ==
fe487be | commit (amend): feat: amended precious commit
8da6716 | checkout: moving from main to feature-lost
68597fc | checkout: moving from feature-lost to main
8da6716 | commit: feat: add lost feature precious commit
ALL_ASSERTIONS_PASSED
```

第 1 步的对比非常鲜明：切去 `other` 分支提交一笔再切回 `main` 后，`HEAD@{1}` 指向的正是刚才在 `other` 分支上的那笔提交（`equals_other_tip=yes`）；而 `main@{1}` 报了 `exit=128`（`fatal: log for 'main' only has 1 entries`）——因为 `main` 分支指针本身自创建以来一次都没动过，只有切来切去的 `HEAD` 在动！这就是 `HEAD@{n}`（HEAD 移动史）和 `<分支>@{n}`（分支指针移动史）的本质区别。第 2 步把有独立提交（`feat: add lost feature precious commit`）但尚未合进 main 的分支 `feature-lost` 用 `branch -D` 强删：之后检查分支引用 `git rev-parse --verify` 返回 `128`（已不存在），执行 `git reflog show feature-lost` 同样返回 `128`（分支专属 reflog 已被一并删除）！但我们接着遍历 `git reflog --format='%H %gs'`（这是 HEAD 的全局日志，里面保留着 `commit: feat: add lost feature precious commit` 这条提交记录！）按提交说明匹配反查，成功找回了完整的丢失提交 SHA（`expected_matches=yes`），再执行 `git branch feature-lost <SHA>` 就干净地恢复了分支引用（`git show feature-lost:lost-feature.txt` 内容完整读回 `important lost work`）。第 3 步 `git reflog` 里还能清楚看到 `commit (amend):` 动作标签与 `checkout: moving from ...` 标签的区别——reflog 不光记 SHA，还用 `%gs` 记录了每一步「因为什么动作移动到了这里」，按说明搜事故原因特别好用。

## 落地使用建议：选对场景用对工具

reflog 是本地误操作的后悔药，但有效期有限、只在本地记录，用恢复时优先用新建分支而不是硬重置。

- `reset --hard` 或误改分支指针后想退回几分钟前的位置：先用 `git reflog` 找到原 SHA，优先 `git branch recover-xxx <SHA>` 或 `git switch -c` 安全恢复指针。
- 刚 amend 或 rebase 完发现改坏了：在 `git reflog` 里找动作标签（`commit (amend):` 或 `rebase` 前那条 checkout/commit 记录）就能精确找到改写前的 HEAD。
- 分支被 `git branch -D` 强删后找不回来：别用 `git reflog show 分支名`（已随分支删除），去查完整的 `git reflog`（HEAD 日志）按提交说明找回尖端 SHA 再 `git branch` 重建。
-  reflog 里找不到很久以前的提交（超过默认 30/90 天过期清理或手动跑过 `git gc --prune`）：不要继续翻本地，去看远端服务器/PR 历史或 CI 记录是否还留有该提交对象。
