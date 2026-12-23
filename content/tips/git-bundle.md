---
title: git bundle 离线搬仓库：完整包与增量包无网克隆实测
slug: git-bundle
summary: git bundle 把分支与标签历史打包成单文件直接 clone，增量包在无共同历史仓库会被安全拒绝。
category: git-github
tools:
- git
toolVersion: git 2.45.2 (Windows)
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- git
- git-workflow
- cli
---

在没有外网的机房、内网开发环境或者只能物理介质拷贝文件的场合，怎么把一个 Git 仓库（包含完整提交历史、分支、标签）搬过去？直接拷 `.git` 文件夹容易混入工作区垃圾或平台差异权限，而 `git bundle` 专门把仓库历史打包成**一个干净的可校验文件**。

更妙的是 bundle 还支持增量包：下次只带新增的几十个提交，U 盘拷贝只要几 KB。这篇实测完整包、克隆和增量包。

## 操作与核心参数

记住一个容易忽略的前提：`create` 和 `verify` 都需要在 Git 仓库目录上下文里执行（`list-heads` 不需要）：

```bash
# 在仓库内打包分支与标签（也可写 --all 打全部引用）
git bundle create repo.bundle main release v0.1

# 查看包内引用（任意目录可执行）
git bundle list-heads repo.bundle

# 校验包（在目标机器的 Git 仓库目录里运行）
git bundle verify repo.bundle

# 直接用 bundle 当源 clone 或 fetch
git clone -b main repo.bundle restored
```

| 子命令 / 写法 | 作用 | 本机实测注意点 |
|---|---|---|
| `git bundle create 文件 <refs...>` | 把指定分支/tag 提交打包成 bundle | 必须在仓库内（或用 `git -C 仓库`），否则报 `Need a repository` |
| `git bundle create 文件 A..B` | 打增量包（只包含 B 比 A 多的提交） | 包内会写入 A 作为 prerequisite 前置依赖提交 |
| `git bundle list-heads 文件` | 列出包内引用名与 commit SHA | 纯读文件头列表，不需要仓库环境 |
| `git bundle verify 文件` | 检查 bundle 完整性和前置依赖是否满足 | **必须在 Git 仓库内运行**（实测仓库外报 `need a repository to verify a bundle`） |
| `git clone bundle文件` | 把 bundle 当远端仓库直接克隆 | 克隆出的 origin 指向 bundle 文件路径，独立使用可 `git remote remove origin` |

## 本机实测：打包 2 个分支和 1 个标签并从 bundle 克隆

在源仓库准备 `main`、`release` 分支和标签 `v0.1`，打包成 `offline.bundle`。用 `list-heads` 查看包头引用，在源仓库里用相对路径 `../offline.bundle` 执行 `verify`，然后从 bundle 克隆并查看提交历史。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`bash demo.sh`），你可以直接复制保存后运行复现：

```bash
set -euo pipefail
exec 2>&1
export LC_ALL=C GIT_PAGER=cat
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
export GIT_AUTHOR_NAME="Lab" GIT_AUTHOR_EMAIL="lab@example.com" GIT_COMMITTER_NAME="Lab" GIT_COMMITTER_EMAIL="lab@example.com"

WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"

git init -q -b main repo
cd repo
git config commit.gpgsign false
echo "v1" > app.txt
git add app.txt
git commit -q -m "commit one"
git tag v0.1
echo "v2" >> app.txt
git commit -q -am "commit two"
git switch -q -c release
echo "rel" > rel.txt
git add rel.txt
git commit -q -m "release branch commit"
git switch -q main
cd ..

git -C repo bundle create "$WORK/offline.bundle" main release v0.1
git bundle list-heads offline.bundle | sed 's/[0-9a-f]\{40\}/<commit-sha>/g'

echo "== bundle 校验结果 =="
cd repo && git bundle verify ../offline.bundle 2>&1 | tail -2 && cd ..

echo "== 用 bundle 文件直接 clone 出独立仓库 =="
git clone -q -b main offline.bundle restored
cd restored
git log --oneline --reverse
echo "app_content=$(tr '\n' ' ' < app.txt)"
```

在干净临时目录中执行 `bash demo.sh` 的真实输出如下（本次执行退出码为 0）：

