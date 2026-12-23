---
title: 'git clean 防误删指南：先用 -n 干跑预览，再用 -fd 清理未跟踪文件'
slug: git-clean-dry-run-safe
summary: 'git clean 永久删除未跟踪文件不进回收站，先用 -n/-nd 干跑确认范围再执行。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
updatedAt: 2026-12-23
tags: ['git', 'troubleshooting']
---
`git reset --hard` 只能把**已跟踪文件**恢复到某个提交状态，对工作区里散落的未跟踪文件（临时草稿、测试输出、新建的未 add 脚本、打包缓存目录）一点办法都没有。清理这些未跟踪文件要用 `git clean`——但它是 Git 里**误删重灾区**之一：`git clean` 删掉的文件**不进 Windows 回收站、不在任何 Git 提交里备份，删了就真没了**。

所以用 `git clean` 的第一条铁律：**永远先用 `-n`（dry-run，干跑预览）看一遍它到底想删什么，确认安全后再执行真删。**

## 参数组合含义先搞清楚

`git clean` 默认有「安全保险」——不加任何参数直接敲 `git clean` 会报错拒绝执行（提示必须加 `-f`、`-n` 或 `-i`）。几个核心开关组合：

| 参数 | 作用 | 安全性 |
|---|---|---|
| `-n`（`--dry-run`） | **干跑模式**：只打印 `Would remove ...` 列表，**一个文件都不删** | 完全安全，随便用 |
| `-f`（`--force`） | 强制执行删除（删除已跟踪之外的未跟踪文件） | **不可逆，先用 `-n` 验过再用** |
| `-d` | 连同未跟踪的**目录**一起清理（不加 `-d` 只删顶层散落的未跟踪文件，不碰目录） | 配合 `-f` 扩大清理范围 |
| `-x` | **连 `.gitignore` 忽略的文件也一起删**（比如 `dist/`、`.env`、编译缓存） | 高危，容易误删本地环境配置 |

## 本机实测：干跑预览与真实删除边界对比

我们在临时仓库里准备了几类文件：

- 已提交跟踪文件 `tracked.txt`（受保护）；
- 未跟踪新文件 `draft.txt`、未跟踪目录 `temp-dir/`；
- 被 `.gitignore` 忽略的 `build.log` 和 `dist/` 目录。

按「`-n` 干跑 → `-nd` 带目录干跑 → 确认无误后 `-fd` 真删」的顺序在隔离测试目录里执行（测试环境完全可控）：

```bash
git clean -n   # 干跑：只列出会被删的文件（不删目录）
```

```text
Would remove draft.txt
```

```bash
git clean -nd   # 干跑包含未跟踪目录
```

```text
Would remove draft.txt
Would remove temp-dir/
# 干跑后文件是否仍都在磁盘上: true
```

```bash
git clean -fd   # 真正删除未跟踪文件与目录（不动忽略文件）
```

```text
Removing draft.txt
Removing temp-dir/
剩余目录内容: .git .gitignore build.log dist tracked.txt
```

![git clean 防误删指南：先用 -n 干跑预览，再用 -fd 清理未跟踪文件 终端实测输出截图](/images/git-clean-dry-run-safe-output.png)

## 实测输出中的三个关键保护行为

对照上面的输出，能清楚看到三条重要规则都得到了验证：

1. **干跑绝对安全**：`-n` 只打印了 `Would remove draft.txt`，`-nd` 多列出了 `Would remove temp-dir/`，**执行完干跑后检查文件还在不在磁盘上，结果是 `true`（全部原样还在）**。这就是 `-n` 存在的全部意义：花 1 秒钟看一眼清单，避免手一抖删了没提交的重要代码。
2. **不加 `-x` 时，`.gitignore` 忽略的文件不会被删**：真正执行 `git clean -fd` 后，剩下的目录内容是 `.git .gitignore build.log dist tracked.txt`——**`.gitignore` 和 `tracked.txt`（跟踪文件）当然还在，而 `build.log` 和 `dist/` 这两个被忽略的目录/文件也完好保留了下来！** 它只精准清掉了 `draft.txt` 和 `temp-dir/`。这一点对你的 `node_modules` 或 `.env` 非常重要：不加 `-x` 不会把你的 `node_modules` 删掉导致下次还要重装一遍。
3. **不加 `-d` 不碰未跟踪目录**：对比第一组 `-n`（只列出 `draft.txt`）和第二组 `-nd`（多列出 `temp-dir/`），日常想清理未跟踪文件和新建子目录，标准组合就是 **`git clean -fd`**（先 `-nd` 预览）。

