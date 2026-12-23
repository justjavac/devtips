---
title: git format-patch 与 apply/am：离线补丁传递与作者保留
slug: git-format-patch-apply
summary: git format-patch 导出带提交说明的补丁，git am 保留作者创建提交，git apply 只改工作区。
category: git-github
tools:
- git
toolVersion: git 2.45.2 (Windows)
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- git
- git-workflow
---

有些代码传递场景没有 GitHub/GitLab 可用：涉密内网物理隔离、给对方发两个还没整理进正式仓库的实验性修复、或者外网改好后通过审查介质拷入内网。这时用 `.patch` 文件走离线补丁就是最标准的 Git 原生方案。

`format-patch`、`apply`、`am` 三个命令名字很像但结果完全不同，这篇在本地两个独立仓库之间实测它们的效果。

## 操作与核心参数

先分清「只把代码改动放进工作区」还是「连提交和作者一起搬过来」：

```bash
# 导出最近 2 笔提交为独立补丁文件
git format-patch -2 -o patches/

# 方式一：只应用到工作区（适合需要自己改完再 commit 的场景）
git apply --check patches/0001.patch && git apply patches/0001.patch

# 方式二：按补丁序列创建提交，保留原作者与说明
git am patches/*.patch
```

| 命令 / 参数 | 作用 | 结果差异 |
|---|---|---|
| `git format-patch -N` | 导出最近 N 笔提交的补丁文件 | 每个提交生成一个 `000X-标题.patch`（含邮件头与说明） |
| `git format-patch A..B` | 导出区间补丁 | 不包含 A 本身；输出文件列表供核对 |
| `git apply --stat` / `--summary` | 查看补丁文件统计或文件增删概要 | 纯查看不改工作区 |
| `git apply --check` | 预检补丁能否干净打上 | 成功返回 0、失败返回 1，且不写任何文件 |
| `git apply` | 把补丁应用到工作区文件 | 默认不碰暂存区和 HEAD（除非加 `--index` 同时更新暂存区） |
| `git am` | 应用 format-patch 补丁并提交 | 保留作者、日期、提交说明；失败可用 `--abort` 完整回滚 |

## 本机实测：导出 2 个补丁并在另一份克隆里用 `git am` 还原提交

源仓库先建基础提交再做两笔提交，导出最近 2 个补丁文件。接着 clone 一份仓库并回退 2 个提交到基础状态（模拟目标机器还没这两笔代码），运行 `git am` 应用全部补丁文件。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`bash demo.sh`），你可以直接复制保存后运行复现：

```bash
set -euo pipefail
exec 2>&1
export LC_ALL=C GIT_PAGER=cat
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
export GIT_AUTHOR_NAME="Original Dev" GIT_AUTHOR_EMAIL="orig@example.com"
export GIT_COMMITTER_NAME="Original Dev" GIT_COMMITTER_EMAIL="orig@example.com"

WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"

git init -q -b main source
cd source
git config commit.gpgsign false
echo "readme" > README.md
git add README.md
git commit -q -m "chore: base project"
echo "v1" > app.txt
git add app.txt
git commit -q -m "feat: initial file"
echo "v2 fix" > fix.txt
git add fix.txt
git commit -q -m "fix: add hotfix note"

git format-patch -2 -o ../patches
cd "$WORK"

git clone -q source target
cd target
git config commit.gpgsign false
git reset -q --hard HEAD~2
git am ../patches/*.patch >/dev/null

echo "== 应用补丁后的提交历史 =="
git log --oneline
echo "file_content_check: $(cat fix.txt)"
```

在干净临时目录中执行 `bash demo.sh` 的真实输出如下（本次执行退出码为 0）：

```text
../patches/0001-feat-initial-file.patch
../patches/0002-fix-add-hotfix-note.patch
== 应用补丁后的提交历史 ==
25762b9 fix: add hotfix note
7aed604 feat: initial file
d92314c chore: base project
file_content_check: v2 fix
```

![git format-patch 与 apply/am：离线补丁传递与作者保留 终端实测输出截图](/images/git-format-patch-apply-output.png)

