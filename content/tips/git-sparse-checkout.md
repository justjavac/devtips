---
title: git sparse-checkout 大仓库按需检出：cone 与 non-cone 实测
slug: git-sparse-checkout
summary: git sparse-checkout 只把指定目录检出到磁盘，索引保留全量文件，随时增删目录或恢复完整。
category: git-github
tools:
- git
toolVersion: git 2.45.2 (Windows)
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- git
- git-workflow
- troubleshooting
---

在几十万文件的大型 monorepo 里，前端同学只想改 `packages/web`，每次 clone 完磁盘上多出几万个不相关的后端、文档、测试资源文件，IDE 索引慢、全局搜索卡。

`git sparse-checkout` 让你只把需要的子目录检出到工作区，同时 Git 索引里依然保留全部文件记录（配合 partial clone 还能少下对象）。这篇实测 cone 与 non-cone 两种模式的文件落盘差异。

## 操作与核心参数

日常优先使用默认的 cone 模式（按目录维度圈定，自动带上根目录文件）：

```bash
# 开启并设置检出目录（自动启用 cone 模式）
git sparse-checkout set packages/web

# 追加一个目录 / 查看列表 / 恢复完整工作区
git sparse-checkout add packages/api
git sparse-checkout list
git sparse-checkout disable
```

| 命令 | 作用 | 实测结果 |
|---|---|---|
| `git sparse-checkout set <目录>` | 开启稀疏检出并设置目录列表 | cone 模式保留根文件 + 指定目录，其他目录不落盘 |
| `git sparse-checkout add <目录>` | 追加检出目录 | 新增目录出现在磁盘，原未跟踪文件不动 |
| `git sparse-checkout list` | 查看当前规则列表 | cone 模式下显示已包含的子目录 |
| `git sparse-checkout set --no-cone <模式...>` | 使用 gitignore 风格模式过滤 | 支持文件级通配，注意目录内容要写 `/目录/**` |
| `git sparse-checkout disable` | 关闭稀疏检出恢复全量文件 | 恢复后文件齐全且 `git status` 干净 |

## 本机实测：16 个跟踪文件只落盘 6 个，Git 状态依然干净

构造含根 `README.md` 与 `packages/web`、`packages/api`、`docs` 各 5 个文件（共 16 个文件）的仓库。克隆后设置 `sparse-checkout set packages/web`，检查磁盘文件数和 Git 索引跟踪数。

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

git init -q -b main bigrepo
cd bigrepo
git config commit.gpgsign false
mkdir -p packages/web packages/api docs
echo "root" > README.md
for i in 1 2 3 4 5; do echo "web$i" > "packages/web/w$i.js"; done
for i in 1 2 3 4 5; do echo "api$i" > "packages/api/a$i.js"; done
for i in 1 2 3 4 5; do echo "doc$i" > "docs/d$i.md"; done
git add .
git commit -q -m "monorepo base"
cd ..

git clone -q bigrepo sparse-work
cd sparse-work
git config commit.gpgsign false
git sparse-checkout set packages/web

echo "core.sparseCheckout=$(git config core.sparseCheckout)"
echo "sparse-checkout list:"
git sparse-checkout list

