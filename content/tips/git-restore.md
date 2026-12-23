---
title: 'git restore：取消暂存（--staged）又不丢工作区修改'
slug: git-restore
summary: 'git restore --staged 只把文件撤出暂存区，工作区改动原样保留，比 reset 更精准。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 常见报错与排查对照

`git restore` 是 2.23+ 为拆清 `git checkout` 混乱职责而推出的专用命令。用错它几乎都是因为搞不清默认恢复哪一层、以及它**没有**哪些旧命令的能力：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 想先预览 git restore 会改哪些文件写了 `git restore --dry-run` 报 `error: unknown option`（本机实测退出码 129） | git restore 没有 --dry-run / -n 选项（与 git clean 不同！在 git restore 里传 --dry-run 会在参数解析阶段直接报 unknown option） | 恢复工作区前想预览差异先跑 `git diff <文件>`（看工作区相对暂存区的改动）；想恢复单个代码块而不整文件覆盖用交互式 `git restore -p <文件>`（--patch 逐块确认 y/n） |
| 执行 `git restore <文件>` 后工作区文件没变回上次 commit，而是变成了「暂存区的样子」 | git restore 不加 `--source` 时默认从「暂存区（Index）」恢复工作区！如果之前 git add 过旧版本，HEAD 又前进了一步，默认 restore 恢复的是暂存区内容而不是 HEAD | 明确指定来源提交：`git restore --source=HEAD <文件>` 才是把磁盘工作区恢复成当前 HEAD 提交的样子；同理要恢复暂存区到 HEAD 写 `git restore --staged <文件>`（--staged 默认 source 就是 HEAD） |
| `git restore --source=旧提交 --staged --worktree 文件` 执行后 git status 显示大写 M 在第一列，以为还有未保存修改 | 读懂 git status --short 两列状态码 XY：第 1 列 X 是「暂存区 vs HEAD」的差异，第 2 列 Y 是「工作区 vs 暂存区」的差异。当你从旧提交同时恢复两层后，工作区==暂存区（第 2 列为空格），但这两层都与较新的 HEAD 不同（第 1 列是 M，表示一笔已暂存的相对 HEAD 修改） | 下方第 2 步实测完美演示了这个状态流转：只改工作区显示 ` M`，同时改两层显示 `M ` 且 `git diff`（工作区对暂存区）为空；想让状态全干净就再 `git restore --source=HEAD --staged --worktree <文件>` |
| 对一个从未 add 过的新文件执行 `git restore 文件` 报错 pathspec did not match，或者以为 `git restore --staged` 会把文件删掉 | `git restore` 只认识 Git 索引/提交里存在的路径：对未跟踪文件执行工作区恢复直接报 `error: pathspec ... did not match any file(s) known to git`（实测退出码 1 且文件原样保留）；而 `--staged` 把「刚 add 的新文件」撤出暂存区后，它会变成 `??` 未跟踪文件，**磁盘文件不会被删除** | 取消暂存新建文件放心用 `git restore --staged <新文件>`（磁盘内容 100% 保留）；要删未跟踪垃圾文件请用资源管理器或先确认内容无用后手动删除，不要指望 restore 替你删文件 |
| merge 或 cherry-pick 冲突中执行 `git restore <冲突文件>` 后冲突标记还在或者报错 path does not have our version | 冲突路径在索引里有 stage 1/2/3 多条目，普通 restore 工作区时默认取暂存区无法确定用哪一方 | 冲突文件中明确选一方再标记解决：`git restore --ours --worktree --staged <文件>`（选当前分支）或 `--theirs`（选合入分支），随后确认内容并 git add；或者直接编辑冲突标记后 add |

## 进阶实战：`--dry-run` 不存在实测与 `XY` 两列状态码精确流转实验

下面脚本围绕「暂存区 vs HEAD」「工作区 vs 暂存区」这两组关系做实验：先验证 `git restore --dry-run` 的真实退出码与报错，再在 HEAD 为 `v2` 时对文件分别从 `v1` 只恢复工作区、同时恢复暂存区+工作区、再恢复回 HEAD，打印每一步的文件内容和两列状态码，最后测试取消暂存新建文件和对未跟踪文件执行 restore 的真实结果。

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

printf 'version-1\n' > code.txt
git add code.txt
git commit -q -m "commit v1"
V1=$(git rev-parse HEAD)
printf 'version-2\n' > code.txt
git commit -q -am "commit v2"

echo "== 1. 验证 git restore 没有 --dry-run 选项（本机实测） =="
set +e
DRY_ERR=$(git restore --dry-run code.txt 2>&1)
DRY_RC=$?
set -e
echo "restore_dry_run_flag exit=$DRY_RC first_line=[$(printf '%s\n' "$DRY_ERR" | head -1)]"
[ "$DRY_RC" -ne 0 ]
[ "$(cat code.txt)" = "version-2" ]

echo "== 2. 只从旧版本恢复工作区（--source=v1） vs 同时恢复暂存区（--staged --worktree） =="
printf 'local-unstaged-change\n' > code.txt
git restore --source="$V1" code.txt
echo "worktree_only_restore content=$(cat code.txt) status_line=[$(git status --short code.txt)] staged_diff_empty=$(test -z "$(git diff --cached)" && echo yes || echo no)"
# 上面从 HEAD=v2 的暂存区恢复工作区到 v1，导致工作区与 HEAD 不同（显示 ' M' 未暂存修改）而暂存区与 HEAD 一致！
[ -z "$(git diff --cached)" ]
git status --short

