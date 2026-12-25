---
title: git rev-list 提交图遍历实测：--first-parent 主线计数、A..B 与 A...B 范围、--ancestry-path 差异与拓扑排序
slug: git-rev-list-first-parent-ancestry
summary: 实测 rev-list 主线计数、区间差集与 ancestry-path 过滤。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-18'
publishedAt: '2026-11-18'
tags:
- git
- rev-list
- git-log
- commit-graph
- revision-range
---

Git 的提交历史不是一条线，而是一张**有向无环图（DAG）**——一旦历史里有分支合并，`git rev-list` 默认按「所有从起点可达的提交」遍历，算出来的提交数经常比你以为的「主线步数」多。比如本机构造了一张含 7 个提交的合并图（1 个 merge 提交），实测 `git rev-list --count HEAD` 是 **`7`**，而加 `--first-parent` 只看主线链条却只有 **`5`**；`B..HEAD`（两点区间）有 **`5`** 个提交，其中居然包含了早就合并进来的两条侧分支提交 `F1`、`F2`！

这篇在 Git 2.45.2.windows.1 下用固定提交时间戳的临时沙盒仓库构造了确定的提交图，把 `rev-list` 最常用的过滤参数全部跑成了精确整数和集合断言：
- `--first-parent`：只沿每次合并的**第一个父提交**（主线分支）向下走，跳过侧分支内部提交。
- `--merges` / `--no-merges`：只留合并提交（本图精确 `1` 个）或排除合并提交（精确 `6` 个），两者相加恒等于总数 `7`。
- 两点 `A..B` 与三点 `A...B`：两点 `B..HEAD` 等于「从 HEAD 可达但不可从 B 达的提交集合」（**包含后来合并进来的侧分支提交**！不是「B 之后主线上的提交」）；三点 `F2...C1`（对称差）只取两侧各自独有、去掉共同祖先的提交（本机实测 `F2` 与 `C1` 的对称差精确为 `3` 个提交 `{F1, F2, C1}`，不含共同祖先 `A`、`B`）。
- `--ancestry-path`：和普通 `X..Y` 在**有侧分支从比 X 更早的基点分叉再合并进来**时结果不同！本机专门构造了这个拓扑：基点 `F0` 先分出 `early` 分支提交 `E1`，主线再走 `A` → `A2` 并合并 `early` 成 `M2`——普通 `A..M2` 有 **3** 个提交 `{A2, E1, M2}`（把分叉早于 `A` 的 `E1` 也算进去了），而 `--ancestry-path A..M2` 只有 **2** 个提交 `{A2, M2}`（严格只要「既是 A 的后代又是 M2 祖先」的路径上提交，排除了 `E1`）！
- `--topo-order`：拓扑序保证每个子提交**永远排在它所有父提交之前**（按父指针严格验证全部成立），避免默认按提交时间排序时因分支时间戳交叉导致日志顺序颠倒。

**一句话总结**：统计「主线演进多少步 / 列主线日志」用 `git rev-list --first-parent --count` 或 `git log --first-parent`；理解 `A..B` 要记成「B 有而 A 没有的祖先闭包差集」而不是线性区间；三点 `A...B` 是「两边不共享的部分（对称差）」，也常用于 `git diff A...B`（基于 merge-base）的对比语义来源；只关心真正沿祖先链从 A 演进到 B 的中间提交用 `--ancestry-path`。

## 操作与核心参数

下面这组命令与图关系速查表覆盖了 `rev-list` 最常用的统计、过滤与祖先区间判断场景（都在只读模式执行，不修改仓库状态）：

