---
title: Git 本地钩子实战：pre-commit、pre-push 拦截与版本化管理
slug: git-hooks-basics
summary: 用 .githooks 目录实现密钥拦截、提交规范校验和防误强推，并看清 --no-verify 边界。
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

团队规范写在文档里，总有人会忘：提交了 `.env` 私钥、commit message 写成「111」「改了点东西」、或者手滑 `git push --force` 把公共分支历史改掉。

Git Hooks（钩子）就是把这些检查前置到本地操作发生那一刻的机制。默认 `.git/hooks` 不会进版本库，而现代 Git 推荐的 `core.hooksPath` 可以把钩子放进仓库一起管理。这篇在本机临时仓库和本地 bare 远端上把三类核心钩子全跑一遍。

## 操作与核心参数

最实用的团队分发模式是仓库内置 `.githooks` 目录 + 仓库本地 `core.hooksPath` 指向它：

```bash
mkdir -p .githooks
# 创建 pre-commit / commit-msg 脚本后赋予执行权限并绑定目录
git config core.hooksPath .githooks
chmod +x .githooks/pre-commit .githooks/commit-msg .githooks/pre-push

# 单次绕过本地钩子（应急，不可用于绕过服务端保护）
git commit --no-verify -m "..."
```

| 钩子 / 配置 | 触发时机与入参 | 退出码规则 |
|---|---|---|
| `pre-commit` | `git commit` 创建提交前；无特殊位置参数 | 返回非零直接中止 commit |
| `commit-msg` | 提交说明写好后；参数 `$1` 是**说明文件路径**（需读文件内容） | 返回非零中止 commit（适合校验格式） |
| `pre-push` | `git push` 推数据前；命令行参数 `$1` 远端名、`$2` URL，**分支 ref 与 SHA 通过 stdin 按行传入** | 返回非零中止本次 push |
| `core.hooksPath` | 指定钩子目录路径（替代默认 `.git/hooks`） | local 仓库配置不影响全局配置 |
| `--no-verify` | commit/push 时附加参数 | 跳过本地相应钩子（服务端 Hook 不可绕过） |

## 本机实测：commit-msg 拦截随意提交说明

临时仓库里创建独立钩子目录 `.test-hooks`（local 配置 `core.hooksPath` 指向它，隔离机器全局 hooks），写 `commit-msg` 校验首行是否符合 `类型(范围): 说明` 正则。分别尝试不合规与合规信息提交。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`bash demo.sh`），你可以直接复制保存后运行复现：

```bash
set -euo pipefail
exec 2>&1
export LC_ALL=C GIT_PAGER=cat
export GIT_AUTHOR_NAME="Dev" GIT_AUTHOR_EMAIL="dev@example.com" GIT_COMMITTER_NAME="Dev" GIT_COMMITTER_EMAIL="dev@example.com"

WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"
git init -q -b main repo
cd repo
git config commit.gpgsign false
git config core.hooksPath .test-hooks
mkdir -p .test-hooks

cat > .test-hooks/commit-msg <<'EOF'
#!/usr/bin/env bash
msg=$(head -1 "$1")
if echo "$msg" | grep -Eq '^(feat|fix|chore|docs)(\([a-z0-9-]+\))?: .+'; then
  exit 0
else
  echo "HOOK_REJECTED: commit message must follow type(scope): description" >&2
  exit 1
fi
EOF
chmod +x .test-hooks/commit-msg

echo "hello" > a.txt
git add a.txt

set +e
BAD_OUT=$(git commit -m "随便写写" 2>&1)
BAD_RC=$?
set -e
echo "bad_message_commit exit=$BAD_RC commit_count=$(git rev-list --count HEAD 2>/dev/null || echo 0)"
echo "$BAD_OUT" | grep HOOK_REJECTED

git commit -q -m "feat(auth): add login"
echo "good_message_commit exit=0 commit_count=$(git rev-list --count HEAD) last_subject=$(git log -1 --format='%s')"
[ "$BAD_RC" -ne 0 ]
[ "$(git rev-list --count HEAD)" -eq 1 ]
echo "ALL_ASSERTIONS_PASSED"
```

在干净临时目录中执行 `bash demo.sh` 的真实输出如下（本次执行退出码为 0）：

```text
bad_message_commit exit=1 commit_count=0
HOOK_REJECTED: commit message must follow type(scope): description
good_message_commit exit=0 commit_count=1 last_subject=feat(auth): add login
ALL_ASSERTIONS_PASSED
```

![Git 本地钩子实战：pre-commit、pre-push 拦截与版本化管理 终端实测输出截图](/images/git-hooks-basics-output.png)

