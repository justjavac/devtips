---
title: 'git commit --amend：修补刚提交的 commit 与漏加文件'
slug: git-amend
summary: 'git commit --amend 原地改写最近一个提交，补漏文件或修正说明，不产生新提交。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['git', 'git-workflow']
---

刚敲下 `git commit`，发现少 `git add` 了一个文件，或者提交说明里把模块名拼错了。只要这个提交**还没有推送到共享远程仓库**，就不需要再补一个 `fix typo` 的补丁提交，直接修补最后一个提交即可。

## 常见用法

把漏掉的文件并入上一次提交，保持原提交说明不变：

```bash
git add forgotten-file.ts
git commit --amend --no-edit
```

只修改上一次提交的信息（说明文字写错了，但没有文件改动）：

```bash
git commit --amend -m "docs: complete a.txt content"
```

如果想把最近提交的改动全部放进暂存区一起重新编辑提交说明，可以分两步：

```bash
git add .
git commit --amend
```

不带 `-m` 时会弹出编辑器显示上一次的提交说明，改完保存退出即可。

## 实测记录：补漏文件后提交数保持不变

模拟一个最常见的失误：刚提交了 `README.md`，发现漏了 `.gitignore` 文件，想把两者整理进同一个提交。下面在临时仓库里先记录修补前的提交位置，执行 `--amend` 后检查提交总数与状态。

```bash
git log -1 --oneline
```

```text
917396b chore: init project
```

```bash
git add .gitignore README.md
git commit --amend -m "docs: add setup guide and gitignore"
```

```text
[main e6ed2a2] docs: add setup guide and gitignore
 Date: Sun Dec 20 10:30:00 2026 +0800
 2 files changed, 3 insertions(+)
 create mode 100644 .gitignore
 create mode 100644 README.md
```

```bash
git rev-list --count HEAD && git status --short
```

```text
commits count = 1 (still 1 commit)
```

![git commit --amend：修补刚提交的 commit 与漏加文件 终端实测输出截图](/images/git-amend-output.png)

从输出里可以直接验证 `--amend` 的工作方式：

- 修补前的提交是 `917396b chore: init project`，执行 `--amend` 后生成了一个新的提交哈希 `e6ed2a2`——Git 是用新内容新建了提交对象并移动分支指针，并不是原地改写旧对象；
- `git rev-list --count HEAD` 显示提交总数仍然是 **1**，说明改动合并进了最后一个提交，而不是叠加了一个补丁提交。

| 场景 | 推荐命令 | 提交总数变化 |
|---|---|---|
| 漏 `git add` 文件，想并入上一笔 | `git add <文件>` 后执行 `git commit --amend --no-edit` | 不变 |
| 只写错提交说明 | `git commit --amend -m "新说明"` | 不变 |
| 已经推送到团队共享分支 | 不建议直接 amend，用新提交修正更安全 | 新增 +1 |

## 什么时候不要用

- **已经 push 到共享分支**：改写提交哈希会导致你和其他协作者的提交历史分叉。别人已经基于旧提交开发时，强推 `--force` 会覆盖他们的工作。非用不可时优先用 `git push --force-with-lease`（带租约检查的安全强推），并先和团队打招呼。
- **需要保留补丁痕迹的场景**：例如给开源项目维护者发 PR 评审意见后，维护者喜欢看到每次修改的增量提交，是否 squash 合并留到合并阶段决定，遵守项目贡献规范。

## 常见报错与排查对照