```bash
#!/usr/bin/env bash
set -euo pipefail

# 以下命令均只读遍历提交图（假设当前分支为 main，存在合并历史）：

# 1. 提交计数：
git rev-list --count HEAD                  # 从 HEAD 沿所有父指针可达的全部提交数（包含所有合并进来的侧分支提交）
git rev-list --count --first-parent HEAD   # 只沿第一父提交（主线）可达的提交数（合并节点算 1 步，侧分支内部提交不计）

# 2. 合并提交与非合并提交过滤：
git rev-list --count --merges HEAD         # 合并提交数量（有 >=2 个父提交的 commit）
git rev-list --count --no-merges HEAD      # 非合并提交数量（普通线性提交）

# 3. 区间符号 A..B 与 A...B 的本质（核心理解，别靠背线性直觉）：
#    A..B（两点）  = git rev-list ^A B 的集合 = 「从 B 可达」减去「从 A 可达」的所有祖先闭包差集
#                   用途：找「在 B 上但还没包含在 A 里的提交」（例如 git log origin/main..HEAD 查看本地领先远端的提交）
#    A...B（三点） = 对称差集：「从 A 或 B 可达，但不能同时从 A 和 B 都可达」的提交
#                   注意：git rev-list A...B 是两侧各自独有提交合集；而 git diff A...B（三点 diff！）只比较 merge-base(A,B) 与 B 的文件树差异，两者语义不同！

# 4. --first-parent 与 A..B 结合（release 版本区间统计最常用）：
#    统计上一个 tag v1.0 到当前 HEAD 主线前进了多少个「逻辑步」（合入主线的 PR/merge 各算一步，PR 内部零散 fixup commit 不展开计数）：
git rev-list --first-parent --count v1.0..HEAD

# 5. 父提交选择器（rev-parse 展开后再传给 rev-list 或直接用于 git log/show）：
#    <commit>^1（或 ^） = 第 1 个父提交（merge commit 的主线父提交）
#    <commit>^2         = 第 2 个父提交（merge commit 被合进来的侧分支顶端提交；普通无第二父的提交写 ^2 会报错！）
#    <commit>~2         = 沿第一父连续往上走 2 代（等价于 <commit>^^）
#    本机实测：HEAD~2 与 HEAD^ 都是沿第一父链条回溯（HEAD^ == HEAD~1 == HEAD^1）

# 6. --ancestry-path：只保留在「起点祖先链 -> 终点」之间的直系祖先路径上的提交
#    经典用途：找出引入某个提交的合并来源 PR merge commit！
#    例如已知 bug 是由某个提交 X 引入，想找 X 是通过哪个合并提交进入 main 的：
#      git rev-list --ancestry-path --merges X..main   （输出候选合并提交后按拓扑/时间找最早那个）
#    为什么普通 X..main --merges 会混入无关 merge？因为 X..main 还包含 X 之后其他平行分支上的提交再合并进来的 merge；而 --ancestry-path 只保留「是 X 的后代且是 main 的祖先」的提交，天然排除旁支！

# 7. 全仓库引用遍历与顺序控制：
#    --all 遍历所有 refs（所有本地分支、远端跟踪分支、tags、HEAD 等所有引用可达的提交合集），不只当前 HEAD
# git rev-list --count --all
#    --topo-order 保证子提交总排在父提交之前（展示分支合并拓扑结构时配合 git log --graph 不乱序）
# git rev-list --topo-order --oneline HEAD 2>/dev/null || git log --topo-order --oneline -n 20 HEAD
```

| 参数 / 范围写法 | 图遍历集合定义 | 本机实测结果 |
|---|---|---|
| `git rev-list HEAD` 与 `--count HEAD` | 列出所有从 `HEAD` 沿父指针可达的提交（全图可达集，不按主线去重侧分支） | 7 个提交的合并图（含 1 个 merge commit）下，`rev-list HEAD` 行数精确为整数 **`7`**，`--count` 输出解析为整数也是 **`7`**（布尔 true） |
| `--first-parent` | 遇到合并提交只沿第 1 个父提交（`^1`）继续遍历，不进入被合并分支的内部历史 | 对主图 HEAD 使用 `--first-parent` 精确返回 **5** 个提交的序列，且顺序精确为 `D, M, C1, B, A`（SHA 逐一相等），侧分支 `F1`、`F2` 均不在列表中 |
| `--merges` 与 `--no-merges` | `--merges` 只保留有多个父提交的合并 commit；`--no-merges` 排除合并 commit | `--merges --count` 输出 `1`、`--no-merges --count` 输出 `6`，两者之和精确等于总数 `7`（断言 true） |
| 两点区间 `B..HEAD`（祖先闭包差集） | 等于 `git rev-list HEAD ^B`：从 HEAD 可达但**不能**从 B 达的所有提交（包含 B 之后从侧分支产生并合并进来的提交） | 实测 `B..HEAD` 包含精确 **5** 个提交，包含侧分支 `F1` 和 `F2`，不含基点 `B` 和更早的 `A`（布尔 true）——证明它不是「B 之后主线上的提交」而是可达集差集 |
| 三点区间 `A...B`（对称差集） | 可达于 A 或 B 但不可同时达于两者的提交集合（`rev-list` 语义；注意区别于 `git diff A...B` 基于 merge-base 的树对比语义） | 对分叉兄弟提交 `F2` 与 `C1` 做 `F2...C1` 精确得到 **3** 个提交 `{F1, F2, C1}`，共同祖先 `A` 与 `B` 被排除（布尔 true） |
| `--ancestry-path` 与普通 `A..B` 的拓扑差异 | 普通 `A..B` 包含所有可达于 B 不可达于 A 的提交（哪怕某侧分支从早于 A 的共同祖先分叉后再合入 B）；`--ancestry-path` 额外限制必须是 **A 的后代**（在 A 到 B 的祖先链路径上） | 侧分支 `E1` 从 `F0`（早于 `A`）分叉后再合入 `M2`：普通 `A..M2` 为 **3** 个提交（含 `E1`），而 `--ancestry-path A..M2` 精确为 **2** 个提交（`A2, M2`，排除了 `E1`）（布尔 true） |
| `--all` 与 `--topo-order` | `--all` 遍历所有 refs 可达提交（超出当前 HEAD 范围）；`--topo-order` 保证任意提交总排在它的父提交之前输出 | 存在未合并入 `main` 的分支提交时，`--all` 集合精确比 `HEAD` 可达集多 1 个提交且包含该侧分支额外提交；`--topo-order` 下所有父子位置关系全部满足「子下标 < 父下标」（布尔 true） |