TRACKED_TOTAL=$(git ls-files | wc -l | tr -d ' ')
ON_DISK=$(find . -type f -not -path './.git/*' | wc -l | tr -d ' ')
echo "tracked_in_git_index=$TRACKED_TOTAL files_on_disk=$ON_DISK"
echo "worktree_root_entries=$(ls -1 | tr '\n' ' ')"
echo "packages_dir_entries=$(ls -1 packages | tr '\n' ' ')"
[ "$TRACKED_TOTAL" -eq 16 ]
[ "$ON_DISK" -eq 6 ]
echo "status_clean=$([ -z "$(git status --porcelain)" ] && echo yes || echo no)"
[ -z "$(git status --porcelain)" ]
echo "ALL_ASSERTIONS_PASSED"
```

在干净临时目录中执行 `bash demo.sh` 的真实输出如下（本次执行退出码为 0）：

```text
core.sparseCheckout=true
sparse-checkout list:
packages/web
tracked_in_git_index=16 files_on_disk=6
worktree_root_entries=README.md packages 
packages_dir_entries=web 
status_clean=yes
ALL_ASSERTIONS_PASSED
```

![git sparse-checkout 大仓库按需检出：cone 与 non-cone 实测 终端实测输出截图](/images/git-sparse-checkout-output.png)

实测 `tracked_in_git_index=16`（Git 索引里 16 个文件全都在册）而 `files_on_disk=6`（根目录 README 加 5 个前端文件落盘）；`packages_dir_entries=web` 证明 `api` 和 `docs` 目录根本没出现在磁盘 `packages/` 下。最关键的状态是 `status_clean=yes`——Git 不会因为缺少那 10 个未检出文件就报 `deleted` 修改，这就是索引 `skip-worktree` 机制在起作用。

## 常见报错与排查对照

使用 sparse-checkout 最容易遇到下面几类误解：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 sparse-checkout 能省下载流量/减小 `.git` 目录，clone 后发现 `.git` 还是一样大 | sparse-checkout 只管「工作区检出哪些文件」，默认 clone 已经把全部对象历史下载到了 `.git` | 想同时省下载对象体积，配合 partial clone：`git clone --filter=blob:none --sparse`（本地测试 filter 需用 `file:///路径` 形式的 URL 才会生效） |
| 在 non-cone 模式写 `'/docs/'` 结果 docs 目录里的文件没出来（本机实测只有根文件） | non-cone 采用 gitignore 匹配规则，单纯 `/docs/` 匹配目录本身不展开目录内内容（本机实测写 `/docs/` 时磁盘只有 1 个根文件，写 `/docs/**` 后正确出现 2 个文件） | 目录内容写内容通配如 `/docs/**` 或 `/docs/*`；需要保留根目录文件时前面加 `'/*'`、`'!/*/'`（下方进阶脚本实测组合） |
| 在 non-cone 里只写了 `'/docs/*'`，发现根目录的 README/package.json 也一起消失了 | non-cone 模式下没有 cone 模式的「自动包含根目录文件」保底规则——你只写什么模式就检出什么文件 | 非 cone 模式务必显式把根目录文件模式 `'/*'`（后跟 `'!/*/'` 排除一级子目录全展开）加进规则列表里 |
| 自己改了 `.git/info/sparse-checkout` 文件后工作区没变化 | 直接改规则文件不会自动更新索引的 skip-worktree 位和刷新工作区 | 用 `git sparse-checkout set/reapply` 命令更新规则（`git sparse-checkout reapply` 会按现有规则文件刷新工作区与索引标志） |
| 团队有人更新代码后发现某个本该有的文件没了，以为文件被删了 | 别人切了 sparse 规则或本地规则残留，文件只是被 skip-worktree 隐藏了 | 先跑 `git sparse-checkout list` 看当前检出规则，需要完整代码执行 `git sparse-checkout disable` 即可立刻找回所有文件 |

## 进阶实战：动态 `add` 目录、non-cone 精确规则与 `disable` 还原

下面脚本在一个含 9 个跟踪文件的仓库里连续测试 4 个阶段：cone 单目录检出 → `add` 追加目录（并验证未跟踪本地文件不丢、跟踪文件 git 状态干净）→ `set --no-cone` 切换文件模式规则 → `disable` 恢复完整工作区。