输出显示生成了 `../patches/0001-feat-initial-file.patch` 和 `../patches/0002-fix-add-hotfix-note.patch`（`-o ../patches` 相对路径输出干净无临时路径噪音）。在目标仓库 `git am` 之后，`git log --oneline` 顶部恢复了 `fix: add hotfix note` 和 `feat: initial file` 两笔提交，`fix.txt` 文件内容也是正确的 `v2 fix`。

## 常见报错与排查对照

离线打补丁最常见的失败原因集中在路径、格式和换行污染：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 `git diff` 导出的 `.diff` 文件喂给 `git am` 报错或不创建提交 | `git diff` 只含纯代码差异，没有邮件头与提交说明，`git am` 只识别邮件格式的补丁 | 纯 diff 文件用 `git apply` 应用；需要连提交一起搬用 `git format-patch` 生成补丁配 `git am` |
| `git apply` 报 `error: patch failed: ...` 退出码 1 | 目标文件上下文行与补丁预期不一致（分支基点不同、已打过该补丁、代码被别人改过） | 先 `git apply --check` 预检；上下文轻微偏移可尝试 `git apply --3way` 三方合并（需本地对象库有对应 blob） |
| 补丁路径 `a/foo/bar.c` 打到了错误的子目录下或找不到文件 | `git apply` 默认剥掉路径第 1 层（`-p1`，对应 `a/`、`b/` 前缀）；自定义生成补丁或跨目录移动代码时剥层不匹配 | 用 `-p0`/`-p2` 调整剥掉的目录层数，或用 `--directory=目标子目录` 指定统一落点 |
| 补丁文件通过邮件客户端转发后空白行变化，打补丁报 corrupt patch 或上下文不匹配 | 邮件传输折叠了行尾空格或改了 CRLF 换行 | 用 `git apply --whitespace=fix` 尝试容忍并修正空白（需人工核查结果），重要代码尽量直接传原始文件而非粘贴文本 |
| `git am` 中途冲突后想彻底退出，直接手动 checkout 留下 `rebase-apply` 状态，后续 commit 报错 | `git am` 序列处于中断执行中（`.git/rebase-apply` 记录状态），手动改文件不清除状态机 | 想放弃本次序列执行 `git am --abort`（下方实测 HEAD 与工作区都精确还原）；想接着修好执行 `git add` 后 `git am --continue` |

## 进阶实战：对比 `git apply` 与 `git am` 行为、原子预检与 `--abort` 恢复

下面脚本准备一份单行修改补丁，在目标克隆上先后对比 `git apply`（工作区变但提交数不变）与 `git am`（生成带原作者 Pat Author 的新提交），再验证重复打补丁时的 `apply --check` 保护，以及冲突 `git am` 后 `--abort` 能否完整退回原点。