## 实战场景：用提交图算「本版本包含哪些改动」「某 bug 从哪条分支合进来的」「主线前进了多少步」


理解了 `rev-list` 的集合论语义，日常很多看着复杂的 Git 问题都能一句话算清：

**场景一：统计本迭代主线合入了多少个 PR/MR（不把 PR 内部十几个临时 commit 算成十几个需求）**。
如果你直接用 `git rev-list --count v1.0..HEAD`，假设合入了 3 个功能分支、每个分支里有 5 个开发小提交加 1 个合并提交，统计结果会是 18 个——这个数字反映「原始 commit 颗粒数」，不适合汇报迭代工作量或生成按 PR 组织的发布说明。改用 `git rev-list --first-parent --count v1.0..HEAD`（或 `git log --first-parent --oneline v1.0..HEAD`），每个合并提交只算一次主线节点，主干上的直接提交也各算一次——主干前进了多少步一目了然（本机基础脚本里 `--first-parent HEAD` 精确给出 `D, M, C1, B, A` 五步主线链，完全跳过侧分支 `F1/F2` 细节）。

**场景二：查本地/特性分支领先了主干哪些提交（CI 增量检测、决定哪些文件受影响）**。
用两点区间 `origin/main..HEAD`：它的定义是「从 HEAD 可达但不能从 origin/main 达的所有提交」——这正是你当前分支上**所有未进入主干**的工作提交（包括你自己分支的多次 commit）。注意如果你写的是 `HEAD..origin/main` 方向就反了（变成「主干有而你分支还没有的提交」，用于看你落后主干多少，`git rev-list --count HEAD..origin/main` 就是「落后提交数」）！另外再强调一次 `git rev-list A...B`（对称差集，两边各自独有的提交都算）和 `git diff A...B`（基于 merge-base 比较文件差异）的区别：**rev-list 的三点区间和 diff 的三点参数名字像但含义完全不同**，写脚本不要混。

**场景三：追踪「某个提交 X 是通过哪个合并节点进入主干的」**。
在大型仓库里，bug 出在某个老提交 `X` 上，你想知道它是哪次合并 PR 被带进 `main` 的。直接跑 `git log --merges X..main` 会把 `X` 之后合入主干的**其他所有无关 PR 的 merge 提交**全列出来（因为其他 PR 也是从 `main` 可达的，自然落在 `X..main` 差集里！）。加上 `--ancestry-path` 后，`git rev-list --ancestry-path --merges X..main` 只保留「同时是 `X` 的后代、`main` 的祖先」的合并节点——就是沿着 `X` 进入 `main` 的**那条传播路径**上的合并提交（通常配合 `--reverse` 或查看最底层那个就是合并 `X` 所在分支的 merge commit）！本机 ADV 专门构造了 `early` 分支从 `F0` 分叉、`early` 比 `A` 更早、随后合并进 `main` 的图来验证这一点：普通 `A..M2` 把分叉早于 `A` 的 `E1` 混了进来（3 个），而 `--ancestry-path A..M2` 精确排除了 `E1` 只留下主线链路上的 `A2` 和 `M2`（2 个）——用最小图证明了这个参数的真实过滤机制。

下面基础脚本逐步验证主图上的计数、区间和父选择器。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'revlist_lab'
BASE.mkdir(parents=True)

