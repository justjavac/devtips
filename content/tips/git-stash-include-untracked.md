---
title: 'git stash -u：把未跟踪新文件一起藏起来，切分支不被污染'
slug: git-stash-include-untracked
summary: 'git stash 默认不带未跟踪文件，加 -u 连新建未 add 的文件一起暂存并清空。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['git', 'git-workflow']
---

正改到一半，需要临时切去别的分支修个紧急 bug。直接 `git stash` 后一看目录：刚新建的几个组件文件还留在工作区里——因为 **`git stash` 默认只处理已被 Git 跟踪的文件，不带未跟踪文件（Untracked files）**，也没碰 `.gitignore` 忽略的文件。

## 三个常用层级

| 命令 | 已跟踪文件的改动 | 未跟踪新文件（`??`） | `.gitignore` 忽略的文件 |
|---|---|---|---|
| `git stash` | 收起 | **不收** | 不收 |
| `git stash push -u`（`--include-untracked`） | 收起 | **收起** | 不收 |
| `git stash push -a`（`--all`） | 收起 | 收起 | 连忽略文件也一起收 |

日常最推荐的是 `-u`。`-a` 很少用：它会把 `node_modules/`、`dist/` 甚至本地 `.env` 全都塞进 stash，恢复时一旦冲突非常麻烦，而且把大目录存取一遍很拖慢速度。

## 实测记录：`-u` 能藏新文件，但故意留下忽略文件

工作区里同时放了三种东西：已跟踪文件的修改（`app.js`）、刚新建还没 `add` 的文件（`draft-note.md`）以及被 `.gitignore` 规则匹配的文件（`local.env`）。对比 `git stash -u` 执行前后的 `git status --short` 就能看清它的边界。

```bash
git status --short
```

```text
 M app.js
?? .gitignore
?? draft-note.md
```

```bash
git stash push -u -m "login-wip"
git status --short
```

```text
?? local.env
```

```bash
git stash pop && git status --short
```

```text
 M app.js
?? .gitignore
?? draft-note.md
```

![git stash -u：把未跟踪新文件一起藏起来，切分支不被污染 终端实测输出截图](/images/git-stash-include-untracked-output.png)

对照 stash 前后的列表：

| 文件类型 | `git stash`（不加参数） | `git stash -u` | 恢复后（`pop`） |
|---|---|---|---|
| 已跟踪修改（` M app.js`） | 收起 | 收起 | 回到未暂存修改状态 |
| 未跟踪新文件（`?? draft-note.md`） | **留在工作区** | **收起并从工作区移走** | 恢复为未跟踪文件 |
| 忽略文件（如 `local.env`） | 留在工作区 | **留在工作区**（示例中它匹配了 `.gitignore`，所以 stash 后未跟踪列表里只剩它） | 仍在原地 |

日常切分支修 hotfix 时推荐 `git stash push -u -m "login-wip"`：`-u` 保证新建文件不污染新分支，`-m` 给暂存记录写上用途，几天后再恢复时看 `git stash list` 一眼就知道是哪件事的半成品。`pop` 如果遇到冲突会自动保留 stash 记录不删除，保护你的数据不丢。

## 常用辅助参数

```bash
# 给 stash 起个看得懂的名字，以后多条 stash 列表里不会分不清谁是谁
git stash push -u -m "fix-login-halfway"

# 查看当前所有 stash 列表及说明
git stash list

# 恢复最近一次 stash 并从列表删除（pop）
git stash pop

# 只恢复不删除（apply）——准备跨分支用两次时先用 apply 更保险
git stash apply stash@{0}

# 把某条 stash 恢复成独立新分支再解决冲突，适合改动隔了很久才想起来恢复
git stash branch recover-login stash@{0}
```

## 注意事项

- **`pop` 遇到冲突不会自动删除 stash**：当藏起来的改动和你当前分支的新改动改到了同一行，`git stash pop` 会在文件里留下冲突标记，**并且保留这条 stash 记录**（不会给你删掉）。这是好事，避免丢数据；解决完冲突确认无误后，再手动 `git stash drop` 清理掉它。
- **不要拿 `-a` 藏环境配置文件长期存放**：stash 适合临时过渡几小时到几天，不是长期存档仓库。超过一周的需求建议直接拉一个 `wip/xxx` 分支提交上去。

## 常见报错与排查对照