提交 `随便写写` 时退出码 `1`，终端打印钩子输出的 `HOOK_REJECTED: commit message must follow type(scope): description`，且 `commit_count=0`——仓库里连空提交都没生成。换成 `feat(auth): add login` 后退出码 `0`、`commit_count=1`，提交说明原样保留。注意脚本读取的是 `head -1 "$1"`（`$1` 是文件路径），而不是直接拿 `$1` 当说明字符串。

## 常见报错与排查对照

本地钩子上手最容易踩下面这五个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 钩子放 `.git/hooks` 里写好了，push 给同事后同事那边完全不触发 | `.git/hooks` 是仓库本地元数据目录，Git 出于安全默认不同步它（否则 clone 任意仓库就会自动执行别人脚本有安全风险） | 钩子放可跟踪目录如 `.githooks/` 并提交进仓库，每个成员 clone 后运行一次 `git config core.hooksPath .githooks` 启用（可写进项目 bootstrap 脚本自动配置） |
| `commit-msg` 钩子写 `if [[ "$1" =~ ^feat ]]` 永远判断不过 | `$1` 是类似 `.git/COMMIT_EDITMSG` 的文件路径字符串而不是提交说明文本 | 先读文件内容：`msg=$(cat "$1")`（或 `head -1 "$1"` 取首行标题）再匹配正则 |
| `pre-push` 里用 `$2` 去判断分支名，结果拿到的是远端 URL 地址 | pre-push 命令行参数只有远端名称（`origin`）和远端 URL，分支 ref 与哈希在 **stdin** 里 | 用 `while read -r local_ref local_sha remote_ref remote_sha; do ... done` 循环读 stdin，`remote_ref` 才是形如 `refs/heads/main` 的远端分支引用 |
| 钩子里检查代码内容用 `cat 文件` 结果查到了还没 git add 的内容，或者漏了已 add 的内容 | 提交进 commit 的是**暂存区（Index）**快照，不是磁盘工作区最新文件 | 扫描暂存内容用 `git diff --cached` 或 `git grep --cached`；下方防私钥脚本就是过滤 `git diff --cached` 的新增行（`^+` 开头） |
| 在 Windows 上写了 `.sh` 钩子没反应或报语法错误 | Git for Windows 用 MSYS sh 执行钩子，CRLF 换行导致 shebang 变成 `/usr/bin/env bash\r` 或脚本语法解析异常 | 钩子脚本保存为 **LF 换行**（可在 `.gitattributes` 加 `.githooks/* text eol=lf`），首行 `#!/bin/sh` 或 `#!/usr/bin/env bash`，并确保 `chmod +x` |

## 进阶实战：防私钥提交、防 main 强推与 `--no-verify` 边界

下面脚本在临时仓库加本地 bare 远端（模拟远端服务器）上测试两个真实钩子：`pre-commit` 拦截暂存区私钥标记，`pre-push` 只拦截对 `main` 的非快进强推。依次验证私钥提交失败、正常推送成功、分叉改写后 force push main 被拦截、force push feature 分支放行、`--no-verify` 绕过本地 commit 钩子成功。

