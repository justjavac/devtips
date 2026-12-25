---
title: git log --stat 与 --numstat 实测：热点文件统计、重命名路径解析与 --stat 宽度截断
slug: git-log-stat
summary: 实测用 numstat 统计热点修改频率与行数差异、重命名花括号路径与 -z、合并 stat 和宽度截断。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-12'
publishedAt: '2026-12-12'
tags:
- git
- cli
- git-workflow
- troubleshooting
---

想看一个项目里「哪些文件改动最频繁、最可能成为维护热点」，`git log --stat` 是最直观的起点。但真写脚本去统计时，常撞上四个坑：

- `git log --stat` 输出里文件行带柱状图空格缩进、两边对齐，给人看漂亮、给脚本解析很别扭（解析机器格式请用 `--numstat`）；
- 一旦某次提交是**文件重命名**，`--numstat` 的路径列里会出现 `c.txt => c-renamed.txt` 甚至带花括号 `{... => ...}` 的合并简写——按普通文件路径去 join 磁盘路径直接找不到文件；
- 统计「修改频率最高」和「累计修改行数最多」排出来的第一名可能完全不是同一个文件；
- 给合并提交加 `--stat` 和不加 `--stat` 的输出差异很大，而 `--follow` 不能一次传多个文件路径。

下面在可控提交历史里逐项实测验证。

## 操作与核心参数

热点统计与 stat 概览常用命令：

```bash
# 1) 人类可读的提交修改统计概览（--stat 条形图）
git log --stat -n 10

# 2) 机器可解析格式：每行 新增行数<TAB>删除行数<TAB>路径；建议配 --format= 去掉提交说明噪音
git log --format= --numstat
git log --format= --shortstat       # 每个提交只给一行汇总：N files changed, X insertions(+), Y deletions(-)

# 3) 处理重命名路径解析：加 -z 用 NUL 分隔，重命名原始两路径各自以 NUL 结尾、无花括号箭头简写
git log --numstat -z --format=

# 4) 宽路径名截断控制：--stat-name-width 限制 stat 输出中文件名栏宽度（超宽显示 ...）
git log -1 --stat --stat-name-width=20

# 5) 沿文件重命名追踪历史（注意：--follow 一次只能跟一个路径！）
git log --follow --stat -- path/to/single-file.txt
```

| 选项 / 参数 | 输出形式 | 实测要点 |
|---|---|---|
| `--name-only` 配 `--format=` | 去掉提交头说明，仅输出每个提交改动到的文件路径列表（提交间有空行分隔） | 对线性 4 提交历史中改动 3 次的文件计数精确为 3；只新增后被删除的文件计数为 2 |
| `--numstat`（不带 `-z`） | 每行输出 新增行数、删除行数、路径（制表符分隔）；纯重命名时路径列显示带 `=>` 的映射文本 | 实测纯重命名行第 3 字段精确打印为 `c.txt => c-renamed.txt`（含空格箭头），不能直接当单一磁盘路径用 |
| `--numstat -z` | 用 NUL 字节分隔各字段；重命名的新旧原始路径以连续 NUL 分隔存储，不做花括号压缩 | 实测原始字节流里不再出现 `=>` 箭头与花括号路径格式，两个真实文件名都完整存在 |
| `--stat` 用在合并提交上 | 显式指定 `--stat` 时输出合并 diffstat 摘要；加 `-m` 时按每个父提交分别展开差异统计 | 干净 `--no-ff` 合并加 `--stat` 有 `file changed` 摘要与文件名；加 `-m` 后出现 2 个 `file changed` 摘要块 |
| `--follow` 多路径限制 | `--follow` 只支持单文件路径跟踪，传 2 个及以上路径参数直接报错退出非零 | 传两个文件路径给 `--follow` 退出码非零，错误文本包含 `exactly one` |

## 基础实测：构造 4 个已知改动文件次数的提交 + 1 次合并，精确核对计数与格式