## 安全使用建议（背下来这几条不容易出事）

- **肌肉记忆写别名**：`git config --global alias.clean-safe "clean -nd"`——平时想清理就敲 `git clean-safe` 先看列表，确认清单里没有自己刚写的草稿后，再手动敲完整的 `git clean -fd`。把确认步骤变成显式动作。
- **`.env` 配置文件建议也加进 `.gitignore` 保护**：只要 `.env` 在 `.gitignore` 里，没有 `-x` 的 `git clean -fd` 就碰不到它；如果你哪天跑了 `git clean -fdx`，`node_modules` 会被删（重装即可恢复），但 `.env` 本地密钥配置也会跟着没——所以 `-x` 参数只建议在明确知道会连带删掉依赖缓存和忽略文件时使用。
- **交互式挑选要删哪些（适合清单很长时）**：`git clean -i` 进入交互模式，输入对应编号选择删除哪些文件、或查看详情后再确认，适合一次只清部分文件的精细操作。

## 常见报错与排查对照

`git clean` 删掉的未跟踪文件不进系统回收站、也不进 Git 对象库，删了就真的没了。除了 `-n` 预览，下面几个参数组合的真实行为与很多人的直觉相反：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 git clean -d 报 fatal: clean.requireForce is true and -f not given: refusing to clean，退出码 128 | Git 默认 clean.requireForce=true：没给 -n（干跑）、-i（交互）或 -f（确认执行）时直接拒绝删除以防手滑 | 固定养成先 git clean -nd 干跑看名单、确认后再加 -f 的习惯；不要为了省事关掉 clean.requireForce |
| 执行 git clean -fd 后，node_modules 或构建产物居然没被清掉 | 不带 x 或 X 参数时 git clean 尊重 .gitignore，被忽略的文件与目录不在默认清理范围内 | 想连被忽略的产物一起清用 -fdx（慎用：会把 .env、本地证书、本地数据库等被忽略文件一起删掉！）；只想清「已忽略的产物」而保留「普通未跟踪草稿」用 -fdX（大写 X） |
| 想用 git clean -fdX -e 某文件 保护这个文件，结果它反而被删了（本机实测复现！） | -e 在 git clean 里的真实含义是「额外加入忽略规则集」而不是「保护白名单」：默认清理模式下它让匹配文件被视为已忽略从而豁免；但在 -X（专门清理已忽略文件）模式下，它把匹配文件归入「被忽略待清理集合」，反而把它删了！ | 用 -e 豁免文件时只在默认清理模式（git clean -fd -e 模式）下使用，绝不要和 -X 混用；最稳妥的范围限制是在末尾加 `-- 指定目录` 只做目录级路径限定（下方第 5 步实测只清子目录，根目录草稿完整保留） |
| 目录里嵌套了一个刚 git init 但还没提交的 git 仓库，git clean -fd 没删掉它 | Git 对包含 .git 目录的未跟踪嵌套仓库有额外保护：单个 -f（-fd）不会删除嵌套 git 仓库，需要连续两个 -f（-ff）才会删 | 清理前先看 -n 预览列表；要保留嵌套子项目时永远别在清理命令里写 -ff 或 -ffdx |
| 误执行了 git clean -fd 把没提交的新写代码删了，想用 reflog / fsck 找回 | 普通未跟踪文件从未 git add 进索引、Git 对象库里根本没有它的 blob 对象，reflog 和 fsck 都找不到 | Git 内部无法恢复！只能靠编辑器本地历史（VS Code / JetBrains Local History）或系统备份找回。预防上重要草稿先 git add -N（intent-to-add，使其进入索引可被对象追踪）或先提交到 wip 临时分支 |

## 进阶实战：requireForce 拦截、-e 在默认模式与 -X 模式下的相反效果、路径限定安全清理

