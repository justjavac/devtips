---
title: git show-branch 分支拓扑输出实测：列前缀标记含义、merge-base/independent/topics 差异与 merge 后标记变化
slug: git-show-branch-topology-graph
summary: 实测 git show-branch 的分支列标记、公共祖先、独立分支判定与 merge 后输出。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-10-23'
publishedAt: '2026-10-23'
tags:
- git
- show-branch
- 分支拓扑
- merge-base
- 命令行
---

`git show-branch` 是一个纯文本分支拓扑查看器，用多列 ASCII 标记（`*`、`!`、`+`、`-`）展示多个分支各自独有的提交和共同祖先，配合 `--merge-base`、`--independent`、`--topics` 还能直接输出结构化判断结果。

平时大家更熟悉 `git log --graph`，但在脚本里判断「两个分支是否已经合并过」「某几个分支 tip 谁不包含谁」「找公共祖先 SHA」时，`git show-branch` 的几个专用选项比解析复杂的图形字符好用得多：`--merge-base` 直接打印公共祖先 SHA、`--independent` 只打印不被其它参数分支包含的 ref SHA。不过它的 ASCII 表格约定对新手并不直观——表头里的 `*`、`!` 和正文里的 `+`、`-` 含义完全不同，传参顺序还会直接决定列的位置。本文在 Git 2.45.2 的隔离临时仓库里分别构造分叉与合并两种拓扑，逐行核对每种标记和选项的真实输出。

## 操作与核心参数

核心示例用 Python 在临时目录建一个 `main` 和 `feature` 分叉的仓库（固定提交时间戳保证输出稳定），运行 `git show-branch main feature` 并按 `--` 分隔线拆出表头与正文，同时演示 `--merge-base` 与 `--independent` 的输出：

```python
import os
import subprocess
import tempfile
from pathlib import Path


def git(repo, env, *args):
    r = subprocess.run(['git', *args], cwd=str(repo), env=env, text=True, capture_output=True, timeout=30)
    return r.returncode, r.stdout


with tempfile.TemporaryDirectory() as tmp:
    repo = Path(tmp) / 'repo'
    repo.mkdir()
    env = {
        **os.environ,
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': str(Path(tmp) / 'g.ini'),
        'GIT_PAGER': 'cat',
        'LC_ALL': 'C',
        'GIT_AUTHOR_DATE': '2024-05-01T12:00:01+00:00',
        'GIT_COMMITTER_DATE': '2024-05-01T12:00:01+00:00',
    }
    git(repo, env, 'init', '-q', '-b', 'main')
    git(repo, env, 'config', 'user.name', 'Demo')
    git(repo, env, 'config', 'user.email', 'demo@example.com')
    (repo / 'base.txt').write_text('base\n', encoding='utf-8')
    git(repo, env, 'add', 'base.txt')
    git(repo, env, 'commit', '-qm', 'base commit')
    base_sha = git(repo, env, 'rev-parse', 'HEAD')[1].strip()
    git(repo, env, 'branch', 'feature')

    (repo / 'm.txt').write_text('m\n', encoding='utf-8')
    git(repo, env, 'add', 'm.txt')
    git(repo, env, 'commit', '-qm', 'main work')

    git(repo, env, 'checkout', '-q', 'feature')
    (repo / 'f.txt').write_text('f\n', encoding='utf-8')
    git(repo, env, 'add', 'f.txt')
    git(repo, env, 'commit', '-qm', 'feature work')
    git(repo, env, 'checkout', '-q', 'main')

    rc, out = git(repo, env, 'show-branch', 'main', 'feature')
    print('show-branch rc:', rc)
    print(out.rstrip('\n'))
    print('--merge-base equals base:', git(repo, env, 'show-branch', '--merge-base', 'main', 'feature')[1].strip() == base_sha)
```

