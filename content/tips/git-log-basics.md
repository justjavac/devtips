---
title: git log 检索与历史分析实测：--author 与 --grep 大小写差异、-S 与 -G 取舍、--first-parent
slug: git-log-basics
summary: 实测 git log 格式化、author 与 grep 大小写差异、-S 与 -G 及 first-parent。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-06'
publishedAt: '2026-12-06'
tags:
- git
- git-log
- history
- pickaxe
- cli
---

`git log` 几乎每个开发者每天都敲，但真正在历史里找「谁引入了这个 bug」「哪次提交删掉了这个函数」「某个配置值是谁从 30 改成 60 的」时，很多人还是只会 `git log --oneline` 往下翻几屏，或者用平台网页的搜索框慢慢找。

本文固定作者、提交说明与提交时间构造了一条包含分支未合并提交、后续删除文件、改参数值与删配置行的测试历史，在本机 Git 2.45.2 下逐项实测 `git log` 的高频检索参数。其中有几组对比结论和很多人的日常印象正好相反：`--author` 默认不区分大小写而 `--grep` 默认区分大小写、`-S` 搜不到只改参数值的提交而 `-G` 能搜到、已经 `git rm` 的文件照样能翻出完整历史等。

## 操作与核心参数

日常查历史最实用的一组 `git log` 命令（路径参数统一放在 `--` 后面防止与分支名歧义）：

```bash
# 1. 紧凑单行格式 + 指定日期格式（不要在脚本里依赖默认日期区域格式）
git log --format='%h | %ad | %an | %s' --date=short -n 10

# 2. 按作者筛选（默认不区分大小写、支持正则）与按提交说明筛选（默认区分大小写，-i 忽略大小写）
git log --author='^Alice' --oneline
git log --grep='fix' --oneline
git log -i --grep='FIX' --oneline

# 3. 查某个文件的完整历史（即使文件后来被 git rm 删除了也能查到！）
git log --follow --oneline -- path/to/deleted-file.py

# 4. 找引入/删除某字符串的提交（-S 按出现次数变化）；找改动行里包含某正则的提交（-G）
git log -S 'def process_order' --oneline -- src/
git log -G 'timeout_sec\s*=' --oneline -- config.py

# 5. 只看主干第一父链（忽略侧分支内部细碎的中间提交）+ 分页查看
git log --first-parent --oneline
git log -n 5 --skip=10 --oneline -- path/to/file

# 6. 日期范围过滤：纯日期 --until 会包含当天一整天（到 23:59:59）
git log --since=2026-11-01 --until=2026-11-03 --oneline
```

| 参数 / 选项 | 真实行为规则 | 本机实测结果 |
|---|---|---|
| `--oneline` | 等价于 `--pretty=oneline --abbrev-commit`：短哈希（默认 7 位起步）加单行主题 | main 上 6 个提交输出 6 行，哈希前缀长度 7 |
| `--author=<正则>` | 按作者名/邮箱匹配正则，默认不区分大小写，`.` 与 `^` 等正则符号生效 | `Alice`、`alice`、`Al.ce` 三种写法均匹配 3 条 |
| `--grep=<正则>` 与 `-i` | 按提交说明过滤正则，默认区分大小写；加 `-i`（`--regexp-ignore-case`）后不区分 | `--grep=FIX` 得 0 条，加 `-i` 后得 2 条 |
| `-n <数>` 与 `--skip=<数>` | 限制最多输出条数与跳过开头多少条，常用于终端分页 | `--skip=1 -n 2` 准确返回次新与第三新的 2 条主题 |
| `-- <路径>` 历史过滤 | 只列触及该路径的提交；即使文件后来被删除，历史记录依然保留可查 | 已被 `git rm` 的 login.py 仍返回 3 条历史提交 |
| `--all` 对比默认（HEAD） | 默认只列当前 HEAD 可达提交；`--all` 包含所有分支和标签引用可达提交 | `--all` 包含未合并 topic 分支提交，默认 HEAD 不包含 |

## 基础实测：格式化、筛选大小写、分页、反向、已删文件与 --all 对比

