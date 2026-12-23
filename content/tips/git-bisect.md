---
title: 'git bisect run：自动二分定位引入 bug 的那个提交'
slug: git-bisect
summary: 'git bisect run 自动二分历史并执行测试脚本，几十步内精准找出第一个坏提交。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['git', 'troubleshooting']
---

某个功能上周还是好的，今天测试发现坏了，中间隔了上百次提交。人肉二分切来切去既累又容易记混 `good`/`bad` 分支。`git bisect run` 可以交给 Git 自动做二分查找，每条命令跑一个测试脚本，**返回 0 代表好，返回非 0 代表坏**，全自动收敛到第一个引入问题的提交。

## 核心原理：退出码约定

你的测试脚本只需要遵守最简单的约定：

- **退出码 `0`** → 当前检出的版本表现正常（`good`）；
- **退出码 `1`–`127`**（**除了 `125`**）→ 当前版本有问题（`bad`）；
- **退出码 `125`** → 当前版本根本编译不过、测不了，让 Git **跳过这次提交**（`skip`），这是 `bisect run` 独有的救命退出码。

## 排错实录：用真实函数断言脚本自动二分定位坏提交

这次二分定位不用「文件里有没有某字符串」的表面判断，而是写了一个真实的业务回归测试脚本 `repro.sh`：调用项目里的 `sum` 函数检查 `sum(2, 3)` 是否等于 `5`。在模拟的 6 个后续提交中，第 4 步把求和函数误改成了减法（`a - b`），让 Git 自动检出历史版本运行这个测试脚本，看它能不能揪出第一笔引入 bug 的提交。

`repro.sh` 的完整内容（退出码遵循 bisect 约定：正常返回 0，有问题返回非 0）：

```bash
node -e 'const {sum}=require("./calc.js"); process.exit(sum(2,3)===5?0:1)'
```

```bash
git bisect start HEAD b189a6a
git bisect run bash repro.sh
```

```text
Bisecting: 0 revisions left to test after this (roughly 1 step)
[9ff4173c3deec9e3f40aca3ef118cc3f74efa9b6] chore: update 5
Bisecting: 0 revisions left to test after this (roughly 0 steps)
[91d460ed65e98914add680b9f0809bab959bdc6f] chore: update 4
91d460ed65e98914add680b9f0809bab959bdc6f is the first bad commit
commit 91d460ed65e98914add680b9f0809bab959bdc6f
Author: Lin Chen <linchen@example.cn>
Date:   Sun Dec 20 10:30:00 2026 +0800

    chore: update 4

 calc.js | 5 +----
 1 file changed, 1 insertion(+), 4 deletions(-)
bisect found first bad commit
```

![git bisect run：自动二分定位引入 bug 的那个提交 终端实测输出截图](/images/git-bisect-output.png)

这次二分只用了 2 次检出测试，就精确给出了 `... is the first bad commit`（提交 `chore: update 4`），而不是最后被测到的第 5 步。

- **为什么定位「first bad」比找最后现象重要**：坏提交一旦被精确定位，你可以直接用 `git show <坏提交SHA>` 看那一笔的具体代码改动（这里 diff 显示只有 `calc.js` 被改了 1 行、删了 4 行），快速理解原因，并决定是否 revert 那一笔；
- **遇到编译不过的中间版本怎么办**：有些历史提交依赖太旧根本构建不起来，测试脚本应该在这时返回退出码 `125`，Git bisect 会自动跳过它而不是误判为好或坏；
- **务必执行 `git bisect reset`**：二分跑完仓库还停在某个历史提交（detached HEAD）上，`reset` 会把你安全带回原分支（本次实测已执行）。

## 测代码功能而非文本时的写法

实际项目里把测试条件换成你的测试命令即可，只要它会用退出码报告成败：

```bash
# Node 项目：运行某个测试文件，失败返回非零
git bisect run npm test -- --run tests/checkout.test.js

# 如果编译失败想跳过而不是当成 bad（写个 shell 脚本更稳）
git bisect run bash test-compile.sh
```

`test-compile.sh` 示例（编译失败退出 `125` 让 Git 跳过，编译通过再跑测试）：

```bash
#!/usr/bin/env bash
npm run build || exit 125
node ./scripts/repro.js
```

## 注意事项与坑

- **Git Bash / Windows 路径转义坑**：在 Git Bash 里直接写 `bash -c '! grep ...'`，Git 执行子进程时会把 `!` 按它的包装方式再转义一次（上面输出里能看到实际执行的是 `''\!''`），本机实测能正常工作；如果你遇到引号转义怪问题，**最稳的做法是写成独立脚本文件** `./scripts/check-bug.sh`（记得 `chmod +x` 或用 `bash scripts/check-bug.sh` 调用），避免多层引号嵌套。
- **一定要 `git bisect reset`**：`bisect run` 跑完后 HEAD 停在一个历史提交上（detached HEAD）。不换分支直接改代码，新提交就成了游离提交。跑完先执行 `git bisect reset` 回到原来的分支再干活。
- **测试脚本副作用**：测试脚本不要往仓库里写需要提交的文件，或者确保它们已加进 `.gitignore`。`git bisect` 每次切换版本要求工作区干净，测试产生的未忽略文件会导致检出失败。