```text
<commit-sha> refs/heads/main
<commit-sha> refs/heads/release
<commit-sha> refs/tags/v0.1
== bundle 校验结果 ==
The bundle uses this hash algorithm: sha1
../offline.bundle is okay
== 用 bundle 文件直接 clone 出独立仓库 ==
da0f879 commit one
ccdc048 commit two
app_content=v1 v2
```

![git bundle 离线搬仓库：完整包与增量包无网克隆实测 终端实测输出截图](/images/git-bundle-output.png)

实测 `list-heads` 列出了 3 个引用：`refs/heads/main`、`refs/heads/release`、`refs/tags/v0.1`（脚本把 40 位哈希用 sed 掩码为 `<commit-sha>` 方便阅读，文件里存的是完整真实 SHA）。`verify` 输出 `../offline.bundle is okay` 且记录了哈希算法 `sha1`（说明包数据完整且前置检查通过）。从 bundle 克隆出的仓库完整还原了 `commit one`、`commit two` 提交与 `v1 v2` 文件内容。

## 常见报错与排查对照

用 bundle 搬运仓库最常见的几个报错及含义：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `create` 报 `Need a repository to create a bundle` 或 `verify` 报 `need a repository to verify a bundle` | 这两个子命令需要在 Git 仓库上下文里工作（解析 ref 或核对仓库已有对象），在普通文件夹里直接运行就会报这个错 | 先 `cd` 进任意 Git 仓库再执行，或用 `git -C 仓库目录 bundle ...` 指定仓库；`list-heads` 不受此限制 |
| 目标机器 `verify` 报 `Repository lacks these prerequisite commits:`（退出码 1） | 你分发的是增量包，而目标仓库里缺少增量起点的前置提交（对方仓库版本比你预期更旧） | 检查双方共同拥有的基点 commit 或 tag，改用双方都有的基点重打增量包；或直接发完整包 `--all` |
| 从 bundle clone 后 `git pull` 拉不到新内容 | clone 默认把 remote `origin` 的 URL 设成了本地那个 `.bundle` 文件路径，文件搬走后 pull 自然失败 | 一次性离线用就 `git remote remove origin`；之后接回线上仓库就 `git remote set-url origin <线上URL>` |
| 打包时只写了 `main` 分支名，结果标签没带进去或者 clone 默认分支不对 | `git bundle create x main` 只打包 `refs/heads/main`，标签必须显式列出或加 `--tags`；包里 refs 排列可能影响默认 clone 头 | 显式列出需要的 tag 名；clone 时用 `git clone -b main bundle文件` 明确指定检出分支 |
| bundle 文件通过 U 盘/内网传输后担心损坏 | bundle 内部是打包的 pack 对象流，文件截断或字节损坏会导致对象校验失败 | 拷贝后在目标仓库里先执行 `git bundle verify` 看到 `is okay` 再 clone 或 fetch，不要上来就合并进主分支 |

## 进阶实战：模拟增量续传与前置提交缺失拒绝测试

下面脚本模拟完整的「离线摆渡」场景：机器 A 打基线包给机器 B clone，随后 A 新增 2 个提交并只打 `BASE_SHA..main` 增量包。机器 B 验证并 fetch 增量包更新到最新，而毫无历史的新仓库 C 去 verify 同一个增量包则被拒绝；最后完整包在任何空环境都能独立 clone。