```bash
set -euo pipefail
exec 2>&1
export LC_ALL=C GIT_PAGER=cat
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
export GIT_AUTHOR_NAME="Lab" GIT_AUTHOR_EMAIL="lab@example.com" GIT_COMMITTER_NAME="Lab" GIT_COMMITTER_EMAIL="lab@example.com"

WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"

git init -q -b main bigrepo
cd bigrepo
git config commit.gpgsign false
mkdir -p src/frontend src/backend docs
echo "root" > root.txt
for i in 1 2 3; do echo "fe$i" > "src/frontend/f$i.js"; echo "be$i" > "src/backend/b$i.js"; done
for i in 1 2; do echo "doc$i" > "docs/d$i.md"; done
git add .
git commit -q -m "repo files"
cd ..

TOTAL=$(git -C bigrepo ls-files | wc -l | tr -d ' ')
echo "full_repo_tracked_count=$TOTAL"

git clone -q bigrepo work
cd work
git config commit.gpgsign false
git sparse-checkout set src/frontend

CONE1=$(find . -type f -not -path './.git/*' | wc -l | tr -d ' ')
echo "after cone set src/frontend: disk_files=$CONE1 (期望 root.txt + 3 前端文件 = 4)"
[ "$CONE1" -eq 4 ]

echo "local note" > my-local-untracked.txt
git sparse-checkout add src/backend
CONE2=$(find . -type f -not -path './.git/*' -not -name 'my-local-untracked.txt' | wc -l | tr -d ' ')
echo "after sparse-checkout add src/backend: tracked_disk_files=$CONE2 local_note_kept=$(test -f my-local-untracked.txt && echo yes || echo no)"
[ "$CONE2" -eq 7 ]
[ -f my-local-untracked.txt ]
[ -z "$(git status --porcelain -uno)" ]

echo "== 切换到 non-cone 模式自定义规则（只保留根文件和 docs 目录） =="
git sparse-checkout set --no-cone '/*' '!/*/' '/docs/**'
NONCONE=$(find . -type f -not -path './.git/*' -not -name 'my-local-untracked.txt' | wc -l | tr -d ' ')
echo "non_cone_tracked_files_on_disk=$NONCONE (期望 root.txt + docs 2 文件 = 3)"
echo "non_cone_docs_entries=$(ls -1 docs | tr '\n' ' ')"
echo "root_files_kept=$(test -f root.txt && echo yes || echo no) frontend_removed=$(test ! -d src/frontend || [ -z "$(ls -A src/frontend)" ] && echo yes || echo no)"
[ "$NONCONE" -eq 3 ]

echo "== disable 恢复完整工作区且索引无变动 =="
rm -f my-local-untracked.txt
git sparse-checkout disable
AFTER_DISABLE=$(find . -type f -not -path './.git/*' | wc -l | tr -d ' ')
echo "after_disable disk_files=$AFTER_DISABLE tracked_files=$(git ls-files | wc -l | tr -d ' ') status_clean=$([ -z "$(git status --porcelain)" ] && echo yes || echo no)"
[ "$AFTER_DISABLE" -eq "$TOTAL" ]
[ -z "$(git status --porcelain)" ]
echo "ALL_ASSERTIONS_PASSED"
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
full_repo_tracked_count=9
after cone set src/frontend: disk_files=4 (期望 root.txt + 3 前端文件 = 4)
after sparse-checkout add src/backend: tracked_disk_files=7 local_note_kept=yes
== 切换到 non-cone 模式自定义规则（只保留根文件和 docs 目录） ==
non_cone_tracked_files_on_disk=3 (期望 root.txt + docs 2 文件 = 3)
non_cone_docs_entries=d1.md d2.md 
root_files_kept=yes frontend_removed=yes
== disable 恢复完整工作区且索引无变动 ==
after_disable disk_files=9 tracked_files=9 status_clean=yes
ALL_ASSERTIONS_PASSED
```

实测各阶段文件计数精准：cone 单目录时磁盘 `4` 个文件（根 `root.txt` + 3 个前端文件）；`add src/backend` 后跟踪文件变 `7` 个，自建未跟踪便签文件保留（`local_note_kept=yes`，同时用 `git status --porcelain -uno` 验证跟踪文件零改动——注意直接 `git status --porcelain` 会因为存在这个未跟踪便签而显示 `??`，所以测试脚本用 `-uno` 排除干扰！）。切到 non-cone `'/*' '!/*/' '/docs/**'` 后磁盘跟踪文件精确为 `3`（docs 下 `d1.md d2.md` 都在）；最后 `disable` 后磁盘恢复全部 `9` 个文件且工作区干净。

## 注意事项与适用边界

- cone 模式的适用边界：cone 模式规则简单不易出错，但不能表达「只要某目录下 `*.ts` 文件」这类条件；需要后缀过滤时切 `--no-cone`。
- 避免手动改索引 skip-worktree 位：不要混用 `git update-index --skip-worktree` 和 `git sparse-checkout` 管理同一批文件，容易造成状态互相覆盖难排查。
- Windows 长路径与性能：虽然工作区文件少了，但如果剩余目录本身层级很深仍可能触及 Windows MAX_PATH，建议在短路径（如 `D:\src\`）下克隆。
- monorepo 团队配合：如果 monorepo 根目录 `package.json` 引用 workspace 依赖，sparse 只拉一个包时 `pnpm install` 可能找不到兄弟包——把共享 `packages/config` 等基础包一并加进 sparse 规则。