脚本在干净临时目录固定 GIT_AUTHOR_DATE 与 GIT_COMMITTER_DATE 创建 5 个不同作者、不同提交说明和改动文件的提交，中途切出 `topic` 分支打一个未合回 `main` 的提交，最后在 `main` 上修改 README 并 `git rm` 删除 `login.py` 提交。随后用 Python 驱动 git 逐项采集 `--oneline`、`--format`、`--author`、`--grep`、`--skip`、`--reverse`、路径过滤和 `--all` 的真实输出。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'log_lab'
BASE.mkdir()

def git(*args, check=True, env_extra=None):
    env = dict(os.environ)
    if env_extra:
        env.update(env_extra)
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env=env, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

def commit_file(name, content, msg, author_name, date_str):
    p = BASE / name
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding='utf-8', newline='\n')
    git('add', name)
    git('commit', '--author', f'{author_name} <{author_name.lower()}@example.com>', '-m', msg,
        env_extra={'GIT_AUTHOR_DATE': date_str, 'GIT_COMMITTER_DATE': date_str})

git('init', '-b', 'main')
commit_file('login.py', 'v1\n', 'feat add login page', 'Alice', '2026-11-01T09:00:00+08:00')
commit_file('login.py', 'v2\nretry_timeout = 3\n', 'fix login timeout retry', 'Bob', '2026-11-02T09:00:00+08:00')
commit_file('README.md', 'docs\n', 'docs initial readme', 'Bob', '2026-11-02T15:00:00+08:00')
commit_file('README.md', 'docs v2\n', 'chore update README docs', 'Alice', '2026-11-03T09:00:00+08:00')

git('checkout', '-b', 'topic')
commit_file('topic.txt', 'side\n', 'feat draft topic only', 'Carol', '2026-11-04T09:00:00+08:00')
git('checkout', 'main')

commit_file('README.md', 'docs v3\n', 'fix README typo', 'Bob', '2026-11-05T09:00:00+08:00')
# Remove login.py in a later commit to test historical path filtering
git('rm', 'login.py', env_extra={'GIT_COMMITTER_DATE': '2026-11-06T09:00:00+08:00'})
git('commit', '--author', 'Alice <alice@example.com>', '-m', 'chore remove legacy login',
    env_extra={'GIT_AUTHOR_DATE': '2026-11-06T09:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-06T09:00:00+08:00'})

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

oneline = git('log', '--oneline').stdout.splitlines()
out('oneline_main_commit_count', len(oneline))
out('oneline_first_line_token_count_ge_2', str(len(oneline[0].split(' ', 1)) == 2).lower())
out('oneline_hash_token_length', len(oneline[0].split(' ')[0]))

one_fmt = git('log', '-n', '1', '--format=%h|%s|%an|%ad', '--date=short').stdout.strip().split('|')
out('format_fields_count', len(one_fmt))
out('newest_subject_on_main', one_fmt[1])
out('newest_author_on_main', one_fmt[2])
out('newest_date_short', one_fmt[3])

a_cap = git('log', '--author=Alice', '--format=%s').stdout.splitlines()
a_low = git('log', '--author=alice', '--format=%s').stdout.splitlines()
a_anchor = git('log', '--author=^Alice', '--format=%s').stdout.splitlines()
a_dot = git('log', '--author=Al.ce', '--format=%s').stdout.splitlines()
out('author_capital_alice_count', len(a_cap))
out('author_lower_alice_case_sensitive_count', len(a_low))
out('author_caret_anchor_count', len(a_anchor))
out('author_dot_regex_count', len(a_dot))

g_fix = git('log', '--grep=fix', '--format=%s').stdout.splitlines()
g_fix_upper = git('log', '--grep=FIX', '--format=%s').stdout.splitlines()
g_fix_upper_i = git('log', '-i', '--grep=FIX', '--format=%s').stdout.splitlines()
out('grep_lower_fix_count', len(g_fix))
out('grep_upper_fix_without_i_count', len(g_fix_upper))
out('grep_upper_fix_with_dash_i_count', len(g_fix_upper_i))

skip2 = git('log', '-n', '2', '--skip=1', '--format=%s').stdout.splitlines()
out('skip1_max2_subjects', ','.join(skip2))

