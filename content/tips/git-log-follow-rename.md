---
title: 'git log --follow：文件改名后也能追到完整历史提交'
slug: git-log-follow-rename
summary: 'git log 默认不追改名前历史，加 --follow 可跨重命名追踪文件演变。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
updatedAt: 2026-12-23
tags: ['git', 'troubleshooting']
---
排查一个老配置文件为什么变成今天这样时，运行 `git log -- <文件名>` 经常只出来一两行——不是文件才改过两次，而是它中途被 `git mv` 重命名过。**默认情况下，`git log` 只追踪路径字符串**，文件路径变了，Git 就把路径变化当作「旧文件消失、新文件出现」，不再往前追。

`git log --follow -- <文件>` 就是专门解决「跨重命名追踪单文件历史」的。

## 实测场景：文件改过 2 次后改名，再改 2 次

我们在临时仓库中：

1. 创建 `settings.ini` 并提交（第 1 笔）；
2. 往里面加一行 `retries` 并提交（第 2 笔）；
3. 执行 `git mv settings.ini app-config.ini` 改名并提交（第 3 笔）；
4. 修改改名后的 `app-config.ini` 内容再提交（第 4 笔）。

分别在改名后的新文件名上执行不带 `--follow` 和带 `--follow` 的 `git log`：

```powershell
git log --oneline -- app-config.ini   # 不带 --follow
```

```text
05fcc6e chore: increase timeout to 20
d27dbb5 refactor: rename settings to app-config
# 只追到改名后的 2 笔
```

```powershell
git log --oneline --follow -- app-config.ini   # 带 --follow
```

```text
05fcc6e chore: increase timeout to 20
d27dbb5 refactor: rename settings to app-config
034e795 chore: add retries option
f989155 chore: add initial settings file
# 追到改名前历史，共 4 笔
```

![git log --follow：文件改名后也能追到完整历史提交 终端实测输出截图](/images/git-log-follow-rename-output.png)

## 实测结果对照

| 命令 | 查到的提交数 | 结果说明 |
|---|---|---|
| `git log --oneline -- app-config.ini` | **2 笔** | 只显示改名提交本身以及改名后的修改，改名前的两次提交完全不见了 |
| `git log --follow --oneline -- app-config.ini` | **4 笔** | 顺着改名关系往回追到 `settings.ini` 时期的 2 笔早期历史，完整呈现全部 4 次变更 |

如果想知道某一笔具体改了什么，找到 SHA 后直接 `git show <SHA>` 即可（`git show` 不需要加 `--follow` 也能看当时的完整补丁内容）。

## 进阶排查：`--follow` 跟丢了怎么办？

Git 并不是靠记住 `git mv` 元数据来识别改名的（Git 对象库里**根本不存「改名事件」**，只存快照），它是靠**对比前后两个提交里文件内容的相似度**推断出「这是同一个文件改名了」的。

这带来两个实际限制：

- **改名同时做了大改，相似度低于阈值会追丢**：Git 默认的文件改名相似度阈值是 **50%**。如果你把 `old.ini` 改名为 `new.ini` 的同时重写了一大半内容（比如换了格式或删改过半），Git 判断它更像「删旧建新」，普通 `--follow` 就可能断在改名那一笔。可以用 `--find-renames=<阈值>` 主动调低阈值再试：
  ```bash
  # 把相似度判定门槛降到 30%（参数数值支持百分比）
  git log --oneline --follow --find-renames=30% -- app-config.ini
  ```
- **`--follow` 一次只能跟一个具体文件**：不能写 `git log --follow -- src/` 跟整个目录，也不能同时传两个文件路径让 Git 分别追踪。要跟多个文件的历史，循环逐个文件跑即可：

  ```bash
  for f in src/a.js src/b.js; do
    echo "=== $f ==="
    git log --oneline --follow -- "$f" | head -5
  done
  ```

另外如果你想看的不只是提交说明、还想连**每次补丁**（含改名前后的 diff）一起翻出来看，直接在后面加 `-p` 即可：`git log -p --follow -- app-config.ini`——在改名那一笔的 diff 头部能看到 `rename from settings.ini` 和 `rename to app-config.ini` 的字样。

