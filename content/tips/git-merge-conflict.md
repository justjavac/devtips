---
title: 'git merge 冲突处理：看懂冲突标记并干净收场'
slug: git-merge-conflict
summary: 'merge 出现 CONFLICT 时读懂 <<<<<<< 标记，add 后 commit，或 --abort 回退。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['git', 'git-workflow', 'troubleshooting']
---

merge（或 pull）碰到冲突不是 Git 坏了，而是两边改了同一个位置，Git 不敢替你猜哪边对。搞懂冲突文件里的四行标记和三条收尾命令，就不用一遇到冲突就紧张。

## 实测记录：超时配置冲突与冲突标记的完整形态

构造了一个线上很常见的配置冲突：主干把请求超时时间改成 45 秒，热修分支把它改成 60 秒，两边改的都是 `config.json` 的同一个键。执行 `git merge hotfix-timeout` 后冲突立即触发（命令返回码为 1），下面同时展示了合并命令的终端输出与冲突文件的实际内容。

```powershell
git merge hotfix-timeout
```

```text
Auto-merging config.json
CONFLICT (content): Merge conflict in config.json
Automatic merge failed; fix conflicts and then commit the result.

config.json 内容：
<<<<<<< HEAD
{"timeout": 45}
=======
{"timeout": 60}
>>>>>>> hotfix-timeout
```

![git merge 冲突处理：看懂冲突标记并干净收场 终端实测输出截图](/images/git-merge-conflict-output.png)

对照冲突文件的上下两段就能看懂该改哪里：

| 标记区间 | 文件里显示的内容 | 来自哪边 |
|---|---|---|
| `<<<<<<< HEAD` 与 `=======` 之间 | `{"timeout": 45}` | 你当前所在的分支（`main`） |
| `=======` 与 `>>>>>>> hotfix-timeout` 之间 | `{"timeout": 60}` | 正在合进来的分支（`hotfix-timeout`） |

这次与简单新增文件冲突不同，两边改的是同一个键，所以显示的是 `CONFLICT (content)` 而不是 `add/add`。处理方法是用编辑器删掉 `<<<<<<<`、`=======`、`>>>>>>>` 三行标记，保留你需要的超时值（或改成一个新的合理值如 50），然后执行 `git add config.json` 和 `git commit --no-edit` 完成合并。

如果刚开始合并就发现合错了分支、冲突太多不想继续，执行 `git merge --abort`（上面测试脚本结尾就是用它干净还原测试仓库的）——只要还没 commit 合并结果，它能 100% 恢复到合并前的状态。

## 读懂冲突标记的四个部分

```text
<<<<<<< HEAD
choice main          ← 当前所在分支（HEAD）的内容
=======              ← 分隔线
choice A             ← 正在合进来的分支（conflict-a）的内容
>>>>>>> conflict-a   ← 合进来的分支名标识
```

你可以只留 `HEAD` 那段，只留对方那段，或者**把两段手动改成一段新的逻辑**。最终文件里**绝对不能残留** `<<<<<<<`、`=======`、`>>>>>>>` 这三类标记本身。

## 解决与收场的完整流程

```bash
# 1. 随时查看还有哪些文件处于未解决状态（Unmerged paths）
git status

# 2. 编辑完所有冲突文件、删掉冲突标记后，把它们标记为「已解决」
git add m.txt
# 如果有多处冲突一起改完了，检查后再 add
git status

# 3. 完成合并提交（不带 -m 会沿用默认 Merge 提交说明）
git commit --no-edit
```

### 不想合了：一键回到合并前

如果合并刚开始就发现合错了分支、冲突比预想多得多，或者改乱了想推倒重来：

```bash
git merge --abort
```

`git merge --abort` 会把分支指针、暂存区和工作区**全部恢复到执行 `git merge` 之前的状态**（只要你在 merge 之前没有未提交的重要改动——这也是 merge 前要求工作区干净的原因）。这个命令只在「合并尚未 commit」时有效，一旦已经 `git commit` 完成合并，再想撤就要用 `git reset --hard ORIG_HEAD`（或 reflog）回退了。

## 实用排查小技巧

