---
title: 'git check-ignore：查明某个文件为什么没被 Git 跟踪'
slug: git-check-ignore
summary: 'git check-ignore -v 直接告诉你是哪条 .gitignore 规则忽略了文件，附行号。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['git', 'troubleshooting']
---

明明刚建了一个配置文件，执行 `git status` 却死活看不到它；或者好不容易写进 `.gitignore` 的忽略规则就是不生效。靠肉眼对着几百行 `.gitignore` 猜规则，不如让 Git 自己告诉你答案。

## 实测记录：定位规则来源，并看穿「已跟踪文件」误区

在测试仓库 `.gitignore` 第一行写了 `*.log`，同时放了一个**新建未跟踪**的 `debug.log` 和一个之前用 `git add -f` **强制加入过版本库**的 `tracked.log`。分别用 `git check-ignore -v` 测试这两个文件，再看 `git status --short`：

```bash
git check-ignore -v debug.log
```

```text
.gitignore:1:*.log	debug.log
```

```bash
git status --short
```

```text

# 注：tracked.log 已被跟踪所以不出现在未跟踪列表；debug.log 被忽略未显示
```

![git check-ignore：查明某个文件为什么没被 Git 跟踪 终端实测输出截图](/images/git-check-ignore-output.png)

这组对比把「为什么 `.gitignore` 有时不灵」讲得最透彻：

1. `debug.log` 被忽略：`git check-ignore -v` 返回 `.gitignore:1:*.log`（Tab 分隔后面跟文件路径），清楚指出**命中的规则在 `.gitignore` 第 1 行**；
2. `git status --short` 里既没有 `debug.log`（被忽略隐藏了），也**没有显示 `tracked.log` 为未跟踪文件**——因为 `tracked.log` 之前被强制加入过 Git 跟踪，它已经是 tracked 状态；
3. **`.gitignore` 对已跟踪文件不生效**：如果你已经跟踪了一个文件再往 `.gitignore` 里加规则，`git status` 依然会继续追踪它每次修改。想让它真正被忽略，先把它从索引里移除（保留磁盘文件）：`git rm --cached tracked.log` 再提交；
4. `git check-ignore -v tracked.log` 对未忽略的路径**没有任何输出且退出码为 1**——所以判断「是否被忽略」也可以看退出码（0 表示被忽略，1 表示未被忽略），脚本里很方便。

如果 `check-ignore -v` 打印出来的规则来源不是项目的 `.gitignore`，而是 `.git/info/exclude` 或用户目录下的全局 excludes 文件，那就是全局配置在起作用——尤其当「为什么全组只有我的电脑忽略了某个文件」时，先查这两个位置。

## 排查「规则为什么不生效」的两个经典误区

### 误区 1：文件已经被 `git add` 跟踪了

`.gitignore` **只对尚未被 Git 跟踪的文件生效**。如果一个文件早就被提交过（tracked），后来才把它加进 `.gitignore`，`git status` 照样会追踪它的每次改动！

用下面命令区分「它到底是没被 ignore，还是已经被跟踪了」：

```bash
# 查询它有没有被忽略：没有任何输出且退出码为 1，说明它没被 ignore！
git check-ignore -v path/to/file

# 查询它是否已经被 Git 跟踪：有输出说明已被跟踪
git ls-files --error-unmatch path/to/file
```

如果确认已被跟踪，需要先从索引里移除（保留本地文件）：

```bash
git rm --cached path/to/file
git commit -m "chore: stop tracking ignored file"
```

### 误区 2：全局 gitignore 或仓库外的 exclude 在作怪

规则不一定只写在项目根目录的 `.gitignore` 里！它可能来自三个地方：

1. 各级子目录自己的 `.gitignore`；
2. 仓库里的 `.git/info/exclude`（仅本机生效、不提交到仓库，所以团队里只有你一个人出怪现象时先查它）；
3. 全局 `core.excludesFile`（通常在用户目录下，专门忽略 `.DS_Store`、`Thumbs.db`、编辑器临时文件）。