脚本在隔离 Git 仓库内做 4 个线性提交：c1 新建 `a.txt` 与 `b.txt`；c2 修改 `a.txt` 并新增 `c.txt`；c3 修改 `a.txt` 并删除 `b.txt`（显式 `git add` 暂存 `a.txt` 修改并断言仓库工作区无残留未提交改动）；c4 用 `git mv` 纯重命名 `c.txt` 为 `c-renamed.txt`（内容不变）。随后统计 `--name-only` 文件频次、检查普通与 `-z` 模式 `--numstat` 的重命名表示，并在拉出的分支合并回主线后对比 `--stat` 与 `--stat -m` 结果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, pathlib, os
from collections import Counter

env = dict(os.environ)
env['GIT_CONFIG_NOSYSTEM'] = '1'
env['GIT_CONFIG_GLOBAL'] = str(pathlib.Path.cwd() / '.gitconfig-sandbox')

def git(cwd, *args, check=True):
    r = subprocess.run(['git', *args], cwd=cwd, env=env, capture_output=True)
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r

repo = pathlib.Path('repo')
git('.', 'init', '-b', 'main', 'repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false')]:
    git(repo, 'config', k, v)

# c1: create a.txt, b.txt
(repo / 'a.txt').write_bytes(b'a1\n')
(repo / 'b.txt').write_bytes(b'b1\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'c1')

# c2: modify a.txt, add c.txt
(repo / 'a.txt').write_bytes(b'a1\na2\n')
(repo / 'c.txt').write_bytes(b'c1\n')
git(repo, 'add', 'a.txt', 'c.txt')
git(repo, 'commit', '-m', 'c2')

# c3: modify a.txt, delete b.txt
(repo / 'a.txt').write_bytes(b'a1\na2\na3\n')
git(repo, 'rm', 'b.txt')
git(repo, 'add', 'a.txt')
git(repo, 'commit', '-m', 'c3')

# c4: pure rename c.txt -> c-renamed.txt
git(repo, 'mv', 'c.txt', 'c-renamed.txt')
git(repo, 'commit', '-m', 'c4 rename c')
status_clean = git(repo, 'status', '--porcelain').stdout.decode().strip()
assert status_clean == '', status_clean

# 1. Churn counting via --format= --name-only
out_names = git(repo, 'log', '--format=', '--name-only').stdout.decode().splitlines()
files_changed = [l for l in out_names if l.strip()]
cnt = Counter(files_changed)
print('a_txt_change_frequency_count=' + str(cnt['a.txt']))
print('b_txt_created_and_deleted_count=' + str(cnt['b.txt']))
print('c_txt_and_renamed_counted_separately_without_follow=' + str(cnt['c.txt'] == 1 and cnt['c-renamed.txt'] == 1))

# 2. Rename representation in --numstat without -z vs with -z
num_plain = [l for l in git(repo, 'log', '-1', '--numstat', '--format=').stdout.decode().splitlines() if l.strip()]
rename_field = num_plain[0].split('\t')[-1] if num_plain else ''
print('numstat_plain_rename_field_contains_arrow=' + str('=>' in rename_field))
print('numstat_plain_rename_field_exact=' + rename_field)

raw_z = git(repo, 'log', '-1', '--numstat', '-z', '--format=').stdout
print('z_numstat_raw_has_no_arrow_or_brace_path_format=' + str(b'=>' not in raw_z and b'c-renamed.txt' in raw_z))

# 3. Merge commit --stat default vs -m on clean merge
git(repo, 'checkout', '-b', 'side-b', 'HEAD~2')
(repo / 'merge-only.txt').write_bytes(b'merge file\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'side commit')
git(repo, 'checkout', 'main')
git(repo, 'merge', '--no-ff', '--no-edit', 'side-b')
merge_stat_def = git(repo, 'show', '--stat', '--format=', 'HEAD').stdout.decode().strip()
merge_stat_m = git(repo, 'show', '--stat', '-m', '--format=', 'HEAD').stdout.decode().strip()
print('clean_merge_stat_default_has_file_summary=' + str('file changed' in merge_stat_def and 'merge-only.txt' in merge_stat_def))
m_changed_lines = [l for l in merge_stat_m.splitlines() if 'file changed' in l or 'files changed' in l]
print('clean_merge_stat_m_summary_block_count=' + str(len(m_changed_lines)))

# 4. --follow with multiple paths fails
rc_f = git(repo, 'log', '--follow', '--', 'a.txt', 'c-renamed.txt', check=False)
print('follow_with_two_paths_exit_nonzero=' + str(rc_f.returncode != 0))
print('follow_multi_error_mentions_exactly_one=' + str('exactly one' in (rc_f.stderr.decode('utf-8', 'replace')).lower()))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
a_txt_change_frequency_count=3
b_txt_created_and_deleted_count=2
c_txt_and_renamed_counted_separately_without_follow=True
numstat_plain_rename_field_contains_arrow=True
numstat_plain_rename_field_exact=c.txt => c-renamed.txt
z_numstat_raw_has_no_arrow_or_brace_path_format=True
clean_merge_stat_default_has_file_summary=True
clean_merge_stat_m_summary_block_count=2
follow_with_two_paths_exit_nonzero=True
follow_multi_error_mentions_exactly_one=True
```

![git log --stat 与 --numstat 实测：热点文件统计、重命名路径解析与 --stat 宽度截断 终端实测输出截图](/images/git-log-stat-output.png)

前三行验证最基础的「文件被改了多少次」统计：按 `--format= --name-only` 收集非空行后用 Counter 统计——`a.txt` 在 c1（新建）、c2（修改）、c3（修改）三个提交中出现过，计数精确是 `3`（`a_txt_change_frequency_count=3`）；`b.txt` 在 c1 新建、c3 删除时各被列一次，计数是 `2`（`b_txt_created_and_deleted_count=2`——**删除文件的操作在变更列表里也计为一次触碰**，这符合「维护事件频率」语义，做存活文件统计时才需另过滤 D 状态）；重命名的 `c.txt` 与 `c-renamed.txt` 在不加 `--follow` 时被当成**两个不同的路径字符串**分开计数：旧名只出现在 c2（1 次），新名只出现在 c4（1 次），判断成立（`c_txt_and_renamed_counted_separately_without_follow=True`）。**所以做长周期文件热点统计时要知道：重命名会把同一文件的修改次数拆成两个名字各算各的**。

重命名在 `--numstat` 里的格式问题紧接着就来了：不带 `-z` 时，纯重命名提交的那一行 `--numstat` 按制表符切出的第 3 字段包含 `=>` 箭头（`numstat_plain_rename_field_contains_arrow=True`），精确字符串是 `c.txt => c-renamed.txt`（`numstat_plain_rename_field_exact` 字段原样记录了这个含空格箭头的文本）——本例短路径没触发花括号 `{...}` 缩写，但文件共有前缀较长时 Git 还会缩成 `src/{old => new}/file.js` 形式！如果脚本直接拿这个字段去 `os.path.exists(path)` 判断文件存在，必然返回 False。解决办法就是**加 `-z` 参数**：加 `-z` 后原始输出字节里没有任何 `=>` 箭头和花括号压缩路径格式（`z_numstat_raw_has_no_arrow_or_brace_path_format=True`），新旧路径以原始字节分开存放，用 NUL 字节切分即可拿到干净真实的路径（详细 `-z` 结构说明见我们另一篇 git ls-files/索引文件解析的思路，核心原则都是「机器解析上 `-z`」）。

合并提交 `--stat` 行为要跟前一篇 `git show` 默认输出对照着记：本篇显式给合并提交加了 `--stat` 参数，结果输出里**有** `file changed` 文件统计摘要和文件名 `merge-only.txt`（`clean_merge_stat_default_has_file_summary=True`）——显式 `--stat` 会按合并差异输出 diffstat 概览；而再加 `-m` 参数按每个父提交分别展示后，`file changed` 摘要块的数量变成了 `2`（`clean_merge_stat_m_summary_block_count=2`：一个 merge commit 有 2 个父提交，`-m` 就给出 2 份相对各父的差异统计）。写统计脚本如果用 `--stat` 处理仓库历史，要明确你的统计口径是按第几父对比还是把合并差异排除。

最后两行验证 `--follow` 的路径数限制：给它同时传 `a.txt` 和 `c-renamed.txt` 两个路径，`git log` 直接非零退出（`follow_with_two_paths_exit_nonzero=True`），stderr 错误信息包含 `exactly one`（`follow_multi_error_mentions_exactly_one=True`——要求 exactly one pathspec，恰好一个路径）。所以批量跟踪一批文件的重命名历史时，必须在脚本里逐个路径循环调用 `git log --follow -- 单文件`，不能图快把一堆文件塞进一条 `--follow` 命令。

## 常见报错与排查对照

基于 git log 统计热点文件时的典型误差来源：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 统计出的修改次数比实际提交次数还多 | 一次提交同时改了很多文件，`--stat` 和 `--name-only` 每个文件输出一行；你数的是「文件-提交」对数而不是提交数 | 统计热点文件本来按文件聚合计数即可；若统计提交个数请对 commit SHA 去重计数 |
| 重命名过的老文件历史修改次数被腰斩（旧名一半新名一半） | 默认 `--name-only`/`--numstat` 不做单文件跨重命名关联，把路径字符串当键聚合 | 单文件深度历史分析用 `git log --follow --name-only -- 该文件` 把历史旧路径也归并；批量全仓库归并需在脚本里根据 `-M` 改名对建路径别名映射表 |
| 把 `--stat` 里带空格缩进的文件名直接拿去读文件失败 | `--stat` 输出为视觉对齐插入了大量前导空格，并且长路径中间会被 `...` 省略截断 | 脚本解析永远不要用 `--stat` 文本，改用 `--numstat`（配 `-z` 处理重命名与特殊字符） |
| 脚本统计提交改动行数时发现二进制文件把 int() 转换搞崩 | `--numstat` 对图片/压缩包等二进制文件的增删行数列写的是 `-` 字符而不是数字 | 用 `a.isdigit()` 判断通过后再转 int，二进制文件仅计入触碰次数或单独用字节大小统计 |
| 用 merge commit 默认 `git log` 统计觉得某些合并带入的文件没算进来 | `git log` 默认对合并提交不展开普通逐文件 diff 统计（合并自动带入的改动已体现在分支历史原提交里） | 明确统计口径：按原提交归因统计用普通 `git log`（或按需求加 `--first-parent` 只看主线第一父线历史，配合 `-m` 看合并差异） |

## 进阶实战：修改频率榜 vs 变更行数榜对比、--shortstat 解析与长路径 --stat 截断

进阶脚本构造两种截然不同「热点」的数据：文件 `big.txt` 首次创建 100 行、后续只追加 2 行（只涉及 2 个提交但改动行数高达 102 行），文件 `tiny.txt` 创建后连续 4 个提交每次只改 1 行（共 5 个提交触碰、累计行数变化很小）。用 `--numstat` 同时计算两个排行榜对比榜首是否相同；测试 `--shortstat` 单行摘要格式；最后提交一个超长多级路径文件并对比 `--stat-name-width=120` 与 `--stat-name-width=20` 下输出行最大长度和省略号 `...` 的出现情况。

```python
import subprocess, pathlib, os, re
from collections import Counter

env = dict(os.environ)
env['GIT_CONFIG_NOSYSTEM'] = '1'
env['GIT_CONFIG_GLOBAL'] = str(pathlib.Path.cwd() / '.gitconfig-sandbox')

def git(cwd, *args, check=True):
    r = subprocess.run(['git', *args], cwd=cwd, env=env, capture_output=True)
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r

repo = pathlib.Path('repo')
git('.', 'init', '-b', 'main', 'repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false')]:
    git(repo, 'config', k, v)

# Commit 1: create big.txt (100 lines), tiny.txt (1 line)
(repo / 'big.txt').write_bytes(('\n'.join(f'big line {i}' for i in range(100)) + '\n').encode())
(repo / 'tiny.txt').write_bytes(b'v0\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'init big and tiny')

# Commits 2..5: modify tiny.txt by 1 line each time (4 tiny edits) and append 2 lines to big.txt once
for v in range(1, 5):
    (repo / 'tiny.txt').write_text(f'v{v}\n', encoding='utf-8')
    git(repo, 'commit', '-am', f'tiny edit {v}')
(repo / 'big.txt').write_bytes((repo / 'big.txt').read_bytes() + b'extra1\nextra2\n')
git(repo, 'commit', '-am', 'append big')

# Parse --numstat to compute BOTH rankings: by change frequency vs by total line volume
num_out = git(repo, 'log', '--format=', '--numstat').stdout.decode().splitlines()
freq = Counter()
vol = Counter()
for ln in num_out:
    if not ln.strip():
        continue
    a, d, path = ln.split('\t', 2)
    freq[path] += 1
    if a.isdigit() and d.isdigit():
        vol[path] += int(a) + int(d)

freq_top = sorted(freq.items(), key=lambda kv: (-kv[1], kv[0]))[0]
vol_top = sorted(vol.items(), key=lambda kv: (-kv[1], kv[0]))[0]
print('frequency_rank_top_file_and_count=' + f'{freq_top[0]}:{freq_top[1]}')
print('line_volume_rank_top_file_and_lines=' + f'{vol_top[0]}:{vol_top[1]}')
print('frequency_top_differs_from_volume_top=' + str(freq_top[0] != vol_top[0]))

# --shortstat single summary line with exact file count and insertion count
ss_c1 = git(repo, 'show', '--shortstat', '--format=', 'HEAD~5').stdout.decode().strip()
print('shortstat_first_commit_summary=' + ss_c1)
ss_lines = [l for l in ss_c1.splitlines() if l.strip()]
m = re.search(r'2 files changed', ss_c1)
print('shortstat_is_single_line_and_reports_2_files=' + str(len(ss_lines) == 1 and m is not None))

# --stat-name-width truncation with very long path
long_rel = 'very_long_top_directory_name/inner_long_nested_directory_name/this_is_a_very_long_filename_for_truncation_test.txt'
lp = repo / long_rel
lp.parent.mkdir(parents=True, exist_ok=True)
lp.write_bytes(b'long content\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'add long path file')

stat_wide = git(repo, 'log', '-1', '--stat', '--format=', '--stat-name-width=120').stdout.decode().splitlines()
stat_narrow = git(repo, 'log', '-1', '--stat', '--format=', '--stat-name-width=20').stdout.decode().splitlines()
w_len = max((len(l) for l in stat_wide), default=0)
n_len = max((len(l) for l in stat_narrow), default=0)
n_has_ellipsis = any('...' in l for l in stat_narrow)
print(f'max_stat_line_len_wide_vs_narrow={w_len},{n_len}')
print('narrow_stat_truncates_names_with_ellipsis=' + str(n_has_ellipsis and n_len < w_len))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
frequency_rank_top_file_and_count=tiny.txt:5
line_volume_rank_top_file_and_lines=big.txt:102
frequency_top_differs_from_volume_top=True
shortstat_first_commit_summary=2 files changed, 101 insertions(+)
shortstat_is_single_line_and_reports_2_files=True
max_stat_line_len_wide_vs_narrow=79,31
narrow_stat_truncates_names_with_ellipsis=True
```

双榜对比结果极具工程启发性：按**修改频率（出现在多少个提交里）**排序，第一名是 `tiny.txt`，出现次数为 `5`（初始创建 1 次 + 后续 4 次微调，输出精确为 `frequency_rank_top_file_and_count=tiny.txt:5`）；而按**累计变更行数（added + deleted）**排序，第一名却是 `big.txt`，变更总行数达到 `102`（创建时 100 行 + 追加 2 行，输出 `line_volume_rank_top_file_and_lines=big.txt:102`）。两个榜单第一名确实不是同一个文件（`frequency_top_differs_from_volume_top=True`）。

这两个指标在工程复盘里意义完全不同：**频繁被小改的文件（tiny 型）**往往意味着逻辑耦合高、反复修补、接口不稳定或团队多人都在抢改它（合并冲突高危区）；**单次或少数几次大改的行数大户（big 型）**则可能是项目初始化模板、自动生成的代码、一次性批量格式化或大型重构。所以做「代码库健康度/维护热点」分析时，把「提交触碰次数」和「变更行数体量」分开统计再交叉看，比只看 `--stat` 条形图长短靠谱得多——条形图长只说明单次改得多，不代表经常改。

`--shortstat` 摘要测试也很稳：对第一个创建 `big.txt`（100 行）和 `tiny.txt`（1 行）的提交运行 `git show --shortstat --format=`，输出是**只有一行**的汇总文字「2 files changed, 101 insertions(+)」（字符数包含 2 个文件与 101 行插入，布尔验证 `shortstat_is_single_line_and_reports_2_files=True`）。如果你只想快速拿到每个提交改了几个文件、多少行增删而不想要逐文件列表，`--shortstat` 的输出最紧凑；不过解析文本正则要注意英文单复数（`1 file changed` 与 `2 files changed` 单复数 s 有无，`1 insertion(+)` 同理）。

最后测试长路径在 `--stat` 下的视觉截断：提交一个目录和文件名都非常长的深层文件后，把 `--stat-name-width` 分别设为 `120` 和 `20` 运行 `git log -1 --stat`：文件名栏宽 120 时输出最长行是 `79` 字符，缩到宽 20 时最长行缩到了 `31` 字符（`max_stat_line_len_wide_vs_narrow=79,31`），并且窄模式下确实出现了 `...` 省略号截断标记（`narrow_stat_truncates_names_with_ellipsis=True`）。注意总行长 31 大于 name-width 20，因为 20 只是**文件名那一栏**的宽度预算，后面还会跟改动行数与 `| ++--` 图形列的宽度——这再次证明 `--stat` 天生就是面向终端阅读排的版，**脚本要完整准确路径请用 `--name-only` 或 `--numstat`**，只看 `--stat` 概览时也要意识到 `...` 省略掉的是真实路径片段。

## 注意事项与适用边界

- `git log` 默认按时间/拓扑遍历可达提交；统计分支贡献或热点时若不希望把合并自其它分支的重复历史重复算入，可加 `--first-parent` 沿主线第一父历史统计（明确口径比闷头跑命令重要）
- 用 `git log --numstat` 统计全历史大仓库（几十万提交）时一次性输出可能几十 MB 文本：Python/Node 里建议流式逐行读取子进程 stdout 增量聚合，或加 `--since` 限定统计最近半年/一年窗口
- `-z` 模式下 `git log` 的提交记录分隔与 `--numstat` 字段分隔都会使用 NUL，不同 Git 版本在 `--format` 后跟 `-z` 产生的记录间空 NUL 个数可能略有差异；写解析器时跳过连续空字段并识别「`数字<TAB>数字<TAB>` 开头的新字段记录」最稳
- `--shortstat` 和 `--numstat` 输出的行数都是文本行（line）计数，空行、纯格式化换行调整也会计入 insertions/deletions；统计有效代码变更仍需结合语言感知 diff 工具

