---
title: git shortlog 贡献统计与发版摘要：区间、mailmap 与合并
slug: git-shortlog
summary: git shortlog 按作者统计提交数或分组列提交标题，配合 tag 区间与 mailmap 生成发版清单。
category: git-github
tools:
- git
toolVersion: git 2.45.2 (Windows)
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- git
- github
- cli
---

写月度汇报、版本发布说明（Release Notes）或者盘点某两个版本之间谁改了什么，很多人还在手动翻 GitHub 提交列表复制标题。Git 自带的 `git shortlog` 就是专门做「按作者汇总提交」的工具。

不过它的输出格式受 `-s`、`-e`、区间和 `.mailmap` 影响很大，参数组合不同结果差别很大。这篇用可控的多作者历史实测每个参数的实际输出。

## 操作与核心参数

日常写脚本最推荐显式带上 revision 参数（如 `HEAD` 或 `v1.0..HEAD`）：

```bash
git shortlog -sne HEAD              # 按提交次数排序并显示邮箱
git shortlog --format='%s' v1.0..HEAD   # 按作者分组列出自 v1.0 以来的标题
git shortlog -sn --no-merges HEAD   # 排除合并提交统计
```

| 选项 | 作用 | 实测细节 |
|---|---|---|
| `-s` / `--summary` | 只输出每个作者的提交总数 | 适合统计贡献次数排行 |
| `-n` / `--numbered` | 按提交次数从大到小排序 | 不加时按作者姓名排序 |
| `-e` / `--email` | 显示邮箱并按名字+邮箱分组 | 同一个人换过邮箱会被拆成两行（需 `.mailmap`） |
| `-sn v1.0`（单个 revision） | 统计到该版本为止的全部提交 | 默认 range 终点是指定 commit，起点是根提交 |
| `--no-merges` | 统计与列表中排除 merge 提交 | 避免合并行污染 changelog |
| .mailmap 文件 | 统一同一个人的多个历史姓名/邮箱 | 放仓库根目录即生效，未 commit 也会读取 |

## 本机实测：贡献排行与版本区间分组清单

仓库中 `v1.0.0` 标签前有 Alice 2 笔提交，标签之后有 Alice、Bob、Carol 各 1 笔提交（合计 5 笔）。分别查看全历史 `-sne HEAD` 排行与 `v1.0.0..HEAD` 区间分组标题。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`bash demo.sh`），你可以直接复制保存后运行复现：

```bash
set -euo pipefail
exec 2>&1
export LC_ALL=C GIT_PAGER=cat
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
export GIT_COMMITTER_NAME="Lab" GIT_COMMITTER_EMAIL="committer@example.com"

WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"
git init -q -b main repo
cd repo
git config commit.gpgsign false

commit_as() {
  local name=$1 email=$2 msg=$3
  echo "$msg" >> log.txt
  git add log.txt
  GIT_AUTHOR_NAME="$name" GIT_AUTHOR_EMAIL="$email" git commit -q -m "$msg"
}

commit_as "Alice" "alice@dev.cn" "feat: core A"
commit_as "Alice" "alice@dev.cn" "fix: edge case"
git tag v1.0.0
commit_as "Bob" "bob@dev.cn" "feat: module B"
commit_as "Carol" "carol@dev.cn" "docs: usage guide"
commit_as "Alice" "alice@dev.cn" "chore: release prep"

echo "== git shortlog -sne HEAD（按提交数排序摘要） =="
git shortlog -sne HEAD

echo "== 发版区间 v1.0.0..HEAD 按作者分组列提交标题 =="
git shortlog --format='%s' v1.0.0..HEAD
```

在干净临时目录中执行 `bash demo.sh` 的真实输出如下（本次执行退出码为 0）：

```text
== git shortlog -sne HEAD（按提交数排序摘要） ==
     3	Alice <alice@dev.cn>
     1	Bob <bob@dev.cn>
     1	Carol <carol@dev.cn>
== 发版区间 v1.0.0..HEAD 按作者分组列提交标题 ==
Alice (1):
      chore: release prep

Bob (1):
      feat: module B

Carol (1):
      docs: usage guide
```

