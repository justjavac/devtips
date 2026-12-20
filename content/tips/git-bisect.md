---
title: 'git bisect run：自动二分定位引入 bug 的那个提交'
slug: git-bisect
summary: 'git bisect run 自动二分历史并执行测试脚本，几十步内精准找出第一个坏提交。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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