```bash
# 只看发生冲突的代码块差异，过滤掉普通 diff 干扰
git diff

# 分别查看我们这边 / 共同祖先 / 对方那边的版本（三阶段对比）
git show :1:m.txt    # 共同祖先 base
git show :2:m.txt    # 我们（ours / HEAD）
git show :3:m.txt    # 他们（theirs / 合入分支）
```

如果项目已经在用 IDE（VS Code、JetBrains 等），它们内置的「合并编辑器（Merge Editor）」底层识别的也是这几行标记，但强烈建议**先看懂文本标记本身**，这样在任何纯终端环境（包括 SSH 到 Linux 服务器）遇到冲突都能独立解决。

## 常见报错与排查对照

merge 冲突处理有明确的索引阶段（Stage 1/2/3）语义，搞懂下面几点就不会再「解完冲突还报错」：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 明明把文件里的 <<<<<<< 标记全删了，执行 git commit 却报 error: Committing is not possible because you have unmerged files | 冲突时 Git 在索引（Index）里存了 3 个 stage 条目：stage 1（共同祖先）、stage 2（ours 当前分支）、stage 3（theirs 对方分支）。仅修改工作区文件不会清除这 3 个未合并索引条目！ | 改好文件后必须执行 git add <文件> 把冲突文件写回普通索引条目（同时清除 stage 1/2/3），然后用 git ls-files -u 确认输出为空再 git commit |
| 只想冲突块里的某一方内容，手动删标记删错了行或留下多个 ======= | 冲突标记由 <<<<<<<（我方开始）、=======（分界）、>>>>>>>（对方结束）三行组成；若配置了 diff3 样式还会多出由 7 个竖线组成的分隔行（下方标明共同祖先内容），多删一行标记就会破坏结构 | 启用 git config --global merge.conflictStyle diff3 能看到三方原始内容（下方实测有 7 竖线祖先分隔段）；整文件想直接选一方时用 git checkout --ours <文件>（或 --theirs）再 git add，比手删标记快且准 |
| 用 git checkout --ours 之后误以为「merge 就完成了」，直接跑 git status 还在 merging 状态 | checkout --ours/--theirs 只是把某一方的版本写进工作区文件，**索引里的未合并 stage 条目依然还在**，仍然需要 git add 和提交 | 正确顺序：git checkout --ours file && git add file，全部冲突文件处理完后执行 git commit（不带 --no-edit 也可以直接确认 Git 预填好的 Merge branch 说明） |
| 反复在不同分支上解决一模一样的冲突（比如同时给 3 个 release 分支合并同一个修复），每次都得手改一遍 | 默认情况下 Git 不会记住你上次是怎么解同一个冲突的——但开启 rerere（reuse recorded resolution）功能后 Git 会把冲突前内容和你的解决结果存入 .git/rr-cache 自动复用 | 配置 git config --global rerere.enabled true（或在仓库本地配置）。第一次解完并 git commit 时会打印 Recorded resolution for ...；下次遇到相同冲突块时 Git 自动把工作区文件填好（但故意不替你 git add） |
| 在 merge 中途又想执行 git merge --abort，担心 merge 前工作区里的未提交修改也被回滚没掉 | 如果 merge 开始前工作区有未提交修改且与冲突无关，--abort 会尝试恢复，但 Git 官方明确说明：若 merge 前工作区本身有未提交改动，--abort 有时无法完全无损重建原始未提交状态（尤其文件重叠时） | merge 前先保证工作区干净（git status 无改动，或先 git stash push 存起来再 merge，合并完再 stash pop）；在干净的仓库状态下 --abort 才能 100% 回到合并前 HEAD |

## 进阶实战：`diff3` 祖先段展示、Stage 1/2/3 索引、`rerere` 自动复用解法与 `-s ours`

这段实验覆盖四个硬核冲突场景：① 用 `merge.conflictStyle=diff3` 触发真实冲突，看四段冲突标记与索引 stage 1/2/3；② 开启 `rerere` 手动解决并提交后，在另一个分支构造**完全相同的冲突三方内容**再次 merge，验证 rerere 自动把工作区文件解好但保留索引未合并状态等你确认；③ 用 `-s ours` 整支忽略对方文件改动但记录合并拓扑。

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
export GIT_EDITOR=:
export LC_ALL=C
WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"
git init -q -b main repo
cd repo
git config --local commit.gpgsign false
git config --local rerere.enabled true