rev = git('log', '--reverse', '--format=%s').stdout.splitlines()
def_rev = git('log', '--format=%s').stdout.splitlines()
out('reverse_equals_reversed_default_order', rev == list(reversed(def_rev)))
out('reverse_first_subject', rev[0])

p_login = git('log', '--format=%s', '--', 'login.py').stdout.splitlines()
p_readme = git('log', '--format=%s', '--', 'README.md').stdout.splitlines()
out('deleted_file_login_py_history_count', len(p_login))
out('readme_history_count', len(p_readme))
out('login_py_history_includes_delete_commit', any('remove legacy login' in s for s in p_login))

all_s = git('log', '--all', '--format=%s').stdout
head_s = git('log', '--format=%s').stdout
out('all_includes_unmerged_topic_commit', 'feat draft topic only' in all_s)
out('head_excludes_unmerged_topic_commit', 'feat draft topic only' not in head_s)

assert rev == list(reversed(def_rev)) and len(a_cap) >= 2
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
oneline_main_commit_count=6
oneline_first_line_token_count_ge_2=true
oneline_hash_token_length=7
format_fields_count=4
newest_subject_on_main=chore remove legacy login
newest_author_on_main=Alice
newest_date_short=2026-11-06
author_capital_alice_count=3
author_lower_alice_case_sensitive_count=3
author_caret_anchor_count=3
author_dot_regex_count=3
grep_lower_fix_count=2
grep_upper_fix_without_i_count=0
grep_upper_fix_with_dash_i_count=2
skip1_max2_subjects=fix README typo,chore update README docs
reverse_equals_reversed_default_order=true
reverse_first_subject=feat add login page
deleted_file_login_py_history_count=3
readme_history_count=3
login_py_history_includes_delete_commit=true
all_includes_unmerged_topic_commit=true
head_excludes_unmerged_topic_commit=true
```

![git log 检索与历史分析实测：--author 与 --grep 大小写差异、-S 与 -G 取舍、--first-parent 终端实测输出截图](/images/git-log-basics-output.png)


格式化与分页部分：`--oneline` 在当前 `main` 分支上返回 `oneline_main_commit_count=6` 行，首个短哈希令牌长度为 `7`（`oneline_hash_token_length=7`）。用 `--format='%h|%s|%an|%ad' --date=short -n 1` 提取管道分隔的四段字段（`format_fields_count=4`），最新提交的主题、作者和短日期分别是 `chore remove legacy login`、`Alice`、`2026-11-06`（对应 `newest_subject_on_main`、`newest_author_on_main`、`newest_date_short`）。写自动化统计脚本时固定加 `--date=short`（或 `iso-strict`）很重要，否则 Git 默认日期格式在跨地区环境下不好稳定解析。

两组筛选器的大小写行为正好相反，这是本文实测最值得记住的对比：
- `--author` 默认**不区分大小写**，并且按**正则表达式**匹配。我们分别传 `--author=Alice`、`--author=alice` 和正则点通配 `--author='Al.ce'`，三者都找到了 **3 条** Alice 的提交（`author_capital_alice_count=3`、`author_lower_alice_case_sensitive_count=3`、`author_dot_regex_count=3`），加正则锚点 `^Alice` 也是 3 条（`author_caret_anchor_count=3`）。
- `--grep` 默认**区分大小写**！提交说明里有小写 `fix` 的提交有 2 条（`--grep=fix` 得 `grep_lower_fix_count=2`），换成大写 `--grep=FIX` 直接变成 **0 条**（`grep_upper_fix_without_i_count=0`），加上 `-i` 参数后才重新找回这 2 条（`grep_upper_fix_with_dash_i_count=2`）。所以搜提交说明找不着时，先加 `-i` 排除大小写问题。

分页和顺序方面：`--skip=1 -n 2` 跳过最新的一条提交后准确返回接下来两条主题（`skip1_max2_subjects=fix README typo,chore update README docs`）；`--reverse` 输出的列表与默认逆序后的列表完全相等（`reverse_equals_reversed_default_order=true`），最早那条提交排在第一位（`reverse_first_subject=feat add login page`）。写回放式重放或按时间先后分析演进的脚本时，`git log --reverse` 比自己在代码里倒序列表方便得多。

文件路径与分支范围方面有两个非常实用的结论：
1. **`git rm` 删除的文件不会从 `git log` 里消失**：`login.py` 已经在最新提交里被删除了，但 `git log -- login.py` 依然列出了 **3 条**触及过它的历史提交（`deleted_file_login_py_history_count=3`），其中包括「删除它的这次提交」本身（`login_py_history_includes_delete_commit=true`）。想找「这文件怎么没了」，直接 `git log -- 路径` 第一条往往就是删除提交。如果文件改过名想跨改名继续追，再加 `--follow`（要求一次改名跨度别太大）。
2. `--all` 和默认只查当前分支的差别立竿见影：未合并进 `main` 的 `topic` 分支提交 `feat draft topic only` 在 `git log --all` 里能找到（`all_includes_unmerged_topic_commit=true`），但在默认 `git log`（只看 HEAD）里找不到（`head_excludes_unmerged_topic_commit=true`）。排查「同事的提交到底拉下来没有 / 在哪个分支上」时，先用 `git log --all --oneline --grep=关键词` 全局搜。


## 常见报错与排查对照

用 `git log` 排查历史时常见的误判与应对：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 确认同事提交过某功能，但在当前分支 `git log` 里死活找不到 | 提交在未合并分支上，或当前分支只查 HEAD 可达历史；也可能是提交说明大小写导致 `--grep` 没匹配 | 先 `git log --all --oneline -i --grep=关键词` 跨分支忽略大小写搜索；找到后用 `git branch --contains <sha>` 看它在哪些分支 |
| 文件已被 `git rm` 删除，以为查不到它的历史只能去翻远端网页 | Git 提交历史是内容寻址快照链，删除文件只是最新快照不含该路径，历史提交完整保留 | 直接 `git log -- 原路径` 查历史；找回内容用 `git show <删除提交的父提交>:原路径` |
| 写 Python 解析 `git log` 输出按换行和空格切分字段，遇到多行提交说明直接错位 | 默认 `%B`/`%s` 或文件列表输出含换行/特殊字符，空格分隔解析脆弱 | 用 NUL 分隔 `--format` 配合 `-z`（如 `--format=%H%x00%s%x00`）解析字段最稳健 |
| 用 `--author` 传含正则元字符的邮箱前缀结果匹配偏宽 | `--author` 按正则编译匹配而非纯字面字符串 | 需要纯字面前缀匹配时用 `^` 加转义元字符，或用 `--fixed-strings` 类场景在 Python 里再过滤 |
| 只想按时间筛选某一天之后的提交，`--until=YYYY-MM-DD` 结果把当天全包进来了 | 纯日期形式的 `--until` 被 Git 解析为当天结束（含当天整天），而非零点 | 明确写 `--until="2026-11-03 00:00:00 +0800"` 或 ISO 带时区时间戳消除歧义 |

## 进阶实战：-S 与 -G 核心区别、合并历史过滤、-L 行级追踪与日期边界

进阶脚本专门构造「新增配置行、只改配置数值不改配置名、删除配置行」三类提交与一次非快进分支合并，实测 `-S` 与 `-G` 命中差异、`--merges`/`--first-parent` 行为、`-L` 行历史追踪和 `--until` 纯日期边界规则。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_log_lab'
BASE.mkdir()

def git(*args, check=True, env_extra=None):
    env = dict(os.environ)
    if env_extra:
        env.update(env_extra)
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env=env, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

def commit_file(name, content, msg, date_str):
    p = BASE / name
    p.write_text(content, encoding='utf-8', newline='\n')
    git('add', name)
    git('commit', '-m', msg, env_extra={'GIT_AUTHOR_DATE': date_str, 'GIT_COMMITTER_DATE': date_str})

git('init', '-b', 'main')
commit_file('app.py', 'alpha = 1\nbeta = 2\n', 'c1 init app', '2026-11-01T10:00:00+08:00')
commit_file('app.py', 'alpha = 1\nbeta = 2\ntimeout_sec = 30\n', 'c2 add timeout setting', '2026-11-02T10:00:00+08:00')
commit_file('app.py', 'alpha = 1\nbeta = 20\ntimeout_sec = 30\n', 'c3 change beta only', '2026-11-03T10:00:00+08:00')

git('checkout', '-b', 'side')
commit_file('side.txt', 'side\n', 'side branch commit S1', '2026-11-04T10:00:00+08:00')
git('checkout', 'main')
commit_file('main.txt', 'main\n', 'main branch commit M1', '2026-11-05T10:00:00+08:00')

# Merge side into main with --no-ff (no conflict since different files)
git('merge', '--no-ff', 'side', '-m', 'merge side into main',
    env_extra={'GIT_AUTHOR_DATE': '2026-11-06T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-06T10:00:00+08:00'})

# Edit timeout_sec value 30 -> 60 (line still contains timeout_sec once; occurrence count unchanged)
commit_file('app.py', 'alpha = 1\nbeta = 20\ntimeout_sec = 60\n', 'c7 tune timeout value 30 to 60', '2026-11-07T10:00:00+08:00')
# Delete timeout_sec line entirely (occurrence count changes 1 -> 0)
commit_file('app.py', 'alpha = 1\nbeta = 20\n', 'c8 remove timeout line', '2026-11-08T10:00:00+08:00')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# -S counts changes in number of occurrences; -G matches any diff line touching pattern
s_subj = [l[7:] for l in git('log', '-S', 'timeout_sec', '--format=COMMIT:%s').stdout.splitlines() if l.startswith('COMMIT:')]
g_subj = [l[7:] for l in git('log', '-G', 'timeout_sec', '--format=COMMIT:%s').stdout.splitlines() if l.startswith('COMMIT:')]
out('pickaxe_S_subjects', ','.join(s_subj))
out('pickaxe_S_count', len(s_subj))
out('regex_G_subjects', ','.join(g_subj))
out('regex_G_count', len(g_subj))
out('regex_G_includes_value_only_edit', 'c7 tune timeout value 30 to 60' in g_subj and 'c7 tune timeout value 30 to 60' not in s_subj)

# Merge filtering and first-parent
merges_s = git('log', '--merges', '--format=%s').stdout.splitlines()
no_merges_s = git('log', '--no-merges', '--format=%s').stdout.splitlines()
out('merges_count', len(merges_s))
out('no_merges_contains_side_commit_S1', any('S1' in s for s in no_merges_s))
out('default_log_contains_side_commit_after_merge', any('S1' in s for s in git('log', '--format=%s').stdout.splitlines()))
fp_s = git('log', '--first-parent', '--format=%s').stdout.splitlines()
out('first_parent_hides_side_commit_S1', not any('S1' in s for s in fp_s))
out('first_parent_keeps_merge_commit', any('merge side into main' in s for s in fp_s))

# -L line tracing history (line 1 of app.py existed from c1 to HEAD)
l_lines = git('log', '-L', '1,1:app.py', '--format=COMMIT:%s').stdout.splitlines()
l_subj = [l[7:] for l in l_lines if l.startswith('COMMIT:')]
out('L_trace_line1_commit_subjects', ','.join(l_subj))
out('L_trace_output_total_lines_gt_commits', len(l_lines) > len(l_subj))

# --since / --until boundary semantics
u_midnight = git('log', '--until=2026-11-03', '--format=%s').stdout.splitlines()
u_endofday = git('log', '--until=2026-11-03 23:59:59', '--format=%s').stdout.splitlines()
out('until_date_only_2026_11_03_includes_c3_commit_count', len(u_midnight))
out('until_explicit_end_of_day_2026_11_03_count', len(u_endofday))
out('until_date_only_2026_11_02_count_excludes_nov3_c3', len(git('log', '--until=2026-11-02', '--format=%s').stdout.splitlines()))
s_since = git('log', '--since=2026-11-03T00:00:00+08:00', '--format=%s').stdout.splitlines()
out('since_explicit_iso_includes_c3_and_later_on_main_line', len(s_since))

# Graph and date formats
graph_lines = git('log', '--graph', '--oneline').stdout.splitlines()
commit_lines = git('log', '--oneline').stdout.splitlines()
out('graph_total_lines_exceed_plain_oneline', len(graph_lines) > len(commit_lines))
iso_d = git('log', '-n', '1', '--format=%ad', '--date=iso').stdout.strip()
short_d = git('log', '-n', '1', '--format=%ad', '--date=short').stdout.strip()
out('date_iso_length_vs_short_length', f'{len(iso_d)}_vs_{len(short_d)}')

# format custom separator and %an/%cn distinction (committer vs author)
git('commit', '--allow-empty', '-m', 'c9 committer diff', '--author', 'OtherAuthor <other@example.com>',
    env_extra={'GIT_AUTHOR_DATE': '2026-11-09T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-09T10:00:00+08:00'})
# Set local committer name via -c override for next commit
r = subprocess.run(['git', '-c', 'user.name=CommitterZ', '-c', 'user.email=z@example.com', '-c', 'commit.gpgsign=false',
                    'commit', '--allow-empty', '-m', 'c10 committer z', '--author', 'AuthorA <a@example.com>'],
                   cwd=str(BASE), env={**os.environ, 'GIT_AUTHOR_DATE': '2026-11-10T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-10T10:00:00+08:00'},
                   capture_output=True, text=True, encoding='utf-8', check=True)
an_cn = git('log', '-n', '1', '--format=%an_%cn').stdout.strip()
out('an_vs_cn_when_differ', an_cn)

assert len(g_subj) > len(s_subj)
assert not any('S1' in s for s in fp_s)
print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
pickaxe_S_subjects=c8 remove timeout line,c2 add timeout setting
pickaxe_S_count=2
regex_G_subjects=c8 remove timeout line,c7 tune timeout value 30 to 60,c2 add timeout setting
regex_G_count=3
regex_G_includes_value_only_edit=true
merges_count=1
no_merges_contains_side_commit_S1=true
default_log_contains_side_commit_after_merge=true
first_parent_hides_side_commit_S1=true
first_parent_keeps_merge_commit=true
L_trace_line1_commit_subjects=c1 init app
L_trace_output_total_lines_gt_commits=true
until_date_only_2026_11_03_includes_c3_commit_count=3
until_explicit_end_of_day_2026_11_03_count=3
until_date_only_2026_11_02_count_excludes_nov3_c3=2
since_explicit_iso_includes_c3_and_later_on_main_line=6
graph_total_lines_exceed_plain_oneline=true
date_iso_length_vs_short_length=25_vs_10
an_vs_cn_when_differ=AuthorA_CommitterZ
```