git restore --source="$V1" --staged --worktree code.txt
echo "both_layers_restore content=$(cat code.txt) worktree_vs_index_diff_lines=$(git diff --numstat | wc -l | tr -d ' ')"
git status --short
# 工作区==暂存区==v1，但 HEAD 仍是 v2，所以相对 HEAD 是「已暂存修改 M 」！
[ "$(cat code.txt)" = "version-1" ]
[ -z "$(git diff)" ]
[ -n "$(git diff --cached --name-only)" ]

echo "== 3. 恢复回当前 HEAD 版本让状态彻底干净，并测试取消暂存新建文件后磁盘内容仍在 =="
git restore --source=HEAD --staged --worktree code.txt
[ -z "$(git status --porcelain)" ]
echo "brand-new-file-content" > brand-new.txt
git add brand-new.txt
git restore --staged brand-new.txt
echo "unstage_new_file status=[$(git status --short brand-new.txt)] disk_content=[$(cat brand-new.txt)]"
[ "$(cat brand-new.txt)" = "brand-new-file-content" ]

echo "== 4. 对未跟踪文件执行 git restore 的真实报错（restore 不会替你删未跟踪文件） =="
echo untracked > untracked.txt
set +e
UN_ERR=$(git restore untracked.txt 2>&1)
UN_RC=$?
set -e
echo "restore_on_untracked exit=$UN_RC msg=[$UN_ERR] file_still_there=$(test -f untracked.txt && echo yes || echo no)"
[ "$UN_RC" -ne 0 ]
[ -f untracked.txt ]

echo "== 5. --patch 非交互替代：--source 与路径限定精确恢复单个文件而不碰其他文件 =="
printf 'keep-other-change\n' > other.txt
git add other.txt
git commit -q -m "other base"
printf 'changed-other\n' > other.txt
git restore --worktree --source=HEAD other.txt
echo "other_restored=$(cat other.txt) brand_new_untouched=$(cat brand-new.txt)"
echo "ALL_ASSERTIONS_PASSED"
```

下面是在 git 2.45.2.windows.1（Git Bash 本地仓库，专门验证 restore 两层标志组合与报错边界） 环境实测执行这段脚本后的真实输出（进程正常结束，退出码 0）：

```text
== 1. 验证 git restore 没有 --dry-run 选项（本机实测） ==
restore_dry_run_flag exit=129 first_line=[error: unknown option `dry-run']
== 2. 只从旧版本恢复工作区（--source=v1） vs 同时恢复暂存区（--staged --worktree） ==
worktree_only_restore content=version-1 status_line=[ M code.txt] staged_diff_empty=yes
 M code.txt
both_layers_restore content=version-1 worktree_vs_index_diff_lines=0
M  code.txt
== 3. 恢复回当前 HEAD 版本让状态彻底干净，并测试取消暂存新建文件后磁盘内容仍在 ==
unstage_new_file status=[?? brand-new.txt] disk_content=[brand-new-file-content]
== 4. 对未跟踪文件执行 git restore 的真实报错（restore 不会替你删未跟踪文件） ==
restore_on_untracked exit=1 msg=[error: pathspec 'untracked.txt' did not match any file(s) known to git] file_still_there=yes
== 5. --patch 非交互替代：--source 与路径限定精确恢复单个文件而不碰其他文件 ==
other_restored=keep-other-change brand_new_untouched=brand-new-file-content
ALL_ASSERTIONS_PASSED
```

第 1 步证实：`git restore --dry-run code.txt` 返回 `exit=129`，错误原文是 ``error: unknown option `dry-run'``，文件内容保持 `version-2` 未被触碰。第 2 步三组状态对照是理解 `git status --short` 的最佳教材：① 只执行 `git restore --source=v1 code.txt`（默认只动工作区，来源指定为旧版 v1），此时工作区是 `version-1`、暂存区还是 `HEAD(v2)`，所以状态是 `[ M code.txt]`（第 2 列 M：工作区比暂存区旧/不同）且 `staged_diff_empty=yes`；② 加 `--staged --worktree` 同时恢复两层后，工作区与暂存区内容完全一致（`worktree_vs_index_diff_lines=0`），但因为两者都是旧版 `v1` 而 `HEAD` 是 `v2`，`git status --short` 变成了 `M  code.txt`（第 1 列 M：暂存区相对 HEAD 有一笔「改回 v1」的已暂存修改！）——很多老手用 `git checkout HEAD~1 -- file` 其实就是触发了这个 `M ` 状态；③ 再执行 `--source=HEAD --staged --worktree` 让三层归位，`git status --porcelain` 彻底变空。第 3 步新建文件 `brand-new.txt` 经 `add` 后执行 `--staged` 撤出，状态变成 `??` 而磁盘内容完整保留；第 4 步对未跟踪 `untracked.txt` 执行普通 restore 报 `exit=1`（`did not match any file(s) known to git`）且文件仍在磁盘上——restore 不会删未跟踪文件。

## 实战中的取舍与相邻方案

`git restore` 把旧版 `checkout` 里「恢复工作区」和「恢复暂存区」两件事拆成了显式开关，关键是用前看清 `--source` 默认值。

- 只是不想 `git add` 了想取消暂存但保留代码修改：`git restore --staged <文件>` 只动索引，工作区原样保留，最安全常用。
- 想把工作区文件恢复成最近一次 commit 的样子（丢弃本地未保存修改）：必须显式加 `--source=HEAD`（或 `git checkout -- <文件>`），因为默认无 `--source` 时是从暂存区恢复。
- 想把某个文件恢复到历史某个旧版本并同时放进暂存区：写 `git restore --source=<旧SHA> --staged --worktree <文件>`；恢复后相对新 HEAD 会显示为已暂存修改（`M `），符合预期。
- 只想恢复文件里某几段代码而不整文件覆盖：用 `git restore -p`（patch 模式逐块选择 y/n）；想「先预览会改啥」别找 `--dry-run`（它不支持），先看 `git diff`。