`git check-ignore -v` 的好处就是**把真实命中的文件路径直接打出来**——如果来源显示是 `/Users/.../.gitconfig` 指向的全局文件或 `.git/info/exclude`，你一眼就能定位，不用在项目里瞎找。

## 检查多条规则与目录

```bash
# 同时检查多个路径（只输出确实被忽略的，未被忽略的不会出现）
git check-ignore -v file1 file2 dir3/file4

# 非静默模式下看「所有匹配规则」而不只是最后生效的那一条（--no-index 不适用此处，用 debug 参数在特定版本支持，通用做法是 -v --non-matching）
git check-ignore -v --non-matching file.log
```

退出码约定也很简单：`0` 表示至少一个查询路径被忽略了，`1` 表示查询的路径**都未被忽略**，`128` 表示参数写错。在脚本里结合 `git check-ignore -q <路径>` 做条件判断非常方便。

## 常见报错与排查对照

这篇必须补充一个本机实测出来的大坑：**`git check-ignore -v` 的退出码和「文件是否真被忽略」在否定规则上不一致！** 先看对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 文件被 !pattern 反忽略（实际并未忽略），但 git check-ignore -v file 返回退出码 0，脚本据此误判文件被忽略 | 带 -v 时 git check-ignore 的语义偏向「找出最后命中的 exclude 规则」，否定规则（以 ! 开头）也算一次命中，所以返回 0 并打印 !规则；实测同一文件不加 -v 或用 -q 时退出码为 1 | 脚本里判断「是否被忽略」请用 git check-ignore -q -- <单个路径>（或 -z --stdin 不带 -v 解析布尔结果），不要拿 -v 的输出有无或退出码直接当真值判断！ |
| 写了 !重要文件.log 想取消忽略，文件还是被忽略 | 父目录本身已被忽略（如 logs/ 或 build/）时，Git 根本不会进入这个目录扫描文件，目录内的 ! 反忽略规则不会生效；若用 build/* 只忽略目录下内容则父目录没被忽略，! 可以生效 | 改成忽略目录内容但不忽略目录本身（写 build/* 而不是 build/），再写 !build/keep.txt；下方实测 ignored-dir/ + !ignored-dir/keep.txt 仍然被忽略而 build/keep.txt 能豁免 |
| 已经在 .gitignore 里加了规则，但文件照样出现在 git status 未跟踪或修改列表里 | 该文件之前已经被 git add / commit 跟踪了：.gitignore 只对「未跟踪文件」生效，不作用于已跟踪文件；另外规则写错拼写或正则通配符位置不对也不生效 | 对已跟踪又想忽略的文件执行 git rm --cached <路径> 后提交（保留本地文件只移出索引），再确认 git check-ignore -q 能匹配 |
| 仓库 .gitignore 没写这条规则，但文件还是被忽略了 | 规则可能来自子目录自己的 .gitignore、.git/info/exclude（只存在本机仓库不提交的忽略表），或全局 core.excludesFile 配置的忽略文件 | 用 git check-ignore -v 看输出第一列「来源文件:行号:规则内容」（实测能精确报出 .git/info/exclude:行号:secret.txt）；用 git config --get core.excludesFile 查全局忽略文件位置 |
| 脚本用 -z 解析输出报 fatal: -z only makes sense with --stdin（退出码 128） | git 2.45 的 -z 选项强制要求配合 --stdin 使用，不能直接把 -z 用在命令行参数列表上 | 先用 printf 生成 NUL 分隔的标准输入，再经管道交给 git check-ignore -z --stdin -v；此时输出是每条 4 个 NUL 字段（来源文件、行号、规则、路径），未命中时无输出 |

## 进阶实战：-v 与 -q 退出码差异实证、多级规则优先级与 -z 四元组解析

脚本同时准备了根目录 `.gitignore`（含 `!` 反忽略、目录排除 `dir/` 与 `dir/*` 对比）、子目录 `sub/.gitignore` 和仓库私有 `.git/info/exclude`，共 9 个测试文件。逐个对比 `-q` 的真实忽略状态，并实测展示 `-v` 在否定规则上的退出码陷阱和 `-z --stdin` 的标准 4 字段输出格式。

```bash
set -euo pipefail
exec 2>&1
export GIT_PAGER=cat PAGER=cat
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=core.hooksPath
export GIT_CONFIG_VALUE_0=/dev/null
export LC_ALL=C
WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
mkdir -p "$WORK/repo"
cd "$WORK/repo"
git init -q -b main

cat > .gitignore <<'EOF'
*.log
!keep.log
build/*
!build/keep.txt
ignored-dir/
!ignored-dir/keep.txt
EOF
mkdir -p sub build ignored-dir
cat > sub/.gitignore <<'EOF'
*.tmp
!special.tmp
EOF
echo "secret.txt" >> .git/info/exclude

touch app.log keep.log build/keep.txt build/drop.txt ignored-dir/keep.txt sub/x.tmp sub/special.tmp secret.txt other-unlisted.txt

echo "== 1. 真实忽略状态：用不带 -v 的退出码逐个查询 =="
for p in app.log keep.log build/keep.txt build/drop.txt ignored-dir/keep.txt sub/x.tmp sub/special.tmp secret.txt other-unlisted.txt; do
  set +e
  git check-ignore -q -- "$p"
  rc=$?
  set -e
  state=no
  [ "$rc" -eq 0 ] && state=yes
  echo "is_ignored $p = $state (exit=$rc)"
done

[ "$(git check-ignore -q app.log; echo $?)" -eq 0 ]
! git check-ignore -q keep.log
! git check-ignore -q build/keep.txt
git check-ignore -q build/drop.txt
git check-ignore -q ignored-dir/keep.txt
! git check-ignore -q sub/special.tmp
git check-ignore -q secret.txt
! git check-ignore -q other-unlisted.txt

echo "== 2. 关键陷阱：加 -v 后命中 ! 否定规则也会返回退出码 0！ =="
set +e
V_OUT=$(git check-ignore -v keep.log)
RC_V=$?
set -e
echo "git_check_-v_keep.log exit=$RC_V line=[$V_OUT] (注意实际并未被忽略，退出码却是 0！)"
[ "$RC_V" -eq 0 ]

echo "== 3. -v -n 输出未命中路径的 :: 分隔行 =="
set +e
NM_OUT=$(git check-ignore -v -n other-unlisted.txt app.log)
RC_NM=$?
set -e
printf '%s\n' "$NM_OUT"
echo "batch_exit_with_ignored_path_included=$RC_NM (批量查询里含被忽略的 app.log 所以整体为 0，未命中的行用 :: 前缀区分)"
printf '%s\n' "$NM_OUT" | grep -q '^::'
[ "$RC_NM" -eq 0 ]

echo "== 4. -z 必须配合 --stdin：按 4 个 NUL 字段一组读取（源文件/行号/规则/路径） =="
printf '%s\0' "my file.log" keep.log | git check-ignore -z --stdin -v > records.bin
rec_count=0
while IFS= read -r -d '' src && IFS= read -r -d '' ln && IFS= read -r -d '' pat && IFS= read -r -d '' path; do
  rec_count=$((rec_count + 1))
  echo "nul_record path=[$path] rule_from=[$src line $ln] pattern=[$pat]"
done < records.bin
echo "nul_record_count=$rec_count"
[ "$rec_count" -eq 2 ]

echo "== 5. 仓库外路径报 fatal 退出码（>1） =="
set +e
OUT_OUT=$(git check-ignore ../outside.txt 2>&1)
RC_OUT=$?
set -e
echo "outside_repo exit=$RC_OUT msg=[${OUT_OUT% at *}]"
[ "$RC_OUT" -gt 1 ]
echo "ALL_ASSERTIONS_PASSED"
```

实测运行记录（git 2.45.2.windows.1（Git Bash 本地仓库实测 .gitignore、子目录 .gitignore 与 .git/info/exclude），退出码 0）——下面这段输出来自真实执行结果，可直接对照脚本各步逻辑看：

```text
== 1. 真实忽略状态：用不带 -v 的退出码逐个查询 ==
is_ignored app.log = yes (exit=0)
is_ignored keep.log = no (exit=1)
is_ignored build/keep.txt = no (exit=1)
is_ignored build/drop.txt = yes (exit=0)
is_ignored ignored-dir/keep.txt = yes (exit=0)
is_ignored sub/x.tmp = yes (exit=0)
is_ignored sub/special.tmp = no (exit=1)
is_ignored secret.txt = yes (exit=0)
is_ignored other-unlisted.txt = no (exit=1)
== 2. 关键陷阱：加 -v 后命中 ! 否定规则也会返回退出码 0！ ==
git_check_-v_keep.log exit=0 line=[.gitignore:2:!keep.log	keep.log] (注意实际并未被忽略，退出码却是 0！)
== 3. -v -n 输出未命中路径的 :: 分隔行 ==
::	other-unlisted.txt
.gitignore:1:*.log	app.log
batch_exit_with_ignored_path_included=0 (批量查询里含被忽略的 app.log 所以整体为 0，未命中的行用 :: 前缀区分)
== 4. -z 必须配合 --stdin：按 4 个 NUL 字段一组读取（源文件/行号/规则/路径） ==
nul_record path=[my file.log] rule_from=[.gitignore line 1] pattern=[*.log]
nul_record path=[keep.log] rule_from=[.gitignore line 2] pattern=[!keep.log]
nul_record_count=2
== 5. 仓库外路径报 fatal 退出码（>1） ==
outside_repo exit=128 msg=[fatal: ../outside.txt: '../outside.txt' is outside repository]
ALL_ASSERTIONS_PASSED
```

第 1 步真实忽略状态用 `-q` 测得非常准确：`keep.log`、`build/keep.txt`、`sub/special.tmp` 因为 `!` 反忽略规则存在而 `is_ignored=no`（退出码 1）；`ignored-dir/keep.txt` 尽管后面写了 `!ignored-dir/keep.txt`，因为父目录 `ignored-dir/` 被整体忽略，它仍然是 `is_ignored=yes`；而 `build/keep.txt` 能豁免是因为用的是 `build/*`（忽略目录内容而不忽略目录本身）；`secret.txt` 命中了 `.git/info/exclude` 也是 `yes`。第 2 步是全文最该记住的坑：`git check-ignore -v keep.log` 返回了 **`exit=0`** 并打印 `.gitignore:2:!keep.log keep.log`——尽管 `keep.log` 明明没有被忽略！第 3 步 `-v -n` 对完全没匹配规则的 `other-unlisted.txt` 输出了 `::` 分隔行，且因为批量列表里包含 `app.log` 这个真被忽略的文件，整体退出码为 `0`。第 4 步把 `-z` 改为 `-z --stdin` 后正常输出：每条记录严格由 4 个 NUL 分隔字段组成（`源文件`、`行号`、`规则`、`路径`），含空格路径 `my file.log` 完整无损解析，两条记录 `nul_record_count=2`。最后查询仓库外路径 `../outside.txt` 得到 `exit=128` 的 fatal 错误。

## 使用建议与替代方案

排查「文件为什么被忽略」时先分清「规则匹配」和「真实被忽略」——`-v` 看见规则不等于文件被忽略。

- 想知道某文件被哪条规则忽略：交互查看用 `git check-ignore -v` 看来源文件与行号最直接（还能识别 `.git/info/exclude` 和子目录 `.gitignore`）。
- 在脚本里批量判断文件是否被忽略：用不带 `-v` 的 `git check-ignore -q <单路径>` 退出码（0=忽略，1=未忽略），避免 `!` 反忽略规则导致 `-v` 误报退出码 0。
- 规则加了 `git status` 还是不生效：先用 `git ls-files --error-unmatch <文件>` 确认是否已被跟踪；已跟踪文件要 `git rm --cached` 移出索引后才受 ignore 约束。
- 改了大量 `.gitignore` 规则做批量自查：用 `git status --ignored --short` 总览全局变化，再对个别争议文件单独用 `check-ignore` 定位具体行号。