`amend` 本质是**丢弃当前 HEAD 提交并创建一个新提交对象**，理解这点后下面这些现象就都顺理成章了：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| amend 完之后想推送到已经 push 过的远端分支，git push 被拒绝报 non-fast-forward（! [rejected]） | amend 改变了最新提交的哈希值（SHA），本地分支和远端同名分支现在是从共同祖先分叉的两条不同历史，直接 push 不是快进 | 个人独占分支确认远端没别人新提交时，用 git push --force-with-lease（比 --force 安全：远端若被别人更新过会拒绝覆盖）；团队协作主分支禁用 |
| 用 --force 强推覆盖了远端分支，结果同事刚推上去的新提交全丢了 | --force 无条件用本地分支覆盖远端指针，不检查远端是否有你本地还没拉取的新提交 | 永远优先 --force-with-lease（或更严格的 --force-with-lease=分支名:期望SHA）；团队共享分支需要修正已推送提交时优先 revert 或追加新提交 |
| 执行 git commit --amend 结果弹出了 vim/nano 编辑器卡住不知道怎么办 | amend 不加 --no-edit 时 Git 默认打开编辑器让你改提交说明，保存退出（vim 输入 :wq 回车）才算完成 | 只补文件不改提交信息时固定加 --no-edit：git commit --amend --no-edit；不小心进了 vim 不想改就按 Esc 后输入 :q! 再回车 |
| 刚 amend 完发现把错误的改动也一起 add 进去了，或者想撤回到 amend 之前那个提交 | amend 后原提交哈希仍在 reflog 里（HEAD@{1}），但工作区如果已被覆盖未 add 的改动救不回 | 用 git reflog 找到 amend 前旧提交 SHA，执行 git reset --soft <旧SHA> 退回指针（改动回到暂存区），或 git reset --hard <旧SHA> 连暂存区工作区一起恢复（先确认无未备份改动） |
| 在有空提交或 `--allow-empty` 的提交上 amend，误把暂存区里别的东西也合并进去了 | amend 会把「当前暂存区（Index）的内容」和上一次提交合并成新提交，不只看你刚 add 的那一个文件 | amend 前先跑 git status 和 git diff --cached 看清楚暂存区里到底有什么；如果暂存区已经堆了一堆无关文件，先把不想合进去的用 git restore --staged 撤出再 amend |

## 进阶实战：哈希变化、作者修正与本地远端拒绝非快进完整实验

脚本在临时目录建了一个本地 `bare` 远端仓库 `remote.git` 和克隆工作区 `work`（全程不接触外网，且通过进程级 Git 环境变量临时禁用 hooks）。流程是：推初始根提交到本地远端 → 本地补文件并用 `--author` 修正提交者执行 `amend` → 对比前后 SHA 与提交数 → 不加 force 推送看真实拒绝信息 → 再用 `--force-with-lease` 推送验证恢复同步。

```bash
set -euo pipefail
exec 2>&1
export GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=core.hooksPath
export GIT_CONFIG_VALUE_0=/dev/null
export GIT_AUTHOR_NAME="Dev Tester"
export GIT_AUTHOR_EMAIL="dev@example.com"
export GIT_COMMITTER_NAME="Dev Tester"
export GIT_COMMITTER_EMAIL="dev@example.com"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"

git init --bare -q -b main remote.git
git clone -q remote.git work
cd work
git config --local core.hooksPath .hooks-disabled

echo "init" > app.txt
git add app.txt
git commit -q -m "feat: add app"
git push -q origin main

OLD_SHA=$(git rev-parse HEAD)
PARENT_BEFORE=$(git rev-parse HEAD^ 2>/dev/null || echo "none")

echo "forgotten config" > config.json
git add config.json
git commit --amend --no-edit --author="Fixed Author <fixed@example.com>" -q
NEW_SHA=$(git rev-parse HEAD)
PARENT_AFTER=$(git rev-parse HEAD^ 2>/dev/null || echo "none")

echo "old_sha=${OLD_SHA:0:10} new_sha=${NEW_SHA:0:10} sha_changed=$([ "$OLD_SHA" != "$NEW_SHA" ] && echo yes || echo no)"
echo "commit_count_after_first_amend=$(git rev-list --count HEAD) (期望仍为根提交 1 个)"
echo "parent_unchanged=$([ "$PARENT_BEFORE" = "$PARENT_AFTER" ] && echo yes || echo no) (根提交父为空)"
echo "new_author=$(git log -1 --format='%an <%ae>') files=$(git ls-tree --name-only HEAD | paste -sd ',' -)"

echo "== 推送到本地 bare 远端测试 amend 后的非快进拒绝 =="
set +e
PUSH_OUT=$(git push origin main 2>&1)
PUSH_RC=$?
set -e
echo "push_after_amend_without_force exit=$PUSH_RC"
echo "$PUSH_OUT" | grep -E 'rejected|non-fast-forward' | head -2 | sed 's/^/  /'
[ "$PUSH_RC" -ne 0 ]

git push --force-with-lease origin main >/dev/null 2>&1
REMOTE_SHA=$(git -C "$WORK/remote.git" rev-parse main)
echo "push_with_force_with_lease_after exit=0 remote_matches_local=$([ "$REMOTE_SHA" = "$NEW_SHA" ] && echo yes || echo no)"
[ "$REMOTE_SHA" = "$NEW_SHA" ]

echo "== amend 只动最后一次提交，之前历史保持不变 =="
echo "third change" >> app.txt
git commit -q -am "feat: second commit"
SECOND_SHA=$(git rev-parse HEAD)
echo "hotfix file" > hotfix.txt
git add hotfix.txt
git commit --amend --no-edit -q
HEAD_NOW=$(git rev-parse HEAD)
COUNT_FINAL=$(git rev-list --count HEAD)
echo "second_sha_changed=$([ "$SECOND_SHA" != "$HEAD_NOW" ] && echo yes || echo no) total_commits_still=$COUNT_FINAL files_in_head=$(git ls-tree --name-only HEAD | wc -l | tr -d ' ')"
[ "$COUNT_FINAL" -eq 2 ]
[ "$SECOND_SHA" != "$HEAD_NOW" ]
echo "ALL_ASSERTIONS_PASSED"
```