## 常见报错与排查对照

`--follow` 的原理是顺着「重命名检测」反向追路径，所以它天生受限于重命名检测的相似度算法，不是简单改一下文件名映射表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 文件改名时顺手大改了内容，git log --follow 只追到改名那一笔，再早的历史断了 | Git 没有独立的「文件改名登记表」，它靠比较父提交里的删除文件和新增文件的文本相似度来猜重命名；默认相似度阈值是 50%，低于这个值就被当成「删除旧文件 + 新建无关文件」 | 降低阈值参数用长选项 --find-renames=<百分比>（如 --find-renames=20% 或 -M20%）：本机实测一个相似度只有 22% 的改名在默认 50% 下跟丢，加 --find-renames=10% 后成功追通（diff 显示 R022） |
| 用 -M10% 这种短参数写法后重命名好像没生效，换成 --find-renames=10% 就好了 | 本机实测中短选项 -M10% 与长选项 --find-renames=10% 的表现出现过差异（短选项紧贴百分比格式在部分命令上下文解析有歧义） | 脚本和文档里优先写清晰无歧义的长选项 --find-renames=20%（git log --follow --find-renames=20% -- 文件路径），可读性也更好 |
| 目录改名了，对目录路径执行 git log --follow 期望像文件一样追出改名前目录里的全部历史 | --follow 的设计目标是「跟踪单个文件的完整生命周期」，不支持对目录路径做跨目录改名的统一追踪 | 追目录整体变化用普通路径日志加 rename 检测（git log --stat -M 路径）查看；想查目录里某个具体文件的历史用 git log --follow -- <新文件完整路径>；追溯大规模目录搬迁历史也可看 git log --follow 配合 --find-renames |
| 同一次提交里做了纯改名 + 微小内容修改，git log --follow 却没认出这是改名 | 纯改名 R100 相似度 100% 最容易识别；改名又改了关键大段内容（或文件特别小，比如只有 5 行改了 3 行）相似度急剧下降；另外重命名检测默认有文件数量上限 renameLimit | 小文件建议把「改名」与「改内容」拆成两个独立提交提交（先 git mv 单独提交，下一个提交再改内容）——这既是好习惯也让 --follow 永远 100% 追踪成功 |
| 用 git log --follow <路径> 没加 -- 分隔符，路径名碰巧和分支名/标签名一样时行为怪异或报错 | 位置参数不加 -- 时 Git 要先判断每个参数是 revision（分支/tag/SHA）还是路径（`--` 用来消除这种歧义） | 所有给 git log 查看单文件历史的命令养成固定格式：`git log [选项] --follow -- <文件路径>`，`--` 前面只能放 revision 或过滤选项 |

## 进阶实战：实测 22% 相似度改名在默认阈值与 `--find-renames=10%` 下的追踪差

正文演示了普通改名（相似度接近 100%）的 `--follow`，这里构造一个更硬核的情况：把 `src/old_name.py`（20 行）改名为 `config_dir/app.ini` 且**只保留 7 行原文、改写其余 13 行**，同时目录也变了。用 `git diff` 查看重命名分数，再对比默认 `--follow` 与加 `--find-renames=10%` 各自能追到几笔提交。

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

mkdir -p src config_dir
python -c "from pathlib import Path; Path('src/old_name.py').write_text(''.join(f'value_{i} = {i}\n' for i in range(1, 21)), encoding='utf-8')"
git add src/old_name.py
git commit -q -m "c1: create src/old_name.py"

python -c "from pathlib import Path; lines=[f'value_{i} = {i}' for i in range(1, 8)]+[f'changed_line_{i}_text' for i in range(8, 21)]; Path('config_dir/app.ini').write_text('\n'.join(lines)+'\n', encoding='utf-8')"
git rm -q src/old_name.py
git add config_dir/app.ini
git commit -q -m "c2: rename to config_dir/app.ini and rewrite most lines"
REN_SHA=$(git rev-parse HEAD)

echo "append tweak" >> config_dir/app.ini
git commit -q -am "c3: tune timeout option"