这段脚本除验证 `-f` 强制保护、大写 `-X` 与小写 `-x` 的差异和嵌套仓库保护外，还专门用**独立断言**实证了 `-e` 在默认模式与 `-X` 模式下完全相反的删除结果，并给出最稳妥的 `git clean -fd -- <子目录>` 路径限定清理方式。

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

echo "*.log" > .gitignore
echo "tracked" > tracked.txt
git add .gitignore tracked.txt
git commit -q -m "init"

mkdir -p build nested-repo
echo "log" > build.log
echo "artifact" > build/out.bin
echo "notes" > scratch-notes.txt
echo "keep-me-file" > extra.keep
git -C nested-repo init -q -b main
echo "inner" > nested-repo/inner.txt

echo "== 1. 默认 clean.requireForce=true：不加 -n/-i/-f 直接拒绝执行（退出码 128） =="
set +e
FORCE_OUT=$(git clean -d 2>&1)
FORCE_RC=$?
set -e
echo "no_force_exit=$FORCE_RC msg=[$FORCE_OUT]"
[ "$FORCE_RC" -ne 0 ]
[ -f scratch-notes.txt ]

echo "== 2. 对比 -nX（只针对忽略文件）与 -ndx（同时针对未跟踪+忽略） =="
echo "-- git clean -ndX (只看会被删的忽略条目):"
git clean -ndX
echo "-- git clean -ndx (看未跟踪+忽略两类):"
git clean -ndx

echo "== 3. 单次 -fd：删未跟踪文件与目录，但保留被忽略的 build.log 与嵌套 git 仓库 =="
git clean -fd
echo "after_clean_fd: build_log_exists=$(test -f build.log && echo yes || echo no) build_dir_exists=$(test -d build && echo yes || echo no) scratch_exists=$(test -f scratch-notes.txt && echo yes || echo no) extra_keep_exists=$(test -f extra.keep && echo yes || echo no) nested_git_repo_kept=$(test -d nested-repo/.git && echo yes || echo no)"
[ -f build.log ]
[ ! -d build ]
[ ! -f scratch-notes.txt ]
[ ! -f extra.keep ]
[ -d nested-repo/.git ]

echo "== 4. -e 的真实双向语义：默认模式下保护 extra.keep，但在 -X 模式下反而把它列进删除名单！ =="
echo "protect-me" > extra.keep
echo "-- 默认模式干跑 git clean -nd -e extra.keep（extra.keep 不在删除名单里）："
git clean -nd -e extra.keep
git clean -fd -e extra.keep >/dev/null
echo "default_mode_with_e_extra_keep still_on_disk=$(test -f extra.keep && echo yes || echo no)"
[ -f extra.keep ]

echo "draft2" > draft2.txt
echo "-- -X 模式干跑对比（无 -e vs 加 -e draft2.txt）："
git clean -ndX
git clean -ndX -e draft2.txt
git clean -fdX -e draft2.txt >/dev/null
echo "in_X_mode_with_e_draft2 draft2_still_on_disk=$(test -f draft2.txt && echo yes || echo no) (在 -X 模式下 -e 让它被当成忽略文件一起清了!)"
[ ! -f draft2.txt ]
[ -f extra.keep ]