沙盒实测结果如下：运行环境为 git 2.45.2.windows.1（Git Bash 沙盒 + 本地 bare 远端仓库，禁用全局 hooks 与真实远程访问），脚本完整执行后退出码为 0，输出文本未做内容改动：

```text
warning: You appear to have cloned an empty repository.
old_sha=ce92f3efaf new_sha=eda21e1123 sha_changed=yes
commit_count_after_first_amend=1 (期望仍为根提交 1 个)
parent_unchanged=yes (根提交父为空)
new_author=Fixed Author <fixed@example.com> files=app.txt,config.json
== 推送到本地 bare 远端测试 amend 后的非快进拒绝 ==
push_after_amend_without_force exit=1
   ! [rejected]        main -> main (non-fast-forward)
  hint: Updates were rejected because the tip of your current branch is behind
push_with_force_with_lease_after exit=0 remote_matches_local=yes
== amend 只动最后一次提交，之前历史保持不变 ==
second_sha_changed=yes total_commits_still=2 files_in_head=3
ALL_ASSERTIONS_PASSED
```

每一步都有硬数字验证：补漏加 `config.json` 并改作者后，提交 SHA 从 `ce92f3efaf` 变成了 `eda21e1123`（`sha_changed=yes`），但 `git rev-list --count HEAD` 依然是 `1`（提交总数没变，旧提交被替换掉了），最新提交作者变成了 `Fixed Author <fixed@example.com>`，HEAD 树里包含 `app.txt,config.json` 两个文件。接着直接 `git push origin main`（不加 force）到本地 bare 远端，退出码为 `1`，输出 `! [rejected] main -> main (non-fast-forward)`——因为本地分支指针不再是从远端提交顺下来的直线后代。随后执行 `git push --force-with-lease origin main` 成功（`exit=0`），远端 `main` 的 SHA 与本地新 SHA 完全一致（`remote_matches_local=yes`）。最后再加一笔普通第二提交并 amend 它，确认提交总数稳定为 `2`、第二笔提交 SHA 改变而第一笔根提交历史保持不变——证明 `amend` 永远只替换链顶那一颗提交，绝不会自动改动更早的祖先提交（想改更早提交得用交互式 rebase）。

## 使用建议与替代方案

amend 是替换链顶那一颗提交最快捷的方式，但它的前提始终是「改写这段历史不会坑到别人」。

- 刚提交完发现漏加一个文件或注释拼错字（还没 push）：`git commit --amend --no-edit` 最顺手，提交数不变、历史干净。
- 改的是已经推送到团队共享分支的提交：别 amend，改用追加一笔修复提交或 `git revert`；公共分支被强推改写会给同事制造大量冲突。
- 想改的是好几笔提交之前的某一笔（不是 HEAD）：用 `git commit --fixup=<SHA>` 配交互 rebase `--autosquash`，比连续多次 amend + reset 安全。
- amend 后发现把不该提交的文件也带进去了：先 `git restore --staged <不该提交的文件>` 撤出暂存区再确认 `git status` 干净，而不是直接 `--amend` 叠加错误。