`git stash` 不只是「把改动藏起来」那么简单，它涉及三个集合的边界：已跟踪修改、未跟踪新文件、被忽略文件——下面把最容易出错的几处说透：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 加了 `-u` 把本地 `.env` 也一起 stash 藏走了，切到别的分支调试时环境变量文件没了 | `git stash -u`（--include-untracked）收纳的是「未跟踪但未被忽略」的文件；只要你的 `.env` 写进了 `.gitignore`（它就会被忽略），`-u` 不会动它（上方实测 `local.env` 被留在磁盘上）。但如果你的 `.env` 忘记写进 `.gitignore`，它就是普通未跟踪文件，`-u` 会把它连同新草稿一起收走！ | 先确认哪些文件被忽略：`git status --ignored --short`；本地密钥/环境文件务必放进 `.gitignore`，这样 `-u` 切分支时它们稳稳留在本地目录里不动 |
| 执行 `git stash -a`（--all）后项目里的 `.env`、本地配置甚至依赖缓存目录都没了，吓一跳 | `git stash -a`（大写/小写不同：`--all` 对应 `-a`，`-u` 是 `--include-untracked`）会把**包括被 .gitignore 忽略的文件在内的所有未跟踪文件**一起 stash 并从工作区清走——本机实测被忽略的 `local.env` 在 stash 后确实从磁盘消失了，pop 后又回来了 | 除非明确要把被忽略的文件也带走（如清理非常干净的目录去复现全新 clone 环境），日常用 `-u` 不要用 `-a`；尤其在大型项目里有巨大的 `node_modules/` 或构建缓存且被忽略时，`-a` 会把它们全打包进 stash，极慢且恢复时容易出问题 |
| stash 恢复后原来 `git add` 好的暂存文件全变成未暂存（`M ` 变成 ` M`），commit 漏了文件 | 默认 `git stash` / `git stash pop` 恢复时把已暂存和未暂存的修改合并成普通工作区改动，不恢复原来的索引（暂存区）状态——本机实测普通 pop 后 `staged_files_remaining=0`，两文件都变成 ` M` | 需要保留 stash 前的暂存/未暂存分界时用 `git stash apply --index`（注意：`--index` 恢复索引状态但 pop 只有在加 `--index` 时才带索引恢复，且若存在冲突 `--index` 恢复会失败；恢复前先用 `git stash list` 确认留档） |
| `git stash pop` 发生冲突后 stash 记录消失了，代码一边冲突一边找不到备份 | 正常无冲突 pop 成功后会自动 drop（删除 stash 条目）；**发生冲突时 Git 不会 drop 那条 stash**，它会保留在 `git stash list` 里防止数据丢失 | pop 冲突后先别慌：`git stash list` 里原 stash 还在（不要慌着重敲 pop 造成二次冲突）。解决当前冲突文件并 add 后，确认工作区无误再手动 `git stash drop stash@{0}` 删掉那条已合并完的备份（或者干脆改用 `git stash apply` 确认无误后手动 drop 更可控） |
| 只想把某个文件存进 stash 结果其他文件的半成品改动也被一起收走了 | 不带路径参数的 `git stash push` 默认收纳全部已跟踪修改（加 -u 再带全部未跟踪非忽略文件） | 使用路径限定 stash：`git stash push -m "说明" -- <文件或目录路径>`——本机实测只对 `-- a.txt` 执行后，`a.txt` 恢复成原版而 `b.txt` 的工作区修改原封不动留在原地，pop 后两边修改都在 |

## 进阶实战：`-u` vs `-a` 忽略文件去向、路径限定 stash 与 `--index` 暂存状态保留

脚本把 `stash` 最容易混淆的三件事放在一起实跑：① 对比 `-u` 和 `-a` 对被 `.gitignore` 忽略的 `local.env` 的处理（藏走时是否从磁盘消失、pop 后能否完整找回）；② 用 `git stash push -- a.txt` 只 stash 指定路径，验证 `b.txt` 的未提交修改不被打扰；③ 对比普通 `git stash pop` 与 `git stash apply --index` 对「已暂存状态」的恢复差异。

```bash
set -euo pipefail
exec 2>&1
export GIT_PAGER=cat PAGER=cat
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

echo "*.env" > .gitignore
printf 'base-a\n' > a.txt
printf 'base-b\n' > b.txt
git add .
git commit -q -m "initial"

print_status() {
  local label=$1
  echo "[$label]"
  git status --short | while IFS= read -r line; do printf '  status=[%s]\n' "$line"; done
}

echo "== 1. -u 对比 -a：对 .gitignore 忽略的 local.env 的处理完全相反 =="
printf 'secret-local\n' > local.env
echo "wip-a" >> a.txt
git stash push -q -u -m "with-u"
echo "after_stash_-u ignored_local_env_still_on_disk=$(test -f local.env && echo yes || echo no) a_reverted=$(cat a.txt)"
[ -f local.env ]
git stash pop -q

echo "now test stash -a (includes ignored):"
git stash push -q -a -m "with-all"
echo "after_stash_-a ignored_local_env_still_on_disk=$(test -f local.env && echo yes || echo no) (被暂时收走了!)"
[ ! -f local.env ]
git stash pop -q
echo "after_pop_a local_env_back=$(test -f local.env && echo yes || echo no) a_restored=$(tail -1 a.txt)"
[ -f local.env ]
# 清掉本次对比修改，进入第2步干净状态
git checkout -q -- a.txt
rm -f local.env

echo "== 2. 路径限定 stash：git stash push -- a.txt 只藏指定文件，留下 b.txt 的工作区修改 =="
echo "change-a" >> a.txt
echo "change-b" >> b.txt
git stash push -q -m "only-a" -- a.txt
echo "scoped_stash a_is_clean=$(cat a.txt) b_still_modified=$(tail -1 b.txt)"
[ "$(tail -1 a.txt)" = "base-a" ]
[ "$(tail -1 b.txt)" = "change-b" ]
git stash pop -q
echo "after_pop a_tail=$(tail -1 a.txt) b_tail=$(tail -1 b.txt)"
[ "$(tail -1 a.txt)" = "change-a" ]

echo "== 3. pop 默认丢失「已暂存状态」 vs apply --index 保留暂存状态 =="
git reset -q --hard HEAD
echo "staged-change" >> a.txt
git add a.txt
echo "unstaged-change" >> b.txt
git stash push -q -m "mixed-index-state"
git stash pop -q
echo "-- 普通 git stash pop 后的状态（观察第 1 列全变空格=未暂存）："
git status --short | while IFS= read -r l; do printf '  [%s]\n' "$l"; done
STAGED_LEFT=$(git diff --cached --name-only | wc -l | tr -d ' ')
echo "staged_files_remaining_after_plain_pop=$STAGED_LEFT"
[ "$STAGED_LEFT" -eq 0 ]

git reset -q --hard HEAD
echo "staged-again" >> a.txt
git add a.txt
git stash push -q -m "keep-index"
git stash apply -q --index
STAGED_AFTER_INDEX=$(git diff --cached --name-only | tr '\n' ' ' | sed 's/ $//')
echo "staged_files_with_apply_index=[$STAGED_AFTER_INDEX]"
[ "$STAGED_AFTER_INDEX" = "a.txt" ]
echo "ALL_ASSERTIONS_PASSED"
```