echo "== 1. 默认 50% 阈值下识别为删除+新增，降到 10% 后识别为重命名（显示真实 R 分数） =="
echo "at_default_50pct: $(git diff --find-renames --name-status "$REN_SHA~1" "$REN_SHA" | tr '\t' ' ' | tr '\n' ' ')"
echo "at_threshold_10pct: $(git diff --find-renames=10% --name-status "$REN_SHA~1" "$REN_SHA" | tr '\t' ' ')"

PLAIN_CNT=$(git log --follow --format='%h' -- config_dir/app.ini | wc -l | tr -d ' ')
LOW_CNT=$(git log --follow --find-renames=10% --format='%h' -- config_dir/app.ini | wc -l | tr -d ' ')
echo "default_follow_count=$PLAIN_CNT follow_with_find_renames_10pct_count=$LOW_CNT"
echo "-- default --follow log --"
git log --follow --oneline -- config_dir/app.ini
echo "-- --follow --find-renames=10% log --"
git log --follow --find-renames=10% --oneline -- config_dir/app.ini

[ "$PLAIN_CNT" -eq 2 ]
[ "$LOW_CNT" -eq 3 ]
echo "ALL_ASSERTIONS_PASSED"
```

下面是在 git 2.45.2.windows.1（Git Bash 仓库，实测 22% 相似度下改名追踪阈值差异） 环境实测执行这段脚本后的真实输出（进程正常结束，退出码 0）：

```text
== 1. 默认 50% 阈值下识别为删除+新增，降到 10% 后识别为重命名（显示真实 R 分数） ==
at_default_50pct: A config_dir/app.ini D src/old_name.py 
at_threshold_10pct: R022 src/old_name.py config_dir/app.ini
default_follow_count=2 follow_with_find_renames_10pct_count=3
-- default --follow log --
e70c120 c3: tune timeout option
286a157 c2: rename to config_dir/app.ini and rewrite most lines
-- --follow --find-renames=10% log --
e70c120 c3: tune timeout option
286a157 c2: rename to config_dir/app.ini and rewrite most lines
458787a c1: create src/old_name.py
ALL_ASSERTIONS_PASSED
```

第一组 `git diff` 输出就是铁证：在默认 50% 阈值下，这笔变更显示为两条互不相关的记录 `A config_dir/app.ini` 和 `D src/old_name.py`（Git 认为这是删掉了一个文件、新建了另一个文件）；加上 `--find-renames=10%` 后，同一笔提交立刻变成了 `R022 src/old_name.py config_dir/app.ini`——`R022` 里的 `022` 就是 Git 算出的相似度 **`22%`**！这个分数低于 50% 默认阈值、高于 10%，所以日志追踪结果出现了明确分叉：默认 `--follow` 只追到 `2` 笔（改名后那次调参 + 改名提交本身），看不到最早的 `c1: create src/old_name.py`；而加上 `--find-renames=10%` 后追到 `3` 笔，最早的创建提交 `c1` 完整出现在列表底部。由此得到一条极其实用的团队工程经验：**做文件改名时尽量「先纯改名提交、再单独提交内容大改」**，这样每次改名都是 100% 相似度，后人用默认的 `git log --follow` 不用加任何阈值参数就能一路追到底。

## 实战取舍：什么时候用这个方法，什么时候换

`--follow` 依赖内容相似度猜重命名，它擅长追「纯移动/改名文件」，追不了目录也怕改名时顺手重写一半。

- 日常追溯一个改过名、内容逐步演进的源码文件：直接 `git log --follow -- 新路径` 是最省事的写法，优先关注单文件历史。
- 某次提交同时把文件改了名又大改了内容导致 `--follow` 跟丢：用 `--find-renames=20%` 或 `10%` 降低相似度门槛，并在输出里确认 `R0xx` 重命名行。
- 刚执行重命名重构准备写提交：把 `git mv` 纯改名单独做成一笔 commit，下一个 commit 再改内容，后人不用加阈值参数也能 100% 追到底。
- 想查一个目录改名前里面所有文件的共同历史：别指望目录路径上的 `--follow`，改用 `git log --stat -M` 或 `git log --find-renames` 观察整个目录树的文件流动。