```bash
set -euo pipefail
exec 2>&1
export LC_ALL=C GIT_PAGER=cat
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null

WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"

git init -q -b main repoA
cd repoA
git config commit.gpgsign false
printf 'alpha\nbeta\ngamma\n' > data.txt
git add data.txt
GIT_AUTHOR_NAME="Pat Author" GIT_AUTHOR_EMAIL="pat@example.com" GIT_COMMITTER_NAME="Pat Author" GIT_COMMITTER_EMAIL="pat@example.com" git commit -q -m "feat: base data"
printf 'alpha\nBETA-EDITED\ngamma\n' > data.txt
git -c user.name="Pat Author" -c user.email="pat@example.com" commit -q -am "fix: change beta line"
git format-patch -1 -o "$WORK/patches" >/dev/null
PATCH_FILE=$(ls "$WORK"/patches/*.patch)
cd ..

echo "== 1. git apply --stat 查看补丁摘要（不应用） =="
git apply --stat "$PATCH_FILE"

git clone -q repoA repoB
cd repoB
git config commit.gpgsign false
git reset -q --hard HEAD~1
echo "== 回退到 base 后对比 am 与 apply 的差异 =="
git apply "$PATCH_FILE"
echo "plain_git_apply worktree_changed=$(git diff --name-only | tr '\n' ' ') new_commits=$(git log --format='%s' -1)"
git checkout -q -- data.txt

git am "$PATCH_FILE" >/dev/null
echo "git_am commit_subject=[$(git log -1 --format='%s')] author=[$(git log -1 --format='%an <%ae>')]"
[ "$(git log -1 --format='%an')" = "Pat Author" ]
[ "$(cat data.txt | sed -n '2p')" = "BETA-EDITED" ]

echo "== 2. 在已包含补丁的树上再执行 git apply --check 预检 =="
set +e
CHECK_OUT=$(git apply --check "$PATCH_FILE" 2>&1)
CHECK_RC=$?
set -e
echo "apply_check_on_already_patched exit=$CHECK_RC msg=[$(echo "$CHECK_OUT" | head -1)]"
echo "worktree_still_clean_after_failed_check=$([ -z "$(git status --porcelain)" ] && echo yes || echo no)"
[ "$CHECK_RC" -ne 0 ]
[ -z "$(git status --porcelain)" ]

echo "== 3. 冲突补丁用 git am 中断并 --abort 干净回滚 =="
printf 'conflicting content\n' > data.txt
git commit -q -am "diverge data.txt"
HEAD_BEFORE_AM=$(git rev-parse HEAD)
set +e
git am "$PATCH_FILE" >/dev/null 2>&1
AM_RC=$?
set -e
echo "conflicting_am_exit=$AM_RC AM_in_progress=$(test -d .git/rebase-apply && echo yes || echo no)"
[ "$AM_RC" -ne 0 ]
git am --abort
echo "after_am_abort head_restored=$([ "$(git rev-parse HEAD)" = "$HEAD_BEFORE_AM" ] && echo yes || echo no) worktree_clean=$([ -z "$(git status --porcelain)" ] && echo yes || echo no)"
[ "$(git rev-parse HEAD)" = "$HEAD_BEFORE_AM" ]
echo "ALL_ASSERTIONS_PASSED"
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
== 1. git apply --stat 查看补丁摘要（不应用） ==
 data.txt |    2 +-
 1 file changed, 1 insertion(+), 1 deletion(-)
== 回退到 base 后对比 am 与 apply 的差异 ==
plain_git_apply worktree_changed=data.txt  new_commits=feat: base data
git_am commit_subject=[fix: change beta line] author=[Pat Author <pat@example.com>]
== 2. 在已包含补丁的树上再执行 git apply --check 预检 ==
apply_check_on_already_patched exit=1 msg=[error: patch failed: data.txt:1]
worktree_still_clean_after_failed_check=yes
== 3. 冲突补丁用 git am 中断并 --abort 干净回滚 ==
conflicting_am_exit=128 AM_in_progress=yes
after_am_abort head_restored=yes worktree_clean=yes
ALL_ASSERTIONS_PASSED
```

输出对比很清楚：`git apply` 后 `worktree_changed=data.txt` 但 `HEAD` 提交标题仍是 `feat: base data`；换成 `git am` 后生成新提交 `commit_subject=[fix: change beta line]`、作者为 `author=[Pat Author <pat@example.com>]`。在已打补丁代码上 `git apply --check` 返回 `exit=1`（`error: patch failed`）且 `worktree_still_clean_after_failed_check=yes`——检查失败零副作用。冲突 `git am` 返回 `128` 并进入中断状态，执行 `git am --abort` 后 `head_restored=yes worktree_clean=yes`。

## 注意事项与适用边界

- 包含二进制文件的补丁：涉及图片、字体等二进制改动时用 `git format-patch`（默认带 `--binary`）生成，不要用不支持二进制 patch 的简单文本 diff 工具。
- 新增文件模式保留：format-patch 补丁里记录了 `new file mode 100755` 等文件权限位，`git am`/`git apply` 在类 Unix 系统会保留可执行位（Windows NTFS 下由 Git 的 `core.fileMode` 配置处理）。
- 批量补丁顺序：一次给 `git am` 传通配符 `patches/*.patch` 时 shell 按文件名排序展开，`0001`、`0002` 编号补零保证顺序正确——这也是 format-patch 文件名前缀补零的设计用意。
- 辅助查看补丁内容：正式 `am` 前先用 `git apply --stat` 看改动文件规模，或用 `git apply --numstat` 拿机器可读增删行数做审计。