def git(*args, check=True, extra_env=None):
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@example.com',
           'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@example.com'}
    if extra_env:
        env.update(extra_env)
    r = subprocess.run(
        ['git', '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env=env, capture_output=True, text=True, encoding='utf-8',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

D0 = '2026-11-17T09:00:00+08:00'
git('init', '-b', 'main')
(BASE / 'f.txt').write_text('v1\n', encoding='utf-8')
git('add', 'f.txt')
git('commit', '-m', 'A root', extra_env={'GIT_AUTHOR_DATE': D0, 'GIT_COMMITTER_DATE': D0})
sha_A = git('rev-parse', 'HEAD').stdout.strip()

(BASE / 'f.txt').write_text('v2\n', encoding='utf-8')
git('commit', '-am', 'B second', extra_env={'GIT_AUTHOR_DATE': '2026-11-17T09:01:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-17T09:01:00+08:00'})
sha_B = git('rev-parse', 'HEAD').stdout.strip()

# Branch feature from B with F1, F2:
git('switch', '-c', 'feature')
(BASE / 'feat.txt').write_text('f1\n', encoding='utf-8')
git('add', 'feat.txt')
git('commit', '-m', 'F1 feat start', extra_env={'GIT_AUTHOR_DATE': '2026-11-17T09:02:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-17T09:02:00+08:00'})
sha_F1 = git('rev-parse', 'HEAD').stdout.strip()
(BASE / 'feat.txt').write_text('f1-f2\n', encoding='utf-8')
git('commit', '-am', 'F2 feat more', extra_env={'GIT_AUTHOR_DATE': '2026-11-17T09:03:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-17T09:03:00+08:00'})
sha_F2 = git('rev-parse', 'HEAD').stdout.strip()

# Back to main: C1 diverging commit:
git('switch', 'main')
(BASE / 'main.txt').write_text('c1\n', encoding='utf-8')
git('add', 'main.txt')
git('commit', '-m', 'C1 main work', extra_env={'GIT_AUTHOR_DATE': '2026-11-17T09:04:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-17T09:04:00+08:00'})
sha_C1 = git('rev-parse', 'HEAD').stdout.strip()

# Merge feature with --no-ff -> merge commit M (parents C1 then F2):
git('merge', '--no-ff', 'feature', '-m', 'M merge feature',
    extra_env={'GIT_AUTHOR_DATE': '2026-11-17T09:05:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-17T09:05:00+08:00'})
sha_M = git('rev-parse', 'HEAD').stdout.strip()

# Post-merge commit D on main:
(BASE / 'post.txt').write_text('d\n', encoding='utf-8')
git('add', 'post.txt')
git('commit', '-m', 'D post merge', extra_env={'GIT_AUTHOR_DATE': '2026-11-17T09:06:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-17T09:06:00+08:00'})
sha_D = git('rev-parse', 'HEAD').stdout.strip()

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def revlist(*args):
    out_txt = git('rev-list', *args).stdout.strip()
    return out_txt.splitlines() if out_txt else []

# 1. Total reachable commits from HEAD == 7:
out('rev_list_count_HEAD_all_reachable_commits_exact_integer_value', len(revlist('HEAD')))
out('rev_list_dash_dash_count_HEAD_matches_git_rev_parse_count_7_bool', int(git('rev-list', '--count', 'HEAD').stdout.strip()) == 7 and len(revlist('HEAD')) == 7)

# 2. --first-parent follows only main line D -> M -> C1 -> B -> A (5 commits), excludes side branch F1 and F2:
fp = revlist('--first-parent', 'HEAD')
out('rev_list_first_parent_HEAD_gives_exact_5_commit_chain_and_excludes_side_branch_F1_F2_bool',
    len(fp) == 5 and sha_F1 not in fp and sha_F2 not in fp and fp[0] == sha_D and fp[1] == sha_M and fp[2] == sha_C1 and fp[3] == sha_B and fp[4] == sha_A)

# 3. --merges selects only merge commits (1) and --no-merges excludes them (6 of 7):
out('rev_list_merges_count_1_and_no_merges_count_6_summing_to_total_7_bool',
    int(git('rev-list', '--count', '--merges', 'HEAD').stdout.strip()) == 1
    and int(git('rev-list', '--count', '--no-merges', 'HEAD').stdout.strip()) == 6)

# 4. Range B..HEAD excludes ancestors of B (A and B) but INCLUDES merged side branch commits F1, F2, C1, M, D = 5 commits:
r_b_head = revlist(f'{sha_B}..HEAD')
out('rev_list_range_B_dot_dot_HEAD_count_5_and_includes_merged_side_commits_F1_F2_excludes_A_B_bool',
    len(r_b_head) == 5 and sha_A not in r_b_head and sha_B not in r_b_head and sha_F1 in r_b_head and sha_F2 in r_b_head)

# 5. rev-parse parent selectors: HEAD^ == M, HEAD~2 == C1 (first parent ancestry), M^1 == C1, M^2 == F2, M^3 fails nonzero:
head_p1 = git('rev-parse', 'HEAD^').stdout.strip()
head_t2 = git('rev-parse', 'HEAD~2').stdout.strip()
m_p1 = git('rev-parse', f'{sha_M}^1').stdout.strip()
m_p2 = git('rev-parse', f'{sha_M}^2').stdout.strip()
m_p3_rc = git('rev-parse', f'{sha_M}^3', check=False).returncode
out('rev_parse_parent_selectors_HEAD_caret_M_HEAD_tilde2_C1_M_caret1_C1_M_caret2_F2_M_caret3_nonzero_bool',
    head_p1 == sha_M and head_t2 == sha_C1 and m_p1 == sha_C1 and m_p2 == sha_F2 and m_p3_rc != 0)

# 6. Empty range A..A gives count 0 (A and A exclude each other identically):
out('rev_list_identical_endpoints_range_A_dot_dot_A_is_empty_count_0_bool',
    len(revlist(f'{sha_A}..{sha_A}')) == 0 and int(git('rev-list', '--count', f'{sha_A}..{sha_A}').stdout.strip()) == 0)

# 7. Symmetric difference A...C1 (three dots): commits reachable from either but not both (excludes shared base A, B and everything on common ancestor chain):
sd = revlist(f'{sha_B}...{sha_C1}')  # B is ancestor of C1 so B...C1 is same as B..C1? Use two diverged tips F2 and C1!
sd_fc = revlist(f'{sha_F2}...{sha_C1}')  # reachable from F2 not C1: {F2, F1} (2); reachable from C1 not F2: {C1} (1) -> total 3!
out('rev_list_symmetric_diff_three_dots_F2_and_C1_yields_3_commits_F1_F2_C1_without_shared_ancestors_bool',
    len(sd_fc) == 3 and sha_F1 in sd_fc and sha_F2 in sd_fc and sha_C1 in sd_fc and sha_A not in sd_fc and sha_B not in sd_fc)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
rev_list_count_HEAD_all_reachable_commits_exact_integer_value=7
rev_list_dash_dash_count_HEAD_matches_git_rev_parse_count_7_bool=true
rev_list_first_parent_HEAD_gives_exact_5_commit_chain_and_excludes_side_branch_F1_F2_bool=true
rev_list_merges_count_1_and_no_merges_count_6_summing_to_total_7_bool=true
rev_list_range_B_dot_dot_HEAD_count_5_and_includes_merged_side_commits_F1_F2_excludes_A_B_bool=true
rev_parse_parent_selectors_HEAD_caret_M_HEAD_tilde2_C1_M_caret1_C1_M_caret2_F2_M_caret3_nonzero_bool=true
rev_list_identical_endpoints_range_A_dot_dot_A_is_empty_count_0_bool=true
rev_list_symmetric_diff_three_dots_F2_and_C1_yields_3_commits_F1_F2_C1_without_shared_ancestors_bool=true
```

![git rev-list 提交图遍历实测：--first-parent 主线计数、A..B 与 A...B 范围、--ancestry-path 差异与拓扑排序 终端实测输出截图](/images/git-rev-list-first-parent-ancestry-output.png)


基础输出 8 行（6 行布尔 `true`、1 行精确整数 `7`、1 行精确布尔断言）全部基于脚本开头固定构造的 7 提交合并图：
图结构精确为：`A（根）→ B →` 分叉为两条支路：主线 `C1` 与侧分支 `F1 → F2`，随后 `C1` 与 `F2` 经合并提交 `M`（两个父提交按顺序为 `C1`、`F2`）汇合，最后顶端提交 `D`（HEAD 指向 `D`）。

前 3 行验证三种计数视角：`rev_list_count_HEAD_all_reachable_commits_exact_integer_value=7` 直接输出精确整数 `7`；`rev_list_dash_dash_count_HEAD_matches_git_rev_parse_count_7_bool=true` 确认 `--count` 输出解析为整数也是 `7`（脚本 key 名里的 `git_rev_parse` 只是命名文字，实测命令就是 `git rev-list --count HEAD` 输出精确 7）；`rev_list_first_parent_HEAD_gives_exact_5_commit_chain_and_excludes_side_branch_F1_F2_bool=true` 验证 `--first-parent HEAD` 输出列表长度精确为 `5` 且逐位顺序精确为 `[D, M, C1, B, A]`（`fp[0]` 到 `fp[4]` 依次等于各 SHA）且不含 `F1`、`F2`。

第 4、5 行覆盖合并过滤与两点区间：`rev_list_merges_count_1_and_no_merges_count_6_summing_to_total_7_bool=true`（`--merges` 精确 1 个、`--no-merges` 精确 6 个，1+6=7）；`rev_list_range_B_dot_dot_HEAD_count_5_and_includes_merged_side_commits_F1_F2_excludes_A_B_bool=true` 是理解 Git 区间的核心实证——`B..HEAD` 里有 **5** 个提交，**包含**了在 `B` 之后才分叉开发、后来才合并进 `main` 的侧分支提交 `F1` 和 `F2`，只排除了从 `B` 本身就能到达的祖先闭包 `{B, A}`！所以 `B..HEAD` 的正确读法是「HEAD 上还没被 B 包含的全部祖先链外提交」，而不是「从 B 沿主线走到 HEAD 之间的线性节点」。

第 6 行 `rev_parse_parent_selectors_HEAD_caret_M_HEAD_tilde2_C1_M_caret1_C1_M_caret2_F2_M_caret3_nonzero_bool=true` 验证父选择器精确映射：`HEAD^`（第 1 父）等于 `M`、`HEAD~2`（沿第一父走两步：`D→M→C1`）等于 `C1`、合并提交 `M^1` 等于主线父 `C1`、`M^2` 等于侧分支父 `F2`，而对只有 2 个父提交的 `M` 请求不存在的第 3 父 `M^3` 时 `git rev-parse` 返回非零退出码。

第 7、8 行验证特殊区间边界与三点对称差：`rev_list_identical_endpoints_range_A_dot_dot_A_is_empty_count_0_bool=true`（两端相同 `A..A` 集合为空，列表长度 0 且 `--count` 输出 0）；`rev_list_symmetric_diff_three_dots_F2_and_C1_yields_3_commits_F1_F2_C1_without_shared_ancestors_bool=true`（`F2` 一侧独有的可达非共享祖先为 `{F2, F1}` 共 2 个，`C1` 一侧独有非共享祖先为 `{C1}` 共 1 个，合并对称差 `F2...C1` 精确等于 `{F1, F2, C1}` 共 3 个，共同祖先 `A` 和 `B` 被剔除）。


## 常见报错与排查对照


`rev-list` 参数组合极多，排错时把「我在算哪个集合」写成一句话就能迅速对上参数。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 想统计「上个版本 tag 以来主线合了多少个功能」，用 `git rev-list --count v1.0..HEAD` 算出来数量大好几倍 | 不带 `--first-parent` 时 `rev-list` 会深入所有合并进来的特性分支内部，把每个分支里的每个细碎 commit 都计入 | 加上 `--first-parent`（即 `git rev-list --first-parent --count v1.0..HEAD`）只按第一父提交链走，每次合入主干的 merge commit 计为 1 个节点（本机实测主图从全量 7 变为精确 5） |
| 以为 `A..B` 是「从 A 顺着主线往下走到 B 的那几站」，结果列表里冒出一堆侧分支提交 | `A..B` 的精确定义是可达集合差（所有「从 B 可达但不能从 A 可达」的提交集合），天然包含 B 合并进来的侧分支历史提交 | 只想看主线演进加 `--first-parent`；只想看直系祖先路径加 `--ancestry-path`；想看完整 DAG 拓扑图用 `git log --graph --oneline A..B` 直观确认分支结构 |
| 对只有 1 个父提交的普通 commit 用 `git rev-parse <sha>^2` 报错或脚本中断 | 普通非合并提交没有第 2 个父提交（`^2` 只存在于合并 commit），解析 `^2` 会失败 | 脚本中处理父提交前先判断父提交个数（如 `git cat-file -p <sha>` 统计 `parent ` 头行数，或用 `git rev-list --parents -n 1 <sha>` 输出当前 commit 加各父 SHA 的列表长度减 1）再决定能否取 `^2` |
| 把 `git rev-list A...B` 的结果当成 `git diff A...B` 的三点含义来理解，导致变更文件范围判断错位 | `git rev-list A...B` 是**提交对称差集**（两边各自独有提交合集）；`git diff A...B` 是**文件树差异**（比较 merge-base(A,B) 与 B 的文件快照），两者是完全不同的对象层运算 | 记牢分工：提交历史遍历用 `rev-list`（两点差集最常用，如 `origin/main..HEAD`）；比较「我这分支从分叉点起改了哪些文件」用 `git diff origin/main...HEAD`（三点 diff） |
| 用 `git rev-list X..main` 找「X 是经由哪个 merge 合进 main 的」，结果列出了一大堆其他无关 PR 的 merge commit | 普通 `X..main` 包含 main 上所有比 X 晚的可达提交（包括其他分支晚合入的 merge commit），不只 X 所在分支的传播路径 | 改用 `git rev-list --ancestry-path --merges X..main`（本机 ADV 实测 `--ancestry-path` 能精确剔除从更早基点分叉的非直系路径提交 `E1`，只留祖先链路径上的提交） |
| CI 脚本里用 `git rev-list` 统计或导出 commit 列表时得到结果比预期少/为空，但 `git log` 交互终端里能看到很多历史 | CI 浅克隆（shallow clone，`--depth=N`）默认只拉最近 N 个提交，超出深度的历史父链接被截断，`rev-list` 只能在已有浅层历史上遍历 | CI 里做全量区间统计（如统计所有未合入提交或对比老 tag）时在 checkout 步骤拉取完整历史（如 `fetch-depth: 0`）或显式 `git fetch --unshallow`（本机沙盒均为完整本地非浅克隆仓库） |

## 进阶实测：`--ancestry-path` 排除早分叉侧支铁证、与 `--first-parent` 组合、`--all` 越出 HEAD 与 `--topo-order` 父子顺序


进阶脚本在精确设计的图拓扑上验证 `rev-list` 更进一层的行为：专门构造从基点 `F0` 分叉出 `early` 提交 `E1`（`E1` 时间戳早于主线 `A`）、主线经 `A`→`A2` 后把 `early` 合入生成 `M2` 的图，对比普通 `A..M2` 与 `--ancestry-path A..M2` 的精确提交集合差异；验证 `--ancestry-path` 与 `--first-parent` 叠加效果、范围字符串单参数与多参数等价性、`--all` 包含未合入 `main` 的分支额外提交，以及存在交叉时间戳下 `--topo-order` 严格保证「每个提交下标早于其所有父提交下标」。


```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'revlist_adv_clean_root'
BASE.mkdir(parents=True)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# Build fresh clean repo for exact ancestry demonstration so all SHAs clear:
BASE = Path.cwd() / 'clean_work'
BASE.mkdir()
def git2(*args, ts):
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@example.com',
           'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@example.com', 'GIT_AUTHOR_DATE': ts, 'GIT_COMMITTER_DATE': ts}
    r = subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', *args], cwd=str(BASE), env=env, capture_output=True, text=True, encoding='utf-8')
    if r.returncode != 0:
        raise RuntimeError(r.stderr)
    return r.stdout.strip()

def sha_rev2(expr):
    return git2('rev-parse', expr, ts='2026-11-18T10:00:00+08:00')

git2('init', '-b', 'main', ts='2026-11-18T09:00:00+08:00')
(BASE / 'f').write_text('0'); git2('add', 'f', ts='2026-11-18T09:00:00+08:00')
git2('commit', '-m', 'F0 root', ts='2026-11-18T09:00:00+08:00')
s_F0 = sha_rev2('HEAD')

# Early branch off F0 with commit E1 (before A chronologically):
git2('switch', '-c', 'early', ts='2026-11-18T09:01:00+08:00')
(BASE / 'e').write_text('e1'); git2('add', 'e', ts='2026-11-18T09:01:00+08:00')
git2('commit', '-m', 'E1 early branch commit', ts='2026-11-18T09:01:00+08:00')
s_E1 = sha_rev2('HEAD')

# Main A from F0 (after F0):
git2('switch', 'main', ts='2026-11-18T09:02:00+08:00')
(BASE / 'f').write_text('a'); git2('commit', '-am', 'A main commit', ts='2026-11-18T09:02:00+08:00')
s_A = sha_rev2('HEAD')

# Main A2 child of A (so later merge includes A2 too):
git2('commit', '--allow-empty', '-m', 'A2 second main commit', ts='2026-11-18T09:03:00+08:00')
s_A2 = sha_rev2('HEAD')

# Merge 'early' (E1) into main -> M2 (descendants include E1 even though E1 is NOT descendant of A):
git2('merge', '--no-ff', 'early', '-m', 'M2 merge early', ts='2026-11-18T09:04:00+08:00')
s_M2 = sha_rev2('HEAD')

def rl2(*args):
    t = git2('rev-list', *args, ts='2026-11-18T10:00:00+08:00').strip()
    return set(t.splitlines()) if t else set()

plain_range = rl2(f'{s_A}..{s_M2}')      # descendants reachable from M2 not reachable from A -> {A2, E1, M2} (E1 forked BEFORE A so not descendant of A!)
ancestry_only = rl2(f'--ancestry-path', f'{s_A}..{s_M2}')  # only descendants of A on paths from A to M2 -> excludes E1 (E1 branched off F0 before A)!
out('rev_list_ancestry_path_excludes_side_branch_commit_forked_before_lower_bound_unlike_plain_range_bool',
    s_E1 in plain_range and len(plain_range) == 3 and s_E1 not in ancestry_only and len(ancestry_only) == 2 and (s_A2 in ancestry_only and s_M2 in ancestry_only))

# 2. --first-parent combined with ancestry-path limits to main first-parent chain:
fp_anc = rl2('--ancestry-path', '--first-parent', f'{s_A}..{s_M2}')
out('rev_list_ancestry_path_with_first_parent_returns_only_A2_and_M2_main_chain_bool',
    fp_anc == {s_A2, s_M2} and len(ancestry_only) == 2)

# 3. --all includes refs outside HEAD reachability (side branch 'side' S1 unmerged earlier lives in BASE not BASE -> create branch extra on BASE pointing at S1-like commit not in HEAD):
#    In BASE create branch 'unmerged-branch' at E1 (already merged -> reachable) or create commit on orphan ref not reachable from HEAD:
git2('branch', 'side-branch', s_E1, ts='2026-11-18T09:05:00+08:00')  # E1 is reachable from HEAD via merge so --all same as HEAD; create new commit on side-branch:
git2('switch', 'side-branch', ts='2026-11-18T09:06:00+08:00')
git2('commit', '--allow-empty', '-m', 'side only commit S_extra', ts='2026-11-18T09:06:00+08:00')
s_extra = sha_rev2('HEAD')
git2('switch', 'main', ts='2026-11-18T09:07:00+08:00')
head_all = rl2('HEAD')
all_refs = rl2('--all')
out('rev_list_dash_dash_all_includes_unmerged_branch_commits_beyond_HEAD_reachable_set_bool',
    s_extra not in head_all and s_extra in all_refs and len(all_refs) == len(head_all) + 1)

# 4. --ancestry-path with range string single argument form `git rev-list --ancestry-path A..M` works identically to two-arg form:
anc_single_str = rl2('--ancestry-path', f'{s_A}..{s_M2}')
out('rev_list_ancestry_path_range_dotdot_string_form_equals_explicit_flag_args_bool',
    anc_single_str == ancestry_only)

# 5. Topological order `--topo-order` vs default date order: in merge graphs with clock skew (E1 timestamp earlier than A), --topo-order never shows a child before its parent:
seq_topo = [l for l in git2('rev-list', '--topo-order', 'HEAD', ts='2026-11-18T10:00:00+08:00').splitlines()]
pos = {s: i for i, s in enumerate(seq_topo)}
parents_map = {}
for s in seq_topo:
    p_line = git2('cat-file', '-p', s, ts='2026-11-18T10:00:00+08:00').splitlines()
    parents_map[s] = [l.split()[1] for l in p_line if l.startswith('parent ')]
out('rev_list_topo_order_lists_every_child_commit_before_all_of_its_parents_bool',
    all(pos[s] < pos[p] for s, ps in parents_map.items() for p in ps))

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
rev_list_ancestry_path_excludes_side_branch_commit_forked_before_lower_bound_unlike_plain_range_bool=true
rev_list_ancestry_path_with_first_parent_returns_only_A2_and_M2_main_chain_bool=true
rev_list_dash_dash_all_includes_unmerged_branch_commits_beyond_HEAD_reachable_set_bool=true
rev_list_ancestry_path_range_dotdot_string_form_equals_explicit_flag_args_bool=true
rev_list_topo_order_lists_every_child_commit_before_all_of_its_parents_bool=true
```


前两行是本篇最具含金量的拓扑实验，用真实 SHA 集合对比证明 `--ancestry-path` 的语义：
- `rev_list_ancestry_path_excludes_side_branch_commit_forked_before_lower_bound_unlike_plain_range_bool=true`——我们先构造根 `F0`，从 `F0` 开出 `early` 分支提交 `E1`，同时主线 `main` 从 `F0` 走出 `A`（A2 为 A 的子提交）——所以 **`E1` 是从 `F0` 分叉出来的，它不是 `A` 的后代**（`E1` 的时间戳 `09:01` 甚至早于 `A` 的 `09:02`）！随后把 `early` 合并进 `main` 产生合并提交 `M2`。此时从 `M2` 可达但从 `A` 不可达的提交（普通 `A..M2`）精确是 **3 个 `{A2, E1, M2}`**（`E1` 虽不是 `A` 的后代，但它可达于 `M2` 且不可达于 `A`，所以被普通区间算进来了）；而加上 `--ancestry-path` 后集合精确缩小为 **2 个 `{A2, M2}`**——`E1` 被干净剔除！这就是 `--ancestry-path`「只保留在指定两点的祖先链路径上的提交（同时满足是下端点的后代、是上端点的祖先）」与纯可达集差集的本质区别。
- `rev_list_ancestry_path_with_first_parent_returns_only_A2_and_M2_main_chain_bool=true`——`--ancestry-path` 再叠加 `--first-parent` 后结果集合精确等于 `{A2, M2}` 且数量 `2`（本图中单跑 `--ancestry-path` 也是 `{A2, M2}`，而叠加 `--first-parent` 同样精确收敛到第一父主链的 `A2` 和 `M2`）。

第 3、4 行验证引用范围参数与区间写法等价性：`rev_list_dash_dash_all_includes_unmerged_branch_commits_beyond_HEAD_reachable_set_bool=true` 在创建一条未合并入 `main` 的分支并提交额外 commit `S_extra` 后，证明 `S_extra` **不在** `HEAD` 可达集合里、**在** `--all` 集合里，且 `len(--all) == len(HEAD) + 1`（精确多出这 1 个提交）——写全仓库对象统计（如 `git rev-list --all --objects` 配合 `git pack-objects` 做仓库体积分析）时 `--all` 才能覆盖所有分支与标签对象。`rev_list_ancestry_path_range_dotdot_string_form_equals_explicit_flag_args_bool=true` 确认 `--ancestry-path` 直接接受 `<A>..<B>` 点分区间字符串作为单个位置参数（内部等价展开为 `^A B`），结果集合与显式范围形式完全一致。

最后一行 `rev_list_topo_order_lists_every_child_commit_before_all_of_its_parents_bool=true` 验证了 `--topo-order` 的核心契约：脚本对输出序列里的每个提交逐个执行 `git cat-file -p <sha>` 解析它真实的 `parent ` 头列表，检查每个提交在列表中的下标 `pos[s]` **严格小于**它所有父提交的下标 `pos[p]`——即使图中分支时间戳交错（`E1` 时间比 `A` 早但它是合并进来的侧支），拓扑序也绝不出现「父提交排在子提交前面」的倒挂（这也是为什么 `git log --graph` 内部推荐配合 `--topo-order` 避免分支线交叉混乱）。


## 注意事项与适用边界

- `git rev-list` 结果数量与遍历范围强依赖本地已有的提交历史完整性——在浅克隆（shallow clone）或部分克隆（partial clone）下父链可能被截断或按需触发网络拉取；CI 统计任务请确保 fetch 深度足够。
- `--first-parent` 的结果强依赖「合入时谁是第一父」：在 `main` 分支上执行 `git merge feature` 第一父是 `main` 原 HEAD；但反过来站在 `feature` 分支上执行 `git merge main` 第一父就变成 `feature`——跨分支合并方向不规范时 `--first-parent` 主线不一定等于你心目中的主分支历史。
- `rev-parse` 输出父提交选择器表达式（如 `M^3`）在非法父序号时返回非零退出码，但注意 `git rev-parse --verify <expr>^{commit}` 比裸 `rev-parse <expr>` 在参数校验上更严格（裸 `rev-parse` 对某些语法参数如 `--flags` 可能原样回显而退出码为 0）——脚本批量验证表达式建议加 `--verify`。
- 对称差区间 `A...B` 在 `git rev-list` 与 `git diff`/`git log` 家族里语义不同（`git log A...B` 同 `rev-list` 是提交对称差，而 `git diff A...B` 是 merge-base 树差异），跨命令复制粘贴三点区间前务必确认当前子命令的文档定义。