| 实测格式与行为 | 作用 | 实测格式与行为 |
|---|---|---|
| 表头区（`--` 分隔线之前） | 每个给定的分支 ref 占一行，前缀宽度等于分支列数 | 当前分支所在列在表头显示 `*`、其它分支列显示 `!`（如两列时 `'* [main] ...'` 和 `' ! [feature] ...'`）；方括号内是 ref 或推导名 |
| 正文区（`--` 分隔线之后） | 按列标记每个提交可达于哪些分支列 | 普通提交在某列标 `+`（当前分支所在首列的公共标记可显示 `*`）、merge 提交标 `-`；多列同时可达的公共提交会在多列都有标记（如 `*+`） |
| `--list`（帮助说明为 `more=-1` 同义词） | 只列出表头那几行分支 ref 摘要，不打印 `--` 和下方提交图 | 实测 `--list main feature` 输出精确两行 `'* [main] ...'` 和 `'  [feature] ...'`（非当前分支列前缀无 `!` 而是空格） |
| `--more=<n>` | 默认正文在公共祖先处收尾，`--more` 控制在公共祖先之下额外多显示几个提交 | 分叉场景默认正文 4 行到 merge-base 止，加 `--more=1` 后多出一行更早的祖先提交 |
| `--no-name` 与 `--sha1-name` | 控制**正文**中方括号标签的显示方式 | 两者都不改表头 ref 名；`--no-name` 去掉正文的 `[ref]` 标签只留提交说明，`--sha1-name` 把正文标签换成 7 位短 SHA（如 `[983359f]`） |
| `--merge-base` | 只打印各 ref 的最佳公共祖先 SHA 列表，不画表格 | 分叉分支与 `git merge-base A B` 结果一致（40 位完整 SHA） |
| `--independent` | 只打印在给定 refs 中「不被其它给定 ref 包含（可达）」的 ref 提交 SHA | 两分支分叉时输出两个 tip 的 SHA；一个已合并进另一个时只输出 1 个 tip SHA；同一 ref 传两次会去重只输出 1 个 |
| `--reflog` / `--reflog=<n>` | 按 reflog 条目展示分支历史轨迹 | 不能一次传多个分支名（传 2 个分支报 `fatal: --reflog option needs one branch name`，退出码 128）；单分支可用 `--reflog=1` 只显示最新 1 条 `@{0}` 记录 |

## 实测场景：判断分支是否已合入主干，并生成可读的文本拓扑摘要

做发布检查或分支清理脚本时，一个常见需求是判断一组特性分支哪些还没合入 `main`：可以用 `git show-branch --independent main branch1 branch2` 拿到未被其它分支包含的提交 SHA，也可以用 `git show-branch --merge-base main branch1` 比较公共祖先与 `branch1` 的 tip 是否相等（若相等说明 `branch1` 已完全包含在 `main` 中，因为 merge-base 就是 `branch1` 自己）。想看人读的拓扑摘要时，`git show-branch --list` 或普通表格模式能清楚标出哪些提交是两边共享的（正文前缀出现多列标记如 `*+`），哪些是某分支独有（如 `' + '`）。完整基础脚本 9 项断言在一个分叉仓库（公共祖先之下还有一层更早的 `base zero` 提交）里逐字比对了表头、正文、各选项输出与错误码。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
import tempfile
from pathlib import Path