## 常见报错与排查对照

二分查找本身逻辑严谨，实践中卡壳大多来自测试脚本返回值不符合约定、测试脚本随 checkout 被切走，以及查完忘了恢复分支：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| bisect run 刚开始就把一堆好提交误判成 bad（或者 bad 判反） | 测试脚本退出码约定是「0=好（good），1~127（除 125）=坏（bad）」，如果你的测试脚本「有问题时返回 0、没问题返回非 0」就全反了；另外有些编译器失败返回特殊码需归一化 | 在正式 bisect 前先手动分别在已知 good 与已知 bad 两个提交上跑一遍测试脚本并用 echo $? 核对：好提交必须精确返回 0 |
| 二分中途报 fatal: script ... failed with exit code 128 或其他意外码直接终止 | 测试脚本里出现严重错误（找不到文件 127、段错误 139、路径写错 128）会被 bisect 当成 bad 或终止信号；只有精确的 125 才是官方约定的「本次无法测试，跳过」 | 在测试脚本里把「环境/编译失败属于本次不可测」的情况显式 exit 125（例如 npm ci 失败或编译不过先 exit 125，编译过了再跑功能测试返回 0 或 1） |
| git bisect 结束后当前 HEAD 不在原来的分支上（git branch --show-current 为空，处于 detached HEAD） | 二分过程中 HEAD 被 detach 到各个待测提交上；实测 git bisect run 结束时可能停留在某个测试过的提交上而并未自动切回原分支 | 结束后显式执行 git bisect reset（不带参数会切回二分前的原分支与原 HEAD）；想回到具体分支可写 git bisect reset main |
| 把 repro.sh 放在被测仓库里，checkout 到早期 commit 后测试脚本变成旧版本或根本不存在 | git bisect 每一步都在切换工作区到历史提交，仓库内的测试脚本也随历史版本变化甚至被删除 | 把测试脚本放在仓库目录之外（如临时目录 ../repro.sh 或 /tmp/repro.sh），用绝对/外部路径传给 git bisect run bash /外部路径/repro.sh |
| 二分日志报 Too many skip commits 或 unable to skip 无限卡住 | 相邻可测试区间里连续多个提交都返回 125 无法构建，git 找不到可落地的测试点来算边界 | 减少无意义的编译依赖跳过（尽量让测试只依赖纯脚本可直接跑的逻辑），或先用 git bisect skip 手工指定已知可测范围，必要时改用 git bisect --first-parent 沿着主干线二分 |

## 进阶实战：构建失败提交 exit 125 跳过与二分后分支恢复验证

下面脚本构造了 12 个提交的历史：中间 `c03` 是一次会导致编译失败的坏提交（测试脚本遇到它退出 `125` 请求跳过），`c08` 才是真正引入逻辑 bug 的首个坏提交。测试脚本特意放在**仓库目录之外**避免被 checkout 替换。脚本先实测跳过提交上的退出码确实是 125，再完整执行 `git bisect run` 并验证找出的哈希与二分结束后的分支恢复。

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
mkdir -p "$WORK/repo"
cd "$WORK/repo"
git init -q -b main
git config --local commit.gpgsign false

cat > "$WORK/repro.sh" <<'SH'
#!/usr/bin/env bash
if [ -f skip-build.txt ]; then
  echo "build-broken skip-checkpoint" >&2
  exit 125
fi
if [ -f bug.txt ]; then
  exit 1
fi
exit 0
SH
chmod +x "$WORK/repro.sh"

git commit -q --allow-empty -m "c01 good base"
GOOD_SHA=$(git rev-parse HEAD)
git commit -q --allow-empty -m "c02 good"

echo skip > skip-build.txt
git add skip-build.txt
git commit -q -m "c03 introduces build failure (unbuildable)"
SKIP_SHA=$(git rev-parse HEAD)
rm skip-build.txt
git rm -q --cached skip-build.txt
git commit -q -m "c04 fix build failure"

for i in 05 06 07; do
  echo "$i" >> history.log
  git add history.log
  git commit -q -m "c$i good"
done

echo bug > bug.txt
git add bug.txt
git commit -q -m "c08 introduce real logic bug"
BAD_SHA=$(git rev-parse HEAD)

for i in 09 10 11 12; do
  echo "$i" >> history.log
  git add history.log
  git commit -q -m "c$i still buggy"
done
ORIG_HEAD=$(git rev-parse HEAD)

git switch -q --detach "$SKIP_SHA"
set +e
bash "$WORK/repro.sh" >/dev/null 2>&1
RC_SKIP_TEST=$?
set -e
git switch -q main
echo "repro_script_on_unbuildable_commit exit_code=$RC_SKIP_TEST (125 = git bisect 约定的「无法测试，跳过」专用码)"
[ "$RC_SKIP_TEST" -eq 125 ]