```bash
set -euo pipefail
exec 2>&1
export LC_ALL=C GIT_PAGER=cat
export GIT_AUTHOR_NAME="Dev" GIT_AUTHOR_EMAIL="dev@example.com" GIT_COMMITTER_NAME="Dev" GIT_COMMITTER_EMAIL="dev@example.com"
export GIT_TERMINAL_PROMPT=0

WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"

git init --bare -q -b main remote.git
git clone -q remote.git repo
cd repo
git config commit.gpgsign false
git config core.hooksPath .githooks
mkdir -p .githooks

cat > .githooks/pre-commit <<'EOF'
#!/usr/bin/env bash
# 检查暂存的新增/修改文本里是否混入私钥头
if git diff --cached --diff-filter=ACM | grep -q '^+.*BEGIN .*PRIVATE KEY'; then
  echo "PRE_COMMIT_BLOCK: private key material staged!" >&2
  exit 1
fi
exit 0
EOF

cat > .githooks/pre-push <<'EOF'
#!/usr/bin/env bash
# pre-push 参数: remote name, remote url；stdin 收到 <local ref> <local sha> <remote ref> <remote sha>
while read -r local_ref local_sha remote_ref remote_sha; do
  branch=${remote_ref#refs/heads/}
  if [ "$branch" = "main" ]; then
    # 拒绝 force push：若远端已有提交且非快进祖先关系
    if [ "$remote_sha" != "0000000000000000000000000000000000000000" ] && ! git merge-base --is-ancestor "$remote_sha" "$local_sha" 2>/dev/null; then
      echo "PRE_PUSH_BLOCK: non-fast-forward push to protected main denied!" >&2
      exit 1
    fi
  fi
done
exit 0
EOF
chmod +x .githooks/pre-commit .githooks/pre-push

echo "== 1. pre-commit 拦截私钥内容进入提交 =="
printf '%s\n' '-----BEGIN TEST PRIVATE KEY-----' 'abc' > secret.pem
git add secret.pem
set +e
PC_OUT=$(git commit -m "feat: add key" 2>&1)
PC_RC=$?
set -e
echo "private_key_commit exit=$PC_RC blocked_line=[$(echo "$PC_OUT" | grep PRE_COMMIT_BLOCK)]"
[ "$PC_RC" -ne 0 ]
git reset -q secret.pem
rm -f secret.pem

echo "== 2. 正常提交并推送到本地 bare 远端 =="
echo "base" > app.txt
git add app.txt
git commit -q -m "feat: init app"
echo "more" >> app.txt
git commit -q -am "feat: second commit"
git push -q origin main
echo "normal_push_to_main exit=0 remote_main_exists=$(git -C ../remote.git rev-parse --verify main >/dev/null && echo yes)"

echo "== 3. pre-push 拦截对 main 的非快进强推 =="
git reset -q --hard HEAD~1
git commit -q --allow-empty -m "feat: diverged rewrite"
set +e
PP_OUT=$(git push --force origin main 2>&1)
PP_RC=$?
set -e
echo "non_ff_force_push exit=$PP_RC hook_msg=[$(echo "$PP_OUT" | grep PRE_PUSH_BLOCK)]"
[ "$PP_RC" -ne 0 ]
echo "$PP_OUT" | grep -q PRE_PUSH_BLOCK

echo "== 4. 非保护分支 force push 可通过（钩子只保护 main） =="
git push -q --force origin main:refs/heads/feature-test
echo "feature_branch_push exit=0 remote_branch_count=$(git -C ../remote.git branch --list | wc -l | tr -d ' ')"

echo "== 5. --no-verify 可本地绕过钩子（所以服务端仍需分支保护） =="
git add app.txt
git commit -q --no-verify --allow-empty -m "bypass hooks demo"
echo "no_verify_commit_succeeded=yes count=$(git rev-list --count HEAD)"
echo "ALL_ASSERTIONS_PASSED"
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
warning: You appear to have cloned an empty repository.
== 1. pre-commit 拦截私钥内容进入提交 ==
private_key_commit exit=1 blocked_line=[PRE_COMMIT_BLOCK: private key material staged!]
== 2. 正常提交并推送到本地 bare 远端 ==
normal_push_to_main exit=0 remote_main_exists=yes
== 3. pre-push 拦截对 main 的非快进强推 ==
non_ff_force_push exit=1 hook_msg=[PRE_PUSH_BLOCK: non-fast-forward push to protected main denied!]
== 4. 非保护分支 force push 可通过（钩子只保护 main） ==
feature_branch_push exit=0 remote_branch_count=2
== 5. --no-verify 可本地绕过钩子（所以服务端仍需分支保护） ==
no_verify_commit_succeeded=yes count=3
ALL_ASSERTIONS_PASSED
```

结果逐条验证了钩子的精确边界：私钥提交 `exit=1` 被 `pre-commit` 拦下且输出 `PRE_COMMIT_BLOCK`；两笔正常提交推 main `exit=0`；reset 回退掉远端已有的第 2 笔提交再写新提交后本地与远端 main 产生分叉，`git push --force` 被 pre-push 钩子拦下（`exit=1`，`hook_msg=[PRE_PUSH_BLOCK: non-fast-forward push to protected main denied!]`）；而同样非快进推到 `feature-test` 分支则成功（`remote_branch_count=2`）；最后 `--no-verify` 空提交绕过钩子成功。结论很清晰：本地钩子防「手滑」，防「故意绕过」必须靠服务端分支保护。

## 注意事项与适用边界

- 本地钩子测试安全：本机测试钩子请放在临时仓库的 local `core.hooksPath` 指向目录里，不要改全局 `~/.gitconfig` 的 `core.hooksPath` 以免影响日常其他仓库。
- 钩子执行速度：pre-commit 控制在 1～2 秒内跑完（增量 lint 暂存文件），全量单测放 pre-push 或 CI；太慢的钩子会诱导开发者习惯性加 `--no-verify`。
- Node/Python 写钩子更跨平台：如果团队 Mac/Linux/Windows 都有，可用 `#!/usr/bin/env node` 或 Python 脚本写钩子逻辑，正则和文件处理跨平台一致性比 bash 脚本好得多。
- 与服务端配合：GitHub 侧记得在仓库 Settings → Branches / Rulesets 开启「Require pull request before merging」与「Block force pushes」，即使有人本地 `--no-verify` 也推不上去。