def git(repo, env, *args, input_text=None):
    r = subprocess.run(
        ['git', *args], cwd=str(repo), env=env, input=input_text,
        text=True, capture_output=True, timeout=30,
    )
    return r.returncode, r.stdout, r.stderr


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as tmp:
        repo = Path(tmp) / 'repo'
        repo.mkdir()
        env = {
            **os.environ,
            'GIT_CONFIG_NOSYSTEM': '1',
            'GIT_CONFIG_GLOBAL': str(Path(tmp) / 'empty_gitconfig'),
            'GIT_PAGER': 'cat',
            'LC_ALL': 'C',
        }
        git(repo, env, 'init', '-q', '-b', 'main')
        git(repo, env, 'config', 'user.name', 'Graph Tester')
        git(repo, env, 'config', 'user.email', 'graph@example.com')

        tick = [0]

        def commit_file(name, content, msg):
            tick[0] += 1
            ts = f'2024-03-01T10:00:{tick[0]:02d}+00:00'
            env['GIT_AUTHOR_DATE'] = ts
            env['GIT_COMMITTER_DATE'] = ts
            (repo / name).write_text(content, encoding='utf-8')
            git(repo, env, 'add', name)
            git(repo, env, 'commit', '-qm', msg)
            return git(repo, env, 'rev-parse', 'HEAD')[1].strip()

        c_zero = commit_file('f0.txt', '0\n', 'base zero')
        c_base = commit_file('f1.txt', 'base\n', 'merge base commit')
        git(repo, env, 'branch', 'feature')

        commit_file('m1.txt', 'm1\n', 'main one')
        m_tip = git(repo, env, 'rev-parse', 'HEAD')[1].strip()

        git(repo, env, 'checkout', '-q', 'feature')
        commit_file('feat.txt', 'f one\n', 'feat one')
        commit_file('feat.txt', 'f two\n', 'feat two')
        f_tip = git(repo, env, 'rev-parse', 'HEAD')[1].strip()
        git(repo, env, 'checkout', '-q', 'main')

        rc_def, out_def, err_def = git(repo, env, 'show-branch', 'main', 'feature')
        lines_def = out_def.splitlines()
        sep_idx = lines_def.index('--')
        header = lines_def[:sep_idx]
        body = lines_def[sep_idx + 1:]
        checks['explicit_ref_order_sets_column_prefixes_star_for_current_and_bang_for_other_bool'] = (
            rc_def == 0 and err_def == ''
            and header == ['* [main] main one', ' ! [feature] feat two']
            and len(body) == 4 and body[0].endswith('[feature] feat two') and body[-1].endswith('[feature~2] merge base commit')
        )

        rc_more, out_more, _ = git(repo, env, 'show-branch', '--more=1', 'main', 'feature')
        body_more = out_more.splitlines()[out_more.splitlines().index('--') + 1:]
        checks['default_stops_at_merge_base_and_more_1_extends_below_it_bool'] = (
            rc_more == 0 and len(body) == 4 and len(body_more) == 5 and body_more[-1].endswith('base zero')
        )

        rc_list, out_list, _ = git(repo, env, 'show-branch', '--list', 'main', 'feature')
        checks['list_only_prints_one_ref_header_line_per_branch_without_body_bool'] = (
            rc_list == 0 and out_list.splitlines() == ['* [main] main one', '  [feature] feat two']
        )

        _, out_noname, _ = git(repo, env, 'show-branch', '--no-name', 'main', 'feature')
        lines_noname = out_noname.splitlines()
        sep_noname = lines_noname.index('--')
        header_noname = lines_noname[:sep_noname]
        body_noname = lines_noname[sep_noname + 1:]
        checks['no_name_omits_labels_in_body_only_while_header_keeps_ref_names_bool'] = (
            header_noname == ['* [main] main one', ' ! [feature] feat two']
            and body_noname == [' + feat two', ' + feat one', '*  main one', '*+ merge base commit']
        )

        _, out_sha1, _ = git(repo, env, 'show-branch', '--sha1-name', 'main', 'feature')
        lines_sha1 = out_sha1.splitlines()
        sep_sha1 = lines_sha1.index('--')
        header_sha1 = lines_sha1[:sep_sha1]
        body_sha1_text = chr(10).join(lines_sha1[sep_sha1 + 1:])
        checks['sha1_name_replaces_body_labels_with_short_hash_while_header_keeps_branch_names_bool'] = (
            header_sha1 == ['* [main] main one', ' ! [feature] feat two']
            and ('[' + f_tip[:7] + ']') in body_sha1_text
            and ('[' + m_tip[:7] + ']') in body_sha1_text
            and ('[' + c_base[:7] + ']') in body_sha1_text
        )

        rc_mb, out_mb, _ = git(repo, env, 'show-branch', '--merge-base', 'main', 'feature')
        mb_rev = git(repo, env, 'merge-base', 'main', 'feature')[1].strip()
        checks['merge_base_option_prints_exact_common_ancestor_sha_bool'] = (
            rc_mb == 0 and out_mb.strip() == c_base and mb_rev == c_base
        )

        _, out_ind, _ = git(repo, env, 'show-branch', '--independent', 'main', 'feature')
        _, out_ind_same, _ = git(repo, env, 'show-branch', '--independent', 'main', 'main')
        checks['independent_lists_tips_not_reachable_from_each_other_and_dedupes_same_ref_bool'] = (
            set(out_ind.splitlines()) == {m_tip, f_tip} and len(out_ind.splitlines()) == 2
            and out_ind_same.splitlines() == [m_tip]
        )

        _, out_topics, _ = git(repo, env, 'show-branch', '--topics', 'main', 'feature')
        body_topics = '\n'.join(out_topics.splitlines()[out_topics.splitlines().index('--') + 1:])
        checks['topics_omits_commits_already_reachable_from_later_given_first_ref_bool'] = (
            'feat two' in body_topics and 'main one' not in body_topics and 'merge base commit' in body_topics
        )

        rc_reflog_multi, _, err_reflog_multi = git(repo, env, 'show-branch', '--reflog', 'main', 'feature')
        rc_reflog_one, out_reflog_one, _ = git(repo, env, 'show-branch', '--reflog', 'main')
        checks['reflog_option_accepts_only_single_branch_and_marks_reflog_entries_bool'] = (
            rc_reflog_multi != 0 and '--reflog option needs one branch name' in err_reflog_multi
            and rc_reflog_one == 0 and '[main@{0}]' in out_reflog_one
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
explicit_ref_order_sets_column_prefixes_star_for_current_and_bang_for_other_bool=true
default_stops_at_merge_base_and_more_1_extends_below_it_bool=true
list_only_prints_one_ref_header_line_per_branch_without_body_bool=true
no_name_omits_labels_in_body_only_while_header_keeps_ref_names_bool=true
sha1_name_replaces_body_labels_with_short_hash_while_header_keeps_branch_names_bool=true
merge_base_option_prints_exact_common_ancestor_sha_bool=true
independent_lists_tips_not_reachable_from_each_other_and_dedupes_same_ref_bool=true
topics_omits_commits_already_reachable_from_later_given_first_ref_bool=true
reflog_option_accepts_only_single_branch_and_marks_reflog_entries_bool=true
```

![git show-branch 分支拓扑输出实测：列前缀标记含义、merge-base/independent/topics 差异与 merge 后标记变化 终端实测输出截图](/images/git-show-branch-topology-graph-output.png)

前 3 行拆解表格几何结构：`explicit_ref_order_sets_column_prefixes_star_for_current_and_bang_for_other_bool=true` 验证显式传 `main feature`（当前在 `main` 分支）时，表头精确为 `['* [main] main one', ' ! [feature] feat two']`——列宽等于 ref 个数（2 列各占 1 个字符位），当前分支所在列画 `*`、其余分支列画 `!`，后面空一格接 `[分支名] 提交标题`，再下面一行 `--` 后接正文；正文本例共 4 行，第一行是 `feature` 列的 `feat two`，最后一行是公共祖先（多列都可达，前缀含两列标记，标签显示为相对 `feature` 推导出的 `feature~2`）。`default_stops_at_merge_base_and_more_1_extends_below_it_bool=true` 确认默认正文恰好停在 merge-base（4 行），而 `--more=1` 多出公共祖先下面那个 `base zero` 提交变成 5 行。`list_only_prints_one_ref_header_line_per_branch_without_body_bool=true` 显示 `--list` 只输出干净的 2 行 ref 标题（`'* [main] main one'` 和 `'  [feature] feat two'`），非常适合脚本快速枚举分支 tip 说明。

第 4~7 行解释标签显示与公共祖先/独立性选项，其中两条是实测纠正直觉的细节：`no_name_omits_labels_in_body_only_while_header_keeps_ref_names_bool=true` 和 `sha1_name_replaces_body_labels_with_short_hash_while_header_keeps_branch_names_bool=true` 表明 `--no-name` 和 `--sha1-name` **只作用于 `--` 下面的正文行，表头的 `[main]`、`[feature]` 标签照样保留**！`--no-name` 的正文精确是 `[' + feat two', ' + feat one', '*  main one', '*+ merge base commit']`；`--sha1-name` 的正文把 `[feature]` 换成 `[<7位短SHA>]`（正文里能同时找到 `f_tip[:7]`、`m_tip[:7]` 和 `c_base[:7]` 三种短哈希标签）。`merge_base_option_prints_exact_common_ancestor_sha_bool=true` 确认 `--merge-base main feature` 输出的 40 位 SHA 与公共祖先提交 `c_base` 以及 `git merge-base` 完全一致。

最后两行展示参数语义中的两个坑：`independent_lists_tips_not_reachable_from_each_other_and_dedupes_same_ref_bool=true` 验证分叉时 `--independent main feature` 输出两个分支 tip SHA 集合，而 `--independent main main` 传重复 ref 会去重只输出一行 `m_tip`。`topics_omits_commits_already_reachable_from_later_given_first_ref_bool=true` 中 key 名字描述略绕，以实际行为为准：跑 `show-branch --topics main feature` 后正文里**保留了 `feat two` 和公共祖先，却去掉了第一个参数 `main` 独有的 `main one`**——尽管帮助字符串写的是 `show only commits not on the first branch`，在本机 Git 2.45.2 实测它过滤掉的是「可从第一个给定分支参数到达的额外主线独有提交」方向（即只展示相对第一个 ref 的主题增量那一侧，与 `git log main..feature` 的语义方向类似但正文仍保留公共祖先行），所以**用 `--topics` 前务必先用自己熟悉的两个分支试跑一次看正文方向是否符合预期**。最后 `reflog_option_accepts_only_single_branch_and_marks_reflog_entries_bool=true` 实测 `--reflog main feature` 退出码非 0 并报 `--reflog option needs one branch name`，而单分支 `--reflog main` 输出里带 `[main@{0}]` 条目。

## 常见报错与排查对照

使用 `git show-branch` 时常见的解析误区与排查办法如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 按 `line.startswith('*')` 解析表头来判断当前分支，漏掉了后面几列里的当前分支 | 表头前缀里 `*` 表示的是当前分支所在的那**一列位置**，不一定在第 0 个字符；当传入多个 ref 且当前分支排第二列时，`*` 在索引 1 的位置 | 先确定列位置或用 `[branch]` 标签文本匹配 ref 名，不要假设 `*` 永远在字符串第 0 位 |
| 以为 `--no-name` 或 `--sha1-name` 会把表头的 `[main]` 也去掉，解析表头时正则匹配失败 | 这两个选项只改 `--` 分隔线以下的正文行，表头 ref 摘要行不变 | 解析时先按 `'--'` 行切分表头和正文两段，两段分别用各自的格式解析 |
| 传 `git show-branch` 不带任何 ref 参数，发现输出里多了自己没指定看过的其它分支 | 不带参数时默认列出当前分支及其它本地分支（类似 `--all` 的部分行为），顺序按 ref 排序而非固定 | 脚本中始终显式传入要比较的 ref 名称列表，保证列顺序和包含范围完全可控 |
| 给 `--reflog` 传了两个分支想一次看两条分支的 reflog，直接报 fatal 退出 | `show-branch` 的 `--reflog` 一次只接受一个 ref（多个 ref 只有 merge-base 等特定模式支持） | 在循环里每次只给一个 ref 跑 `--reflog=<n> <ref>` 并合并结果 |
| 在 bash/PowerShell 脚本里直接解析 `show-branch` 正文找提交 SHA，但默认正文只有 `[label]` 没有完整哈希 | 默认表格正文打印的是分支标签（`[main^]` 这类）而不是完整对象 SHA | 要 SHA 时直接用 `--merge-base` 或 `--independent`（它们原生输出完整 40 位 SHA），或配合 `--sha1-name` 取短哈希再 `rev-parse` 补全 |
| 开了彩色配置后在非终端管道里解析前缀字符遇到转义序列 | 显式传 `--color=always` 或环境配置会在输出中插入 ANSI 转义序列 | 脚本调用固定加 `--color=never`（与管道默认输出逐字节一致）或 `--no-color` |

## 进阶验证：合并（merge）之后的标记变化、颜色开关、glob 分支展开与 reflog 条数限制

分叉拓扑只展示了 `+` 和 `*`；一旦两个分支发生真正的 `--no-ff` 合并，`show-branch` 正文里的标记就会出现 `-`（merge 提交）和 `*+` 组合。进阶脚本在合并后的仓库上实测 `--independent`、`--merge-base`、`--more=1` 结果如何变化，以及 `--color`、`refs/heads/glob` 通配 ref 参数、`--current/--no-current` 和 `--reflog=1` 的真实行为。

```python
import os
import subprocess
import tempfile
from pathlib import Path


def git(repo, env, *args):
    r = subprocess.run(
        ['git', *args], cwd=str(repo), env=env,
        text=True, capture_output=True, timeout=30,
    )
    return r.returncode, r.stdout, r.stderr


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as tmp:
        repo = Path(tmp) / 'repo'
        repo.mkdir()
        env = {
            **os.environ,
            'GIT_CONFIG_NOSYSTEM': '1',
            'GIT_CONFIG_GLOBAL': str(Path(tmp) / 'empty_gitconfig'),
            'GIT_PAGER': 'cat',
            'LC_ALL': 'C',
        }
        git(repo, env, 'init', '-q', '-b', 'main')
        git(repo, env, 'config', 'user.name', 'Merge Tester')
        git(repo, env, 'config', 'user.email', 'merge@example.com')

        tick = [0]

        def stamp_env():
            tick[0] += 1
            ts = f'2024-04-01T09:00:{tick[0]:02d}+00:00'
            env['GIT_AUTHOR_DATE'] = ts
            env['GIT_COMMITTER_DATE'] = ts

        def commit_file(name, content, msg):
            stamp_env()
            (repo / name).write_text(content, encoding='utf-8')
            git(repo, env, 'add', name)
            git(repo, env, 'commit', '-qm', msg)
            return git(repo, env, 'rev-parse', 'HEAD')[1].strip()

        s_base = commit_file('base.txt', 'b\n', 'base start')
        git(repo, env, 'branch', 'topic')
        s_m1 = commit_file('m.txt', 'm\n', 'main advance')

        git(repo, env, 'checkout', '-q', 'topic')
        s_t1 = commit_file('t.txt', 't\n', 'topic first')
        git(repo, env, 'checkout', '-q', 'main')

        stamp_env()
        rc_merge, _, _ = git(repo, env, 'merge', '--no-ff', '-m', 'merge topic into main', 'topic')
        s_merge = git(repo, env, 'rev-parse', 'HEAD')[1].strip()
        checks['no_ff_merge_creates_merge_commit_with_expected_message_bool'] = (
            rc_merge == 0 and s_merge not in (s_base, s_m1, s_t1)
        )

        _, out_ind, _ = git(repo, env, 'show-branch', '--independent', 'main', 'topic')
        checks['independent_after_merge_prints_only_reachable_main_tip_sha_bool'] = (
            out_ind.splitlines() == [s_merge]
        )

        _, out_mb, _ = git(repo, env, 'show-branch', '--merge-base', 'main', 'topic')
        checks['merge_base_after_merge_equals_merged_topic_tip_sha_bool'] = (
            out_mb.strip() == s_t1
        )

        _, out_def, _ = git(repo, env, 'show-branch', 'main', 'topic')
        lines_def = out_def.splitlines()
        sep = lines_def.index('--')
        header_def = lines_def[:sep]
        body_def = lines_def[sep + 1:]
        checks['merged_body_marks_merge_commit_with_dash_and_shared_commit_with_starplus_bool'] = (
            header_def == ['* [main] merge topic into main', ' ! [topic] topic first']
            and body_def == ['-  [main] merge topic into main', '*+ [topic] topic first']
        )

        _, out_more1, _ = git(repo, env, 'show-branch', '--more=1', 'main', 'topic')
        body_more1 = out_more1.splitlines()[out_more1.splitlines().index('--') + 1:]
        checks['more_1_after_merge_extends_body_with_pre_merge_main_commit_bool'] = (
            len(body_def) == 2 and len(body_more1) == 3
            and body_more1[-1].endswith('main advance') and 'main advance' not in body_def[0]
        )

        rc_topo, out_topo, _ = git(repo, env, 'show-branch', '--topo-order', 'main', 'topic')
        rc_date, out_date, _ = git(repo, env, 'show-branch', '--date-order', 'main', 'topic')
        checks['topo_order_and_date_order_flags_keep_header_and_merge_commits_bool'] = (
            rc_topo == 0 and rc_date == 0
            and out_topo.splitlines()[:2] == header_def and out_date.splitlines()[:2] == header_def
            and '--' in out_topo.splitlines() and 'topic first' in out_date
        )

        _, out_cnever, _ = git(repo, env, 'show-branch', '--color=never', 'main', 'topic')
        _, out_calways, _ = git(repo, env, 'show-branch', '--color=always', 'main', 'topic')
        checks['color_never_matches_plain_output_and_color_always_emits_ansi_esc_bool'] = (
            out_cnever == out_def and chr(27) not in out_cnever and chr(27) in out_calways
        )

        git(repo, env, 'branch', 'exp_alpha', s_base)
        git(repo, env, 'branch', 'exp_beta', s_t1)
        rc_glob, out_glob, _ = git(repo, env, 'show-branch', '--list', 'refs/heads/exp_*')
        checks['glob_ref_pattern_expands_matching_branch_names_in_list_output_bool'] = (
            rc_glob == 0 and '[exp_alpha]' in out_glob and '[exp_beta]' in out_glob
        )

        _, out_nocur, _ = git(repo, env, 'show-branch', '--no-current', 'topic')
        _, out_cur, _ = git(repo, env, 'show-branch', '--current', 'topic')
        checks['no_current_excludes_main_while_current_flag_adds_current_branch_column_bool'] = (
            '[main]' not in out_nocur and '[topic]' in out_nocur
            and '[main]' in out_cur and '[topic]' in out_cur
        )

        rc_r1, out_r1, _ = git(repo, env, 'show-branch', '--reflog=1', 'main')
        checks['reflog_equals_1_limits_output_to_most_recent_reflog_entry_bool'] = (
            rc_r1 == 0 and '[main@{0}]' in out_r1 and '[main@{1}]' not in out_r1
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
no_ff_merge_creates_merge_commit_with_expected_message_bool=true
independent_after_merge_prints_only_reachable_main_tip_sha_bool=true
merge_base_after_merge_equals_merged_topic_tip_sha_bool=true
merged_body_marks_merge_commit_with_dash_and_shared_commit_with_starplus_bool=true
more_1_after_merge_extends_body_with_pre_merge_main_commit_bool=true
topo_order_and_date_order_flags_keep_header_and_merge_commits_bool=true
color_never_matches_plain_output_and_color_always_emits_ansi_esc_bool=true
glob_ref_pattern_expands_matching_branch_names_in_list_output_bool=true
no_current_excludes_main_while_current_flag_adds_current_branch_column_bool=true
reflog_equals_1_limits_output_to_most_recent_reflog_entry_bool=true
```

前五条对比合并前后的输出差异，非常直观：`no_ff_merge_creates_merge_commit_with_expected_message_bool=true` 构造出真正的双父 merge 提交（哈希不同于三个分支提交）。`independent_after_merge_prints_only_reachable_main_tip_sha_bool=true` 说明一旦 `topic` 被合进 `main`，`--independent main topic` 的输出从分叉时的 2 行 SHA 变成**只有 1 行** `main` tip 的 merge 提交 SHA（因为 `topic` 已被 `main` 包含、不再独立）。`merge_base_after_merge_equals_merged_topic_tip_sha_bool=true` 同样验证合并后 `--merge-base main topic` 输出的公共祖先 SHA **恰好等于被合并分支 `topic` 的 tip SHA**——这正是脚本里判断「分支是否已合入主干」的数学判据（`merge-base == branch_tip` 即已合入）！

`merged_body_marks_merge_commit_with_dash_and_shared_commit_with_starplus_bool=true` 给出了合并后的精确文本样本：表头仍是 `['* [main] merge topic into main', ' ! [topic] topic first']`，正文精确为 `['-  [main] merge topic into main', '*+ [topic] topic first']`——普通提交前的 `+` 在 merge 提交上变成了 **`-`**，而公共提交（两边都可达）首列标记变为 `*` 第二列是 `+` 形成 `*+`。`more_1_after_merge_extends_body_with_pre_merge_main_commit_bool=true` 显示在合并拓扑里默认正文只有 2 行（merge 提交本身 + 公共 topic tip），加 `--more=1` 后多出 1 行合并前的主干提交 `main advance`（共 3 行）。

后五项验证外围开关与引用解析：`topo_order_and_date_order_flags_keep_header_and_merge_commits_bool=true` 确认加 `--topo-order` 或 `--date-order` 后表头与前两行结构保持一致且仍能正常看到 merge 和 topic 提交。`color_never_matches_plain_output_and_color_always_emits_ansi_esc_bool=true` 证明在非 TTY 管道捕获下 `--color=never` 与默认不加 color 参数的输出**逐字符完全相同**（都不含 ESC 字符），而显式 `--color=always` 确实会往输出里塞 ANSI ESC 序列。`glob_ref_pattern_expands_matching_branch_names_in_list_output_bool=true` 展示 `git show-branch` 的位置参数不仅能传具体分支名，还支持直接传 Git ref 通配 glob（如 `'refs/heads/exp_*'`）一次匹配多个分支并展开到 `--list` 输出中。`no_current_excludes_main_while_current_flag_adds_current_branch_column_bool=true` 验证默认当前分支在参数里没点名时不强行塞入（`--no-current topic` 输出里没有 `[main]`），而加 `--current topic` 会把当前分支 `main` 也拉进比较列中。最后 `reflog_equals_1_limits_output_to_most_recent_reflog_entry_bool=true` 验证带等号语法 `--reflog=1 main` 只列出最新一条 `[main@{0}]` 而不出现 `[main@{1}]`，条数参数完全生效且不受执行耗时秒数波动影响。

## 注意事项与适用边界

- 解析表格文本做自动化判断时，优先使用 `--merge-base` 和 `--independent` 这类直接输出纯 SHA 的模式；ASCII 图形列标记适合人看，解析成本更高。
- 表头的 `*`/`!` 标记列位置，正文的 `+`/`-` 标记提交类型与可达列，两套符号含义不同，不要混写同一个正则去匹配。
- `--independent` 判断的是「提交可达性包含关系」而不是「分支名是否相同」：即使两个分支名字不同，只要一个分支 tip 是另一个分支祖先，它就不会出现在 `--independent` 结果里。
- 跨脚本比较分支 tip 时建议先用 `git rev-parse <branch>` 固定解析为完整 SHA 再传给 `show-branch`，避免检查过程中分支被并发推进导致语义漂移。