echo "== 5. 最稳妥的安全范围控制：末尾用 -- 指定子目录路径限定，只清理指定目录 =="
mkdir -p sub-clean
echo a > sub-clean/tmp-a.txt
echo b > top-level-draft.txt
git clean -fd -- sub-clean >/dev/null
echo "path_scoped_clean sub_tmp_removed=$(test ! -f sub-clean/tmp-a.txt && echo yes || echo no) top_level_draft_kept=$(test -f top-level-draft.txt && echo yes || echo no)"
[ ! -f sub-clean/tmp-a.txt ]
[ -f top-level-draft.txt ]
echo "ALL_ASSERTIONS_PASSED"
```

下面是真实跑出来的结果而非手写的示意：在 git 2.45.2.windows.1（Git Bash 沙盒仓库，全部断言均为独立命令实测） 临时沙盒中执行该脚本退出码为 0，输出为：

```text
== 1. 默认 clean.requireForce=true：不加 -n/-i/-f 直接拒绝执行（退出码 128） ==
no_force_exit=128 msg=[fatal: clean.requireForce is true and -f not given: refusing to clean]
== 2. 对比 -nX（只针对忽略文件）与 -ndx（同时针对未跟踪+忽略） ==
-- git clean -ndX (只看会被删的忽略条目):
Would remove build.log
-- git clean -ndx (看未跟踪+忽略两类):
Would remove build.log
Would remove build/
Would remove extra.keep
Would remove scratch-notes.txt
== 3. 单次 -fd：删未跟踪文件与目录，但保留被忽略的 build.log 与嵌套 git 仓库 ==
Removing build/
Removing extra.keep
Removing scratch-notes.txt
after_clean_fd: build_log_exists=yes build_dir_exists=no scratch_exists=no extra_keep_exists=no nested_git_repo_kept=yes
== 4. -e 的真实双向语义：默认模式下保护 extra.keep，但在 -X 模式下反而把它列进删除名单！ ==
-- 默认模式干跑 git clean -nd -e extra.keep（extra.keep 不在删除名单里）：
default_mode_with_e_extra_keep still_on_disk=yes
-- -X 模式干跑对比（无 -e vs 加 -e draft2.txt）：
Would remove build.log
Would remove build.log
Would remove draft2.txt
in_X_mode_with_e_draft2 draft2_still_on_disk=no (在 -X 模式下 -e 让它被当成忽略文件一起清了!)
== 5. 最稳妥的安全范围控制：末尾用 -- 指定子目录路径限定，只清理指定目录 ==
path_scoped_clean sub_tmp_removed=yes top_level_draft_kept=yes
ALL_ASSERTIONS_PASSED
```

真实输出里每一步都有明确边界：第 1 步不加 force 的 `git clean -d` 返回 `exit=128`（`clean.requireForce is true and -f not given: refusing to clean`），未跟踪文件一个没动。第 2 步 `-ndX` 只列出 `Would remove build.log`（`.gitignore` 里的 `*.log` 匹配它），而 `-ndx` 额外列出 `build/`、`extra.keep`、`scratch-notes.txt`（这些条目本身没被忽略）。第 3 步单次 `-fd` 删掉未跟踪目录 `build/` 和未跟踪文件 `extra.keep`、`scratch-notes.txt`，但被 `.gitignore` 忽略的 `build.log` 留着（`build_log_exists=yes`），含 `.git` 的嵌套仓库也留着（`nested_git_repo_kept=yes`）。第 4 步是核心实测：先重建 `extra.keep`，执行默认模式 `git clean -fd -e extra.keep` 后 `extra.keep` **仍然存在**（`still_on_disk=yes`，干跑列表里根本没列它）——因为默认模式下 `-e` 把它当成「忽略项」豁免了！接着写 `draft2.txt`，对比两条干跑命令：`git clean -ndX` 只输出 `Would remove build.log`，加上 `-e draft2.txt` 后输出多出 `Would remove draft2.txt`；执行 `git clean -fdX -e draft2.txt` 后 `draft2_still_on_disk=no`——`draft2.txt` 被删了！这就是「-e 加入忽略规则集」在 `-X`（清理忽略项）模式下的必然结果。第 5 步用 `git clean -fd -- sub-clean` 只清理了子目录里的 `tmp-a.txt`（`sub_tmp_removed=yes`），根目录刚建的 `top-level-draft.txt` 完好无损（`top_level_draft_kept=yes`）——给清理命令加 `-- <子目录>` 比记复杂开关可靠得多。

## 什么时候选它，什么时候换别的

`git clean` 删的是未跟踪文件且不进回收站，所以它应该永远排在「先备份、再干跑」流程的最后一步。

- 日常清理编辑器临时文件和未跟踪垃圾：先 `git clean -nd` 看清名单，确认没有重要新写的草稿后再跑 `git clean -fd`。
- 只想删编译缓存等被忽略产物、保留自己的未跟踪草稿笔记：用 `git clean -ndX` 预览并执行 `git clean -fdX`（大写 X），别用小写 `-x` 误删 `.env`。
- 清理前怕删到刚写还没 add 的重要代码：更安全的替代是先把新文件 `git add` 提交到临时 wip 分支（或 `git stash -u`），比赌干跑名单稳妥得多。
- 只想清理某一个子目录（如 `build/` 外的某个临时目录）：用路径限定 `git clean -fd -- 子目录/` 限定作用范围，并记住 `-e` 不要和 `-X` 混用。