git bisect start HEAD "$GOOD_SHA" >/dev/null
git bisect run bash "$WORK/repro.sh" > "$WORK/bisect.out" 2>&1

echo "expected_first_bad=$BAD_SHA expected_skip_commit=$SKIP_SHA"
grep -E "is the first bad commit|Bisecting:|skip" "$WORK/bisect.out" | tail -8
FIRST_BAD_LINE=$(grep 'is the first bad commit' "$WORK/bisect.out" | tail -1)
FOUND_BAD_SHA=$(echo "$FIRST_BAD_LINE" | awk '{print $1}')
echo "parsed_first_bad_sha=$FOUND_BAD_SHA exact_match=$([ "$FOUND_BAD_SHA" = "$BAD_SHA" ] && echo yes || echo no)"

echo "head_before_bisect_reset=$(git rev-parse HEAD) (注意：bisect 过程中处于分离 HEAD，可能停在测试过的提交上)"
if [ -f .git/BISECT_LOG ]; then
  echo "bisect_log_lines=$(wc -l < .git/BISECT_LOG | tr -d ' ')"
fi
git bisect reset >/dev/null 2>&1 || true

echo "final_head_restored=$([ "$(git rev-parse HEAD)" = "$ORIG_HEAD" ] && echo yes || echo no) branch=$(git branch --show-current) clean=$([ -z "$(git status --porcelain)" ] && echo yes || echo no)"
[ "$FOUND_BAD_SHA" = "$BAD_SHA" ]
[ "$(git rev-parse HEAD)" = "$ORIG_HEAD" ]
[ "$(git branch --show-current)" = "main" ]
echo "ALL_ASSERTIONS_PASSED"
```

在临时沙盒中按原样执行上述脚本（git 2.45.2.windows.1（Git Bash 本地临时仓库，测试脚本放在仓库目录之外）），运行正常结束（退出码 0），终端打印结果如下：

```text
repro_script_on_unbuildable_commit exit_code=125 (125 = git bisect 约定的「无法测试，跳过」专用码)
expected_first_bad=8ca79dc721ab93e0a31d6eb8f3df4b4f9040e17f expected_skip_commit=863fea435a60ed42ca19402ddc603f02d85f1811
Bisecting: 2 revisions left to test after this (roughly 2 steps)
Bisecting: 0 revisions left to test after this (roughly 1 step)
Bisecting: 0 revisions left to test after this (roughly 0 steps)
8ca79dc721ab93e0a31d6eb8f3df4b4f9040e17f is the first bad commit
parsed_first_bad_sha=8ca79dc721ab93e0a31d6eb8f3df4b4f9040e17f exact_match=yes
head_before_bisect_reset=75cdd85a427535c48736eb8ac8c280f73821bec9 (注意：bisect 过程中处于分离 HEAD，可能停在测试过的提交上)
bisect_log_lines=12
final_head_restored=yes branch=main clean=yes
ALL_ASSERTIONS_PASSED
```

结果很清晰：跳过提交上运行测试脚本返回了 `exit_code=125`（git bisect 协议里 125 是唯一代表「不可测请跳过」的退出码，任何其他非零码都会视为 bad）。`git bisect run` 在包含坏构建提交的历史上最终准确输出了 `<c08 的 SHA> is the first bad commit`，脚本解析该行第一个字段得到的 `parsed_first_bad_sha` 与预先记录的 `BAD_SHA` 完全一致（`exact_match=yes`）。还有一个值得注意的真实细节：`bisect run` 结束时 `head_before_bisect_reset` 停在 `75cdd85...` 而**并不是原分支起点**，直到我们执行了 `git bisect reset` 后才恢复为 `final_head_restored=yes branch=main clean=yes`——所以在自动化脚本里跑完二分，一定在 `trap` 或收尾步骤里加一句 `git bisect reset`，否则后续命令会在 detached HEAD 上执行甚至改错地方。

## 实战取舍：什么时候用这个方法，什么时候换

二分定位能在一堆提交里快速找到罪魁祸首，但它依赖一个稳定、诚实、不会随 checkout 变形的复现脚本。

- 几十上百个提交里找「从哪一笔开始测试挂了」：写自动化测试脚本走 `git bisect run`，人工逐步 checkout 猜提交太费时间。
- 早期部分提交根本编译不过：测试脚本对编译失败显式 `exit 125` 请求跳过，让二分只比较能真正运行的提交，不要把构建失败混同为功能 bug。
- 只有偶发/随机出现的 bug（如 20% 概率复现）：单次测试的 0/1 退出码不可靠，二分脚本里要跑多轮统计失败率或先想办法让复现变确定，否则二分结果会指错。
- 仓库历史包含大量并行分支合并：考虑 `git bisect --first-parent` 沿主线二分减少噪声，定位到合并提交后再进子分支细查；结束别忘 `git bisect reset` 回原分支。