先讲全篇含金量最高的一组对照——`-S`（pickaxe，文字挖掘）和 `-G` 的区别。我们在 `app.py` 里分三次改动配置项 `timeout_sec`：第一次新增一行 `timeout_sec = 30`（`c2`），第二次只把值从 30 改成 60（`c7`），第三次把整行删掉（`c8`）。
- `git log -S timeout_sec` 只命中 **2 条**：`c8 remove timeout line` 和 `c2 add timeout setting`（`pickaxe_S_subjects=c8 remove timeout line,c2 add timeout setting`）。因为 **`-S` 比较的是 diff 前后该字符串出现「次数」是否发生变化**：`c7` 把 `30` 改成 `60`，行里 `timeout_sec` 依然只出现一次，次数没变，所以 `-S` 直接略过！
- `git log -G timeout_sec` 命中 **3 条**：把只改数值的 `c7` 也捞了出来（`regex_G_subjects=c8 remove timeout line,c7 tune timeout value 30 to 60,c2 add timeout setting`），字段 `regex_G_includes_value_only_edit=true` 证实了这一点。因为 **`-G` 用的是 POSIX 正则匹配被增删的 diff 行本身**，只要某次改动碰了含该模式的行就会命中。

实战口诀：找「某函数/某接口第一次被引入或彻底删掉是在哪次提交」用 `-S`（而且 `-S` 性能更好）；找「某个配置项的值是谁从 A 改成 B 的、哪次提交动过这几行逻辑」用 `-G`！想连改动 diff 一起看就在 `-G` 后加 `-p`。