echo "timeout = 10" > config.txt
git add config.txt
git commit -q -m "base: timeout 10"
BASE=$(git rev-parse HEAD)

git switch -q -c side-30
echo "timeout = 30" > config.txt
git commit -q -am "side-30: timeout 30"
SIDE30=$(git rev-parse HEAD)

git switch -q main
git switch -q -c main-20
echo "timeout = 20" > config.txt
git commit -q -am "main-20: timeout 20"

echo "== 1. 第一次合并冲突：diff3 样式显示共同祖先（|||||||）段与三阶段索引 =="
set +e
M1_OUT=$(git -c merge.conflictStyle=diff3 merge side-30 2>&1)
RC1=$?
set -e
echo "merge1_exit=$RC1 msg=$(echo "$M1_OUT" | grep CONFLICT | head -1)"
echo "unmerged_stage_numbers=$(git ls-files -u | awk '{print $3}' | sort | tr '\n' ',' | sed 's/,$//')"
echo "unmerged_files=$(git diff --name-only --diff-filter=U)"
cat config.txt

echo "== 2. 手动解决成 timeout = 25 并提交，rerere 记录解法 =="
printf 'timeout = 25\n' > config.txt
git add config.txt
echo "unmerged_after_add=$(git ls-files -u | wc -l | tr -d ' ')"
git commit -q --no-edit
echo "rr_cache_dir_count_after_first=$(ls .git/rr-cache 2>/dev/null | wc -l | tr -d ' ')"
[ "$(ls .git/rr-cache | wc -l | tr -d ' ')" -ge 1 ]

echo "== 3. 构造完全相同冲突形态的新分支再次 merge：rerere 自动填充工作区解法 =="
git switch -q -C replay-20 "$BASE"
echo "timeout = 20" > config.txt
git commit -q -am "replay base side timeout 20"
set +e
M2_OUT=$(git merge side-30 2>&1)
RC2=$?
set -e
echo "replay_merge_exit=$RC2 rerere_msg=[$(echo "$M2_OUT" | grep -i rerere || echo "$M2_OUT" | tail -2 | head -1)]"
echo "auto_resolved_markers_left=$(grep -c '^<<<<<<<' config.txt || true) file_content=[$(cat config.txt)] index_still_unmerged_before_add=$(git ls-files -u | wc -l | tr -d ' ')"
[ "$(grep -c '^<<<<<<<' config.txt || true)" -eq 0 ]
[ "$(cat config.txt)" = "timeout = 25" ]
[ "$(git ls-files -u | wc -l | tr -d ' ')" -gt 0 ]

git add config.txt
git commit -q --no-edit
echo "after_add_and_commit unmerged_left=$(git ls-files -u | wc -l | tr -d ' ') parents_count=$(git rev-list --parents -n 1 HEAD | wc -w | tr -d ' ')"
[ -z "$(git status --porcelain)" ]