![git shortlog 贡献统计与发版摘要：区间、mailmap 与合并 终端实测输出截图](/images/git-shortlog-output.png)

`-sne HEAD` 输出 `3 Alice <alice@dev.cn>`、`1 Bob <bob@dev.cn>`、`1 Carol <carol@dev.cn>`——按数字从大到小排好了序。`v1.0.0..HEAD` 精确排除了 tag 之前的两笔，输出按作者分组的 `Alice (1): chore: release prep`、`Bob (1): feat: module B`、`Carol (1): docs: usage guide` 三段，直接拿去做发版公告底稿非常方便。

## 常见报错与排查对照

用 shortlog 统计数据时最常见的口径不一致来源：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在脚本或管道里敲 `git shortlog -sn` 不加 revision，输出是空的或行为异常 | 不带 `<revision>` 且标准输入被重定向时，`git shortlog` 默认从 stdin 解析输入内容而不是自动取当前分支（本机实测喂普通文本行也不产生预期分组） | 在脚本/终端非交互命令里养成固定写 `git shortlog -sn HEAD` 或 `git shortlog -sn v1.0..HEAD` 的习惯 |
| 同一个人因为换过邮箱在统计里出现两行，贡献次数被稀释 | 加了 `-e` 后 shortlog 按 `Name <email>` 组合身份去重统计（下方实测未配 mailmap 前 Alice 被拆成 2 次和 1 次两行） | 在仓库根目录加 `.mailmap` 文件写映射规则：`标准名 <标准邮箱> <旧邮箱>`，shortlog 会自动读取并把旧邮箱归到标准身份下 |
| 统计数字和 `git rev-list --count` 对不上 | 你加了 `--no-merges`（排除了合并提交），或者 `--group` 分组键设置不同（author vs committer），或区间写法不一致 | 核对参数口径：不排除 merge、统一按 author 分组且相同区间时，`shortlog -s` 的计数之和与 `rev-list --count` 完全相等（下方实测相等） |
| `-sn`（不加 `-e`）时看不出 mailmap 是否生效，误以为 mailmap 没用 | 不加 `-e` 时 shortlog 只按姓名 `Name` 字符串聚合：如果两行本来就同名，加不加 mailmap 显示的数字都合并在一起（本机首轮测试就踩了这个观察陷阱） | 测试 `.mailmap` 合并效果时务必加 `-e`（如 `git shortlog -sne`）显示邮箱对比前后行数变化 |
| 想在一条命令里既按作者分组又只输出适合粘贴 Markdown 的列表格式 | 默认 shortlog 格式是 `Name (N):` 加缩进 6 空格行，粘贴到 Markdown 里缩进太深像代码块 | 配合 `--format='- %s'` 或指定 `--group=author --format='- %an: %s'`，让输出直接就是 Markdown 无序列表项 |

## 进阶实战：`.mailmap` 邮箱合并实测与统计口径核对

下面脚本用 `-sne` 清晰展示 `.mailmap` 合并同一作者两个历史邮箱前后的变化（加 `-e` 让合并效果肉眼可见！），再核对区间计数一致性、合并提交对统计数的影响以及单 tag 终点统计。