```bash
set -euo pipefail
exec 2>&1
export LC_ALL=C GIT_PAGER=cat
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
export GIT_AUTHOR_NAME="Lab" GIT_AUTHOR_EMAIL="lab@example.com" GIT_COMMITTER_NAME="Lab" GIT_COMMITTER_EMAIL="lab@example.com"

WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"

git init -q -b main repoA
cd repoA
git config commit.gpgsign false
for i in 1 2; do echo "line$i" >> a.txt; git add a.txt; git commit -q -m "commit $i"; done
BASE_SHA=$(git rev-parse HEAD)
cd ..

git -C repoA bundle create "$WORK/base.bundle" main
git clone -q -b main base.bundle machineB
cd machineB
git config commit.gpgsign false
git remote remove origin
cd ..

cd repoA
for i in 3 4; do echo "line$i" >> a.txt; git add a.txt; git commit -q -m "commit $i"; done
NEW_SHA=$(git rev-parse HEAD)
git bundle create "$WORK/incremental.bundle" "$BASE_SHA..main"
cd ..

echo "== 1. 增量包头信息（记录新分支头引用） =="
git bundle list-heads incremental.bundle | sed 's/[0-9a-f]\{40\}/<new-head-sha>/g'

echo "== 2. 有前置历史的 machineB 校验并拉取增量包 =="
cd machineB
git bundle verify ../incremental.bundle 2>&1 | grep -E 'okay|complete|contains|prerequisite' || true
git fetch -q ../incremental.bundle main:refs/heads/from-airgap
FB_SHA=$(git rev-parse from-airgap)
echo "machineB_received_new_sha_matches=$([ "$FB_SHA" = "$NEW_SHA" ] && echo yes || echo no)"
git switch -q from-airgap
echo "line_count_on_machineB=$(wc -l < a.txt | tr -d ' ')"
[ "$FB_SHA" = "$NEW_SHA" ]
cd ..

echo "== 3. 无前置历史的空仓库校验同一增量包（必须拒绝） =="
git init -q -b main freshC
cd freshC
git config commit.gpgsign false
set +e
VER_OUT=$(git bundle verify ../incremental.bundle 2>&1)
VER_RC=$?
set -e
echo "fresh_machine_verify exit=$VER_RC has_prerequisite_err=$(echo "$VER_OUT" | grep -ci prerequisite || true)"
[ "$VER_RC" -ne 0 ]
echo "$VER_OUT" | grep -qi prerequisite
cd ..

echo "== 4. 完整包在无历史空仓库里也能独立 clone =="
git -C repoA bundle create "$WORK/full.bundle" --all
(cd freshC && git bundle verify ../full.bundle >/dev/null 2>&1)
git -c init.defaultBranch=main clone -q -b main full.bundle fullClone
echo "full_bundle_clone_line_count=$(wc -l < fullClone/a.txt | tr -d ' ')"
[ "$(wc -l < fullClone/a.txt | tr -d ' ')" = "4" ]
echo "ALL_ASSERTIONS_PASSED"
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
== 1. 增量包头信息（记录新分支头引用） ==
<new-head-sha> refs/heads/main
== 2. 有前置历史的 machineB 校验并拉取增量包 ==
The bundle contains this ref:
../incremental.bundle is okay
machineB_received_new_sha_matches=yes
line_count_on_machineB=4
== 3. 无前置历史的空仓库校验同一增量包（必须拒绝） ==
fresh_machine_verify exit=1 has_prerequisite_err=1
== 4. 完整包在无历史空仓库里也能独立 clone ==
full_bundle_clone_line_count=4
ALL_ASSERTIONS_PASSED
```

增量包 `list-heads` 里只有 1 个 `refs/heads/main` 头引用（增量包通过前置 SHA 记录依赖历史，不靠列全部引用）。机器 B 上 `verify` 显示 `is okay`，`git fetch` 拉入后 `machineB_received_new_sha_matches=yes`、文件行数达到 `4`。空仓库 `freshC` 校验增量包返回 `exit=1` 且报错含 `prerequisite`（`has_prerequisite_err=1`）——证明 Git 的防残缺历史机制可靠工作。最后完整包在 freshC 内 verify 通过后成功克隆出全部 4 行内容。

## 注意事项与适用边界

- 增量起点约定：团队做定期离线同步时，每次交付记一下对方已同步到的 tag 或 commit（比如记录在交接单或命名在文件名 `bundle-到-20261223.bundle` 里），下次以它为起点打增量包就不会缺前置。
- refspec 精确控制：想让对方 fetch 后得到指定分支名，打包时列的分支名就是包头 ref 名；fetch 时也可写 `git fetch ../inc.bundle main:refs/heads/main` 显式映射到本地分支。
- 跨 Git 版本兼容：bundle 内部 pack 格式很通用，用较新版本 Git 打包给几年前的老版本 Git 客户端读取一般也没问题（未启用特殊新特性时）。
- 和直接拷 `.git` 比较：bundle 是单文件便于校验哈希、刻盘或走审批流，且天然不含工作区未提交文件、不含本地 hooks 脚本（clone bundle 不会引入执行本地 hook 的风险）。