我们在 git 2.45.2.windows.1（Git Bash 本地仓库：-u 与 -a 对照、路径限定 stash、--index 暂存状态保留） 下运行了上面的完整脚本，所有断言均通过（退出码 0），关键输出如下：

```text
== 1. -u 对比 -a：对 .gitignore 忽略的 local.env 的处理完全相反 ==
after_stash_-u ignored_local_env_still_on_disk=yes a_reverted=base-a
now test stash -a (includes ignored):
after_stash_-a ignored_local_env_still_on_disk=no (被暂时收走了!)
after_pop_a local_env_back=yes a_restored=wip-a
== 2. 路径限定 stash：git stash push -- a.txt 只藏指定文件，留下 b.txt 的工作区修改 ==
scoped_stash a_is_clean=base-a b_still_modified=change-b
after_pop a_tail=change-a b_tail=change-b
== 3. pop 默认丢失「已暂存状态」 vs apply --index 保留暂存状态 ==
-- 普通 git stash pop 后的状态（观察第 1 列全变空格=未暂存）：
  [ M a.txt]
  [ M b.txt]
staged_files_remaining_after_plain_pop=0
staged_files_with_apply_index=[a.txt]
ALL_ASSERTIONS_PASSED
```

三组实测结论非常清晰：第一组里 `git stash push -u` 后 `local.env` 仍在磁盘上（`ignored_local_env_still_on_disk=yes`），而 `git stash push -a` 后 `local.env` 从磁盘消失了（`no`——注释里也如实标明「被暂时收走了」），执行 `git stash pop` 后 `local.env` 又回来了（`local_env_back=yes`）且 `a.txt` 里的修改 `wip-a` 完整恢复——证明 `-a` 只是暂存收纳，不是删除，但 stash 期间工作区里确实看不到该文件。第二组路径限定 `git stash push -- a.txt` 执行后，`a.txt` 变回干净原版 `base-a`，而 `b.txt` 仍保持修改状态 `change-b`；pop 后 `a.txt` 和 `b.txt` 分别是 `change-a` 和 `change-b`，互不干扰。第三组状态对照最实用：先 `git add` 暂存 `a.txt`、不暂存 `b.txt`，普通 `git stash pop` 后两文件状态都变成 `[ M a.txt]` 和 `[ M b.txt]`（第 1 列空格、第 2 列 M），`staged_files_remaining_after_plain_pop=0`——暂存边界丢了！而另一轮用 `git stash apply -q --index` 恢复后，`git diff --cached --name-only` 精确列出了 `a.txt`（`staged_files_with_apply_index=[a.txt]`），原本已暂存的文件依然在暂存区。如果你习惯用 `pop` 又要保留索引状态，可以用 `git stash pop --index`（同样语法支持）。

## 使用建议与替代方案

`stash` 是短时切换上下文的临时抽屉，不是长期存储代码的保险柜，用完尽快 pop/apply 清空。

- 手头改了一半不想 commit，急着切分支修线上紧急 bug：有新建未 add 文件时加 `git stash push -u -m "说明"`，并在 `.gitignore` 里的本地 `.env` 不会被动。
- 只想 stash 某几个文件的改动、让其他文件继续在工作区改：用路径限定 `git stash push -m "..." -- 路径`，不必全工作区一刀切收起。
- stash 前 `git add` 好的暂存状态恢复后想原样保留：恢复时加 `--index`（如 `git stash apply --index`）；普通 `pop` 会把暂存边界抹平成工作区改动。
- stash 堆放了很多条分不清或放了好几周：定期 `git stash list` 清理，长期半成品方案应切到独立 `wip/` 分支 commit 保存，避免 stash 栈深了自己忘了里面有什么。