```bash
set -euo pipefail
exec 2>&1
export LC_ALL=C GIT_PAGER=cat
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
export GIT_COMMITTER_NAME="Lab" GIT_COMMITTER_EMAIL="committer@example.com"

WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"
git init -q -b main repo
cd repo
git config commit.gpgsign false
git config user.name "Lab"
git config user.email "lab@dev.cn"

commit_as() {
  local name=$1 email=$2 msg=$3
  echo "$msg" >> log.txt
  git add log.txt
  git -c user.name="$name" -c user.email="$email" commit -q -m "$msg"
}

commit_as "Alice" "alice@work.com" "feat: initial"
git tag v1.0
commit_as "Alice" "alice@old-mail.com" "fix: bug in old email"
commit_as "Alice" "alice@work.com" "feat: more work"
commit_as "Bob" "bob@work.com" "feat: bob feature"

echo "== 1. 加 -e 显示邮箱时：未配 .mailmap 前 Alice 拆成两行 =="
git shortlog -sne HEAD

echo "== 2. 写入 .mailmap 后：两个历史邮箱合并为 3 次同一人 =="
printf 'Alice <alice@work.com> <alice@old-mail.com>\n' > .mailmap
git shortlog -sne HEAD

echo "== 3. 版本区间提交总数与 shortlog 汇总一致性 =="
TOTAL_COMMITS=$(git rev-list --count v1.0..HEAD)
SUM_SHORTLOG=$(git shortlog -s v1.0..HEAD | awk '{s+=$1} END{print s}')
echo "rev_list_count=$TOTAL_COMMITS shortlog_sum_count=$SUM_SHORTLOG"
[ "$TOTAL_COMMITS" -eq 3 ]
[ "$SUM_SHORTLOG" -eq 3 ]

echo "== 4. 有合并提交时：默认统计与 --no-merges 数量对比 =="
git switch -q -c side
commit_as "Dave" "dave@work.com" "side commit"
git switch -q main
git merge -q --no-ff side -m "merge branch side"
WITH_M=$(git shortlog -s --no-merges HEAD | awk '{s+=$1} END{print s}')
ALL_M=$(git shortlog -s HEAD | awk '{s+=$1} END{print s}')
echo "all_commits=$ALL_M without_merge_commits=$WITH_M"
[ "$ALL_M" -gt "$WITH_M" ]

echo "== 5. 只看某个 tag 之前的贡献者（指定 revision 范围） =="
git shortlog -sn v1.0
echo "ALL_ASSERTIONS_PASSED"
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
== 1. 加 -e 显示邮箱时：未配 .mailmap 前 Alice 拆成两行 ==
     2	Alice <alice@work.com>
     1	Alice <alice@old-mail.com>
     1	Bob <bob@work.com>
== 2. 写入 .mailmap 后：两个历史邮箱合并为 3 次同一人 ==
     3	Alice <alice@work.com>
     1	Bob <bob@work.com>
== 3. 版本区间提交总数与 shortlog 汇总一致性 ==
rev_list_count=3 shortlog_sum_count=3
== 4. 有合并提交时：默认统计与 --no-merges 数量对比 ==
all_commits=6 without_merge_commits=5
== 5. 只看某个 tag 之前的贡献者（指定 revision 范围） ==
     1	Alice
ALL_ASSERTIONS_PASSED
```

第 1 步未配 `.mailmap` 时 `-sne` 把 Alice 拆成了 `2 Alice <alice@work.com>` 和 `1 Alice <alice@old-mail.com>` 两行；第 2 步写入一行映射 `Alice <alice@work.com> <alice@old-mail.com>` 到 `.mailmap`（未提交仅在工作区）后，立刻变成单行 `3 Alice <alice@work.com>`——合并邮箱行为 100% 复现。第 3 步 `rev_list_count=3` 与 `shortlog_sum_count=3` 一致。第 4 步加入 merge commit 后全量 `6` 对排除合并 `5`。第 5 步 `git shortlog -sn v1.0` 只统计到 `v1.0` 时正确只有 `1 Alice`。

## 注意事项与适用边界

- 工作区 `.mailmap` 生效原理：Git 读取仓库根目录的 `.mailmap` 文件或 `.mailmap` 指定的 blob；团队共享就记得把 `.mailmap` `git add` 提交进仓库，本地长期改可查 `git config mailmap.file` 指定自定义路径。
- 按 committer 还是 author 统计：默认按 author（写代码的人）统计；做 rebase 或 cherry-pick 后 committer 会变成操作人，写贡献统计保持默认 author 口径更公平。
- 标签区间边界：`A..B` 包含 B 不包含 A（`v1.0.0` tag 本身那笔包含在 v1.0.0 里，不属于 `v1.0.0..HEAD`），发版说明用 `上个tag..新tag` 正好只含本次新增变更。
- 大仓库过滤作者：可加 `--author=关键词` 或 `-E` 正则过滤特定作者；想查某人对某个文件的贡献次数也可以末尾加 `-- 文件路径`（路径限制）。