echo "== 4. -s ours 策略（整棵树保留我方，完全忽略对方文件改动，但记录合并关系） =="
git switch -q -c topic-unwanted main 2>/dev/null || git switch -q -c topic-unwanted HEAD~0
echo "unwanted file" > unwanted.txt
git add unwanted.txt
git commit -q -m "add unwanted file"
git switch -q main 2>/dev/null || git switch -q -
git switch -q -C main-tip HEAD
git merge -q -s ours --no-edit topic-unwanted
echo "strategy_ours_ignored_file_exists=$(test -f unwanted.txt && echo yes || echo no) still_merge_commit_parents=$(git rev-list --parents -n 1 HEAD | wc -w | tr -d ' ')"
[ ! -f unwanted.txt ]
echo "ALL_ASSERTIONS_PASSED"
```

实测环境为 git 2.45.2.windows.1（Git Bash 仓库：diff3 冲突样式、rerere 重复冲突自动复用、-s ours 实测）。脚本在隔离沙盒中执行并以退出码 0 结束，运行结果原样记录如下：

```text
== 1. 第一次合并冲突：diff3 样式显示共同祖先（|||||||）段与三阶段索引 ==
merge1_exit=1 msg=CONFLICT (content): Merge conflict in config.txt
unmerged_stage_numbers=1,2,3
unmerged_files=config.txt
<<<<<<< HEAD
timeout = 20
||||||| e305459
timeout = 10
=======
timeout = 30
>>>>>>> side-30
== 2. 手动解决成 timeout = 25 并提交，rerere 记录解法 ==
unmerged_after_add=0
Recorded resolution for 'config.txt'.
rr_cache_dir_count_after_first=1
== 3. 构造完全相同冲突形态的新分支再次 merge：rerere 自动填充工作区解法 ==
replay_merge_exit=1 rerere_msg=[Automatic merge failed; fix conflicts and then commit the result.]
auto_resolved_markers_left=0 file_content=[timeout = 25] index_still_unmerged_before_add=3
after_add_and_commit unmerged_left=0 parents_count=3
== 4. -s ours 策略（整棵树保留我方，完全忽略对方文件改动，但记录合并关系） ==
strategy_ours_ignored_file_exists=no still_merge_commit_parents=3
ALL_ASSERTIONS_PASSED
```

第 1 步输出完整展示了 `diff3` 冲突块：`<<<<<<< HEAD` 后是 `timeout = 20`，接着是特有的 `||||||| e305459` 行（下面是共同祖先 `timeout = 10`），再是 `=======` 和对方 `timeout = 30`——有了祖先段一眼就能看出两边各自从 `10` 改成了什么；索引里未合并阶段号是 `1,2,3`（祖先、我方、对方各一条）。第 2 步手动改为 `timeout = 25` 后 `git add` 使 `unmerged_after_add=0`，`git commit` 时 Git 自动打印了 **`Recorded resolution for 'config.txt'.`**，`.git/rr-cache` 下生成了 `1` 个冲突解法缓存目录。第 3 步用完全相同的冲突形态重新 merge：尽管 `git merge` 整体退出码仍是 `1` 且终端末尾仍提示 `Automatic merge failed`（因为索引还未标记解决），但**工作区文件已经被 rerere 自动填成了 `timeout = 25`、冲突标记数量为 `0`（`auto_resolved_markers_left=0`）**，而索引未合并条目数仍是 `3`（`index_still_unmerged_before_add=3`）——这完美展示了 Git 的设计哲学：rerere 帮你省去重复编辑的体力活，但最后 `git add` 确认这一步必须留给人来决定！执行 `git add` 并提交后合并干净完成。最后 `-s ours` 策略下对方分支新增的 `unwanted.txt` 没有被带入（文件不存在），但 `HEAD` 依然生成了一个包含 2 个父提交的合并提交（`git rev-list --parents -n 1 HEAD` 输出 3 个单词 = 1 个新合并提交 SHA + 2 个父提交 SHA）——这就是「strategy ours（策略层忽略对方全部内容）」的效果。

## 适用场景延伸与替代选择

冲突处理的目标不是「把标记删干净不报错就行」，而是明确想清楚每一方意图并留下正确的合并结果。

- 只有少数几行冲突：手动改文件 → `git add` → `git merge --continue`（或 `git commit`），改完用 `git diff --check` 确认无残留冲突标记与空白错误。
- 只想看清双方各自相对共同祖先改了什么：开 `merge.conflictStyle=diff3` 多出祖先段，或单独执行 `git show :1:文件`、`:2:文件`、`:3:文件` 三方对比。
- 某个冲突文件整体逻辑已经废弃/确定全选一方：用 `git checkout --ours <文件>`（或 `--theirs`）再 `git add`，比手删标记快且不易删错行；注意区分 `-s ours`（整支忽略对方）与 `-X ours`（仅冲突行偏向我方）。
- 多分支反复遇到一模一样的冲突（如向多个 release 分支同步同一修复）：开启 `rerere.enabled` 复用已记录的冲突解法，但每次自动填好仍要人工审查后再 `git add` 确认。