合并历史的三个过滤参数也很实用。合并侧分支后默认 `git log` 里能看到侧分支上的普通提交 `S1`（`default_log_contains_side_commit_after_merge=true`）；加 `--no-merges` 只是不显示那条 merge 合并提交本身，侧分支带来的普通提交 `S1` 依然留在列表里（`no_merges_contains_side_commit_S1=true`）。而加 **`--first-parent`** 后，日志只沿着主干「第一父提交」链条往前走，侧分支内部的细碎提交 `S1` 被隐藏（`first_parent_hides_side_commit_S1=true`），主干上的合并节点 `merge side into main` 保留（`first_parent_keeps_merge_commit=true`）——写项目主干变更日志（CHANGELOG）时用 `git log --first-parent` 能把主干脉络梳理得非常干净。

其余四组进阶结论：
1. `-L <起始行>,<结束行>:<文件>` 能做精确到行的历史追溯。第 1 行 `alpha = 1` 从 `c1` 引入后就没改过（后续只改了第 2、3 行），所以 `git log -L 1,1:app.py` 只追溯到唯一的起源提交 `c1 init app`（`L_trace_line1_commit_subjects=c1 init app`）。注意 `-L` 默认每次必打印对应的历史 diff 补丁，输出总行数大于提交条数（`L_trace_output_total_lines_gt_commits=true`），脚本解析提交列表时要按 `--format` 标记前缀过滤或加 `--no-patch`（加 `--no-patch` 只留提交头不含 diff 更干净）。
2. `--until` 纯日期边界的实测结果推翻了「`--until` 只到当天零点」的说法：`--until=2026-11-03` 返回 3 条，把 11-03 上午 10:00 的 `c3` 也包含在内了（`until_date_only_2026_11_03_includes_c3_commit_count=3`），跟显式写 `--until='2026-11-03 23:59:59'` 的数量完全一致（`until_explicit_end_of_day_2026_11_03_count=3`）；而改成 `--until=2026-11-02` 就只剩 2 条、排除了 11-03 的 `c3`（`until_date_only_2026_11_02_count_excludes_nov3_c3=2`）。所以纯日期 `--until` 是按「那一天结束（含当天）」算的，要卡精确时间点请写完整时间与时区。
3. `--graph --oneline` 因为画了分叉/汇合的竖线和斜线 ASCII 连接线，总行数比纯 `--oneline` 更多（`graph_total_lines_exceed_plain_oneline=true`），别指望 `--graph` 输出能一行对应一个提交直接按行解析。`--date=iso` 输出的日期时间字符串长度是 `25` 个字符，而 `--date=short` 只有 `10` 个字符（`date_iso_length_vs_short_length=25_vs_10`），列宽对齐表格时用 `--date=short` 更整齐。
4. `%an`（作者 Author）和 `%cn`（提交者 Committer）不是一回事：当指定 `--author` 与实际执行提交的人不同时，格式串 `%an_%cn` 输出 `AuthorA_CommitterZ`（`an_vs_cn_when_differ=AuthorA_CommitterZ`）。执行 rebase、cherry-pick 或代为提交补丁时，Author 保留原作者、Committer 变成操作者——统计「谁写的代码」看 `%an`，排查「谁最后改写了这条提交记录」看 `%cn`。


## 注意事项与适用边界

- `--follow` 与路径过滤配合时只对单个文件路径有效（不能同时传多个路径），而且 Git 的重命名检测基于内容相似度，文件在改名同时被大幅重写可能导致改名链追踪中断。
- `-G` 默认按基本正则（BRE）规则解释元字符，像 `+`、`?`、`(` 等扩展正则符号如需原样或转义语义，必要时加 `--extended-regexp`（`-E`）或写对转义；脚本里建议先用简单模式验证。
- 用 `git log --format=...` 在 Python `subprocess` 里捕获输出时务必显式指定 `encoding="utf-8"` 并设置仓库 `i18n.logOutputEncoding=utf-8`（默认即 UTF-8），否则非 UTF-8 编码的历史提交说明可能解码报错。
- 提交说明 `--grep` 匹配的是原始提交消息文本（不含 diff 代码内容），要搜代码内容变动必须用 `-S` 或 `-G`；另外 `--since`/`--until` 默认按 commit 日期过滤，浅克隆（shallow clone）仓库里早于浅克隆边界的提交本身就不在本地历史中。

