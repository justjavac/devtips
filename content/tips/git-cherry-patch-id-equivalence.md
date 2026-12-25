---
title: git cherry 与 patch-id 等价补丁实测：加号减号与等号标记区别、cherry-mark 保留行为与多补丁流哈希
slug: git-cherry-patch-id-equivalence
summary: 实测 git cherry 加减标记、patch-id 等价与 cherry-mark 规则。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-15'
publishedAt: '2026-11-15'
tags:
- git
- cherry
- patch-id
- cherry-pick
- revision-range
---

两个提交 SHA 不同，是不是就代表它们的代码改动不同？答案是否定的——同一个 bugfix 先被 cherry-pick 或手工抄到上游，你特性分支上留着原来那个 SHA 不同的旧提交，`git log upstream..branch` 会把它显示成「未合入的新提交」，害你误判分支还没合并干净。Git 用来判断「**补丁内容等价（patch equivalence）**」的核心机制是 **patch-id**，而 `git cherry`、`git rev-list --cherry-pick` 和 `git log --cherry-mark` 都建立在它之上。

本篇在 Git 2.45.2.windows.1 沙盒仓库里构造了「上游提交与特性分支提交代码 diff 完全一样、但提交说明/时间戳不同导致 commit SHA 不同」的拓扑，实测了这几个命令的真实输出。里面有几个只看文档很容易混淆的细节，本机全部用原始输出做了区分：

- **`git cherry` 输出符号是 `+` 和 `-`**：`git cherry main topic`（参数顺序为 `<上游> <特性分支>`）对 `topic` 上每个非 merge 提交输出一行——补丁已在 `main` 中有等价的打 **`-`** 前缀，补丁在 `main` 中没有对应物的打 **`+`** 前缀。本机精确解析出两行依次为 `('-', 同补丁提交SHA)` 和 `('+', 独有提交SHA)`（布尔断言 true）！把参数反过来 `git cherry topic main` 则变成看 `main` 相对 `topic` 的新旧关系——上游那个原提交 `U1` 因为补丁等价于 `topic` 里的 `C_same` 也被打上 `-`（本机精确等于 `['-', U1_SHA]`）！

- **`--cherry-pick` 与 `--cherry-mark` 语义完全相反（最容易记反！）**：`--cherry-pick` 会**省略/丢弃**两边补丁等价的提交；而 `git log --cherry-mark` 的文档原意是「像 `--cherry-pick` 一样识别等价提交，但**用标记标出来而不是省略它们**」！本机实测在 `main...dev` 上跑 `git log --cherry-mark --right-only --oneline` 输出了 **2 行**（精确值整数 `2`）：第一行以 `+ ` 开头（独有提交），第二行以 **`=` 开头**（补丁等价提交被保留并打上等号标记！）；而换成显式 `git log --cherry-pick --right-only --oneline` 则只输出 **1 行**独有提交（布尔断言 true）！

- **`%m` 格式占位符与默认文本前缀不完全一样**：本机实测同一个 `git log --cherry-mark --right-only` 用 `--oneline` 输出独有提交前缀为 `+`，但改用 `--format=%m` 时第一个独有提交的 `%m` 值精确为 **`>`**（大于号）——因为 `%m` 占位符的本职是输出左/右遍历侧标记（`<` 左、`>` 右），遇到等价提交才输出 `=`，而普通文本 pretty 前缀把右支独有显示成 `+`！

- **`git patch-id` 输出两列以及 `--stable` 细节**：`git patch-id --stable` 从标准输入读补丁文本，输出 `<40位patch-id> <commit SHA>` 两列。本机实测：`git show <sha>`（带 `commit <sha>` 头）喂进去时第二列精确等于提交 SHA；喂纯 `git diff A B`（无 commit 头）时第二列是 **40 个零**（`0000...`）；而**代码 diff 相同但 commit message 不同的两个提交，第一列 patch-id 完全相同**！

一句话总结：判断「特性分支上哪些提交还没以任何形式进入上游」用 `git cherry <上游> <分支>` 看 **`+`** 行（`-` 表示补丁已等价存在），或在三点区间上用 `git rev-list --cherry-pick --right-only A...B`；只想看带等价标记的全貌用 `--cherry-mark`（记得它**保留**等价行打 `=`，不是过滤掉）；程序化比对补丁内容是否相同用 `git patch-id --stable` 第一列哈希。

## 操作与核心参数

下面这组命令模板覆盖了在 rebase、cherry-pick 或双分支同步场景下检查「哪些提交真正没合入上游」的正确姿势：

```bash
#!/usr/bin/env bash
set -euo pipefail

# 1. git cherry 参数顺序：git cherry <上游 upstream> [<特性分支 head> [<起始限制 limit>]]
#    默认不带 <head> 时用当前 HEAD：
git cherry main                 # 等价于 git cherry main HEAD：检查当前分支相对 main 哪些提交还没进去
git cherry main topic           # 检查 topic 分支相对 main：每行格式 "<+或-> <40位SHA>"
#    符号含义（已在本机实测精确核对）：
#      '-'  该提交有【补丁等价】的提交已存在于 upstream 中（虽然 SHA 可能不同，但改动已在主干里）
#      '+'  该提交的补丁在 upstream 中【没有】等价物（真正独有未合入的改动）

# 2. 带提交标题的一行可读视图：-v 在每行 SHA 后追加 commit subject：
#    git cherry -v main topic
#    注意解析时按前两个空格切成三段：sign、sha、subject（subject 里含空格不能再按空格全拆！）：
git cherry -v main topic | while IFS= read -r line; do
  sign=${line%% *}
  rest=${line#* }
  sha=${rest%% *}
  subject=${rest#* }
  printf '%s %s %s\n' "$sign" "$sha" "$subject"
done

# 3. 只看真正有独有改动的提交（干净列出 SHA 列表，脚本里最常用）：
#    用 rev-list 三点区间 + --cherry-pick + --right-only（或 --left-only 视方向而定）：
#    语义：在 main...topic 对称差集中，只看右侧 topic 一侧、并且剔除与左侧 main 补丁等价的提交：
git rev-list --cherry-pick --right-only main...topic
# 对应的人可读 log 版本：
git log --oneline --cherry-pick --right-only main...topic

# 4. 关键区别警示：--cherry-mark 不是 --cherry-pick！
#    --cherry-pick 会【省略】等价提交；--cherry-mark 会【保留】等价提交并打 '=' 标记！
#    本机实测 `git log --cherry-mark --right-only --oneline main...topic` 会输出两种行：
#      + <短SHA> 独有提交标题
#      = <短SHA> 补丁等价提交标题
#    所以脚本里如果要过滤出纯独有提交，用 --cherry-pick 而不是 --cherry-mark，或者显式过滤掉以 '=' 开头的行！

# 5. 手动用 git patch-id --stable 计算补丁指纹（40位十六进制）：
#    git show <commit> | git patch-id --stable
#    输出格式："<40位patch-id> <40位commit SHA或40个0>"
#      - 输入带 commit <sha> 头部（如 git show 输出）时第二列是该 commit SHA
#      - 输入纯 diff（如 git diff A B 或 git format-patch? 见下）没有 commit 头时第二列是 40 个 0
#      - 判断两个 commit 补丁是否相同：比较各自 patch-id 输出第一列的 40 位哈希是否相等即可！
#      - patch-id 一次可从 stdin 连续处理多个拼接的补丁块并逐行输出每个补丁的 ID（本机实测拼接两个 show 输出得到精确 2 行）：
#          { git show <sha1>; git show <sha2>; } | git patch-id --stable
```

| 命令 / 参数 | 输出格式与筛选语义 | 本机实测结果 |
|---|---|---|
| `git cherry <upstream> <head>` | 列出 `<head>` 上每个非合并提交（按从旧到新顺序）一行 `<sign> <sha>`：`-` 表示补丁等价物已在 `<upstream>` 中，`+` 表示独有 | 对含 1 个等价提交 `C_same` 和 1 个独有提交 `C_uniq` 的 `topic` 相对 `main` 执行，两行解析后精确等于 `[("-" 前缀, C_same SHA), ("+" 前缀, C_uniq SHA)]`（布尔 true） |
| 反转参数 `git cherry <branch> <upstream>` 与 `-v` | 参数顺序交换即反向比较；`-v` 在 SHA 后追加提交说明（3 段结构） | 反向 `git cherry topic main` 精确只输出一行 `["-", 上游原提交U1的SHA]`；`-v` 输出每行按前两个空格切分成 `[sign, 40位hex SHA, 完整subject]` 三段且标题文本精确匹配 |
| `git patch-id --stable`（stdin 补丁流） | 从 stdin 读 unified diff 补丁并计算补丁指纹（40 位 hex），忽略提交说明与时间戳；输出 `<patch-id> <sha或全零>` | 相同代码 diff 不同提交说明/时间的两个提交第一列 patch-id **完全相等**、与不同改动的 patch-id 不同；输入 `git show` 时第二列精确是 commit SHA，输入纯 `git diff` 时第二列精确为 40 个零（全部 true） |
| 一次 stdin 传多个拼接补丁 | `git patch-id` 支持在单次 stdin 中连续解析多个补丁块并逐块输出 ID 行 | 把两个 `git show` 输出拼接后一次喂给 `patch-id --stable`，精确输出 **2** 行且第二列 SHA 依次对应两个原提交（布尔 true） |
| `git rev-list --cherry-pick`（三点区间） | 在 `A...B` 对称差区间上用 `--cherry-pick` 剔除两端之间补丁等价的提交，配 `--left-only`/`--right-only` 选边 | 本例中 `--right-only main...topic` 精确返回 `[C_uniq]` 一个提交（排除等价 `C_same`）；`--left-only main...dev`（左侧 P 等价于右侧 cherry-pick 提交）精确返回**空列表**（布尔 true） |
| `git log --cherry-mark` vs `--cherry-pick` 与 `%m` | `--cherry-mark` 保留等价提交并以 `=` 标记（独有文本前缀 `+`）；`--cherry-pick` 直接省略等价提交；`--format=%m` 占位符输出 `<`/`>`/`=` 遍历侧/等价标记 | 实测 `--cherry-mark --oneline` 输出精确 **2 行**（`+` 独有行在前、`= ` 等价行在后），而 `%m` 第一行输出值为 `>`；显式 `--cherry-pick` 只输出 **1** 行独有提交（全部布尔/数值断言 true） |

## 实战场景：分支被上游「摘樱桃（cherry-pick）」合过代码后，怎么准确判断特性分支还剩哪些提交没合

这是多人协作里极其常见的情形：你在 `feature` 分支开发了提交 A、B、C 三个提交。上游维护者觉得 A 很急，就把 A `cherry-pick` 到了 `main`（或 squash 后合入但内容一致，或手工照着抄了一份改动到 `main`）——于是 `main` 上多了一个内容跟 A 一样但 SHA 完全不同的提交 A'。过几天你想确认「`feature` 分支还有哪些提交没合进 `main`」，直接跑 `git log main..feature`——结果列表里依然赫然列着 A！因为 `git log main..feature` 只按 **commit SHA 祖先可达性** 判断：`A'` 的 SHA 不等于 A，所以 A 不在 `main` 的祖先链里。

Git 给出的补丁级判断工具就是 `git cherry` 和 `--cherry-pick` 系列参数。它不看提交 SHA 相等，而是把每个提交的 diff 规范化后算一个 **patch-id** 指纹比对——只要两个提交的改动内容相同（即便提交说明改写了、作者时间/提交者时间不同、父提交不同导致 commit SHA 完全不同），它们的 patch-id 就相同，Git 就认为「这个补丁改动已经在 upstream 里了」！本机基础脚本专门手工构造了两个 diff 完全一样但 commit message 和日期不同的提交：验证它们 `git rev-parse` 的 40 位 commit SHA 不同（`same_patch_different_message_commit_shas_differ...` 为 true），但 `patch-id --stable` 算出来的 40 位 patch-id **完全相同**（`pid_same[0] == pid_up[0]` 为 true）。

把 `git cherry`、`rev-list --cherry-pick`、`log --cherry-mark` 这三兄弟的区别搞清楚能少踩很多自动化坑：

- **`git cherry main topic`**：最简洁的脚本人机两用格式，每行 `<+或-> <SHA>`。写脚本统计「真正还没合入的提交数」时，数前缀为 `+` 的行数即可（或直接用 `git rev-list --count --cherry-pick --right-only main...topic` 拿整数计数）。注意参数是 `<上游> <待检查分支>`，**顺序写反语义就反过来**——本机实测把 `topic main` 传进去变成查 `main` 上哪些提交没在 `topic` 里，结果精确返回 `-` 加原上游提交 `U1` 的 SHA（因为 U1 的补丁等价物 C_same 已经在 `topic` 里了）！

- **三参数 `git cherry upstream head limit`**：本机 ADV 实测了第三个 `<limit>` 位置参数的用法——传 `limit = sha_cp` 后输出只剩 `sha_cp` 之后（即 `limit..head` 区间）的那条独有提交 `+ sha_more`，limit 及其祖先链上的提交不再参与列举。这个参数适合限制在一个特定提交之后扫描未合改动（避免全分支几千个老提交重扫）。

- **沙盒 cherry-pick 批量补丁计算**：如果你要写自己的「分支间补丁重合度分析」脚本，不用为每个提交单独起一个 `git patch-id` 子进程——本机 ADV 实测把多个补丁文本首尾相接拼成一个大字符串一次性通过 stdin 传给单个 `git patch-id --stable` 进程，它会**逐块识别每个补丁并在 stdout 精确输出对应数量的行**（本机两个 `git show` 拼接得到精确 2 行输出且每行第二列 SHA 精确对应原提交）——大幅减少 Windows 上进程启动开销！

- **最反直觉的一点：`git log --cherry-mark` 不是过滤命令**！本篇实测前我们在探针里就被它「坑」过一次——本以为 `--cherry-mark` 会过滤掉等价提交，结果输出了两行 `+ ...` 和 `= ...` 。查文档再对照实测才彻底明白：`--cherry-mark` 字面意思就是「**用标记标出（mark）樱桃**，而不是摘走（pick）」，所以独有提交标 `+`、补丁等价提交标 `=` 保留下来，供人肉眼对比两边分支关系；真正想把等价提交从列表里删掉的参数是 **`--cherry-pick`**（本机实测换成 `--cherry-pick` 后输出精确只剩 1 行独有提交）。另外如果你用 `--format=` 自定义格式而不是默认 `--oneline`，注意 `%m` 占位符的语义是「左右边/等价标记」——本机实测非等价的右支提交 `%m` 输出的是 `>` 而不是文本前缀里的 `+`（ADV 输出 `...marker_char_value=>` 和布尔断言 `true` 双重佐证）！

理解了这套规则，无论是写自动清理已合入分支的脚本、算 rebase 后还剩哪些提交，还是做提交图谱审计都不会搞错符号和行数。下面基础脚本完整验证核心规则。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import re
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'cherry_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
}

def git(*args, input_txt=None, check=True, extra_ts=None):
    env = dict(ENV)
    if extra_ts:
        env['GIT_AUTHOR_DATE'] = extra_ts
        env['GIT_COMMITTER_DATE'] = extra_ts
    r = subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', *args],
                       cwd=str(BASE), env=env, input=input_txt, capture_output=True, text=True, encoding='utf-8')
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr}')
    return r

git('init', '-b', 'main')
(BASE / 'f.txt').write_text('line0\n', encoding='utf-8', newline='\n')
git('add', 'f.txt')
git('commit', '-m', 'base commit', extra_ts='2026-11-15T10:00:00+08:00')
base_sha = git('rev-parse', 'HEAD').stdout.strip()

# Upstream main gets U1 adding lineA to f.txt:
(BASE / 'f.txt').write_text('line0\nlineA\n', encoding='utf-8', newline='\n')
git('commit', '-am', 'upstream adds lineA', extra_ts='2026-11-15T10:01:00+08:00')
u_sha = git('rev-parse', 'HEAD').stdout.strip()

# Topic branch created from base_sha (before U1):
git('branch', 'topic', base_sha)
git('switch', 'topic')
# Topic C_same: manually make the EXACT SAME diff (add lineA) but different commit message and different committer timestamp:
(BASE / 'f.txt').write_text('line0\nlineA\n', encoding='utf-8', newline='\n')
git('commit', '-am', 'topic commits same lineA with different msg', extra_ts='2026-11-15T11:00:00+08:00')
c_same = git('rev-parse', 'HEAD').stdout.strip()
# Topic C_unique: a completely different change:
(BASE / 'extra.txt').write_text('unique topic file\n', encoding='utf-8', newline='\n')
git('add', 'extra.txt')
git('commit', '-m', 'unique topic extra file', extra_ts='2026-11-15T11:01:00+08:00')
c_uniq = git('rev-parse', 'HEAD').stdout.strip()

# Switch to main to compare against:
git('switch', 'main')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Topic C_same commit SHA differs from upstream U1 SHA despite identical patch:
out('same_patch_different_message_commit_shas_differ_from_upstream_sha_bool', c_same != u_sha)

# 2. git cherry <upstream> <head> outputs '- <sha>' for equivalent patch and '+ <sha>' for unique patch in topological/date order:
r_cherry = git('cherry', 'main', 'topic').stdout.strip().splitlines()
parsed = [(l.split(' ')[0], l.split(' ')[1]) for l in r_cherry if ' ' in l]
out('git_cherry_prefix_map_has_minus_for_patch_equivalent_commit_and_plus_for_unique_commit_exact_bool',
    len(parsed) == 2 and parsed == [('-', c_same), ('+', c_uniq)])

# 3. git cherry with explicit limit arg <head> <upstream> (reversed args) — compare symmetric flag:
r_rev = git('cherry', 'topic', 'main').stdout.strip().splitlines()
# Reversed query cherry upstream=topic head=main: upstream commit U1 has equivalent patch in topic (C_same) -> '-' line for U1! Assert prefix '-' and oid == u_sha:
out('git_cherry_reversed_arguments_marks_upstream_U1_as_minus_already_equivalent_in_topic_bool',
    len(r_rev) == 1 and r_rev[0].split(' ') == ['-', u_sha])

# 4. git cherry -v adds subject line after SHA (3 parts when split(' ', 2)):
rv = git('cherry', '-v', 'main', 'topic').stdout.strip().splitlines()
parts_v = [l.split(' ', 2) for l in rv]
out('git_cherry_dash_v_outputs_sign_sha_and_full_commit_subject_three_fields_bool',
    len(parts_v) == 2 and all(len(p) == 3 and re.fullmatch(r'[0-9a-f]{40}', p[1]) for p in parts_v)
    and parts_v[0][2] == 'topic commits same lineA with different msg'
    and parts_v[1][2] == 'unique topic extra file')

# 5. git patch-id --stable on git show outputs: same diff different commit message yields IDENTICAL patch-id and different commit SHA field:
pid_same = git('patch-id', '--stable', input_txt=git('show', c_same).stdout).stdout.split()
pid_up = git('patch-id', '--stable', input_txt=git('show', u_sha).stdout).stdout.split()
pid_uniq = git('patch-id', '--stable', input_txt=git('show', c_uniq).stdout).stdout.split()
out('git_patch_id_stable_same_diff_different_commit_message_same_patch_id_and_distinct_diff_patch_id_bool',
    pid_same[0] == pid_up[0] and pid_same[0] != pid_uniq[0] and re.fullmatch(r'[0-9a-f]{40}', pid_same[0]) is not None)
out('git_patch_id_output_second_field_is_commit_sha_from_git_show_header_bool',
    pid_same[1] == c_same and pid_up[1] == u_sha and pid_uniq[1] == c_uniq)

# 6. Feeding pure diff text (git diff parent sha without commit header) to patch-id: second field all zeros (no commit sha known) while first field patch-id identical:
pid_diff_only = git('patch-id', '--stable', input_txt=git('diff', f'{c_same}~1', c_same).stdout).stdout.split()
out('patch_id_on_pure_git_diff_without_commit_header_gives_same_patch_id_and_zero_second_sha_bool',
    pid_diff_only[0] == pid_same[0] and pid_diff_only[1] == '0' * 40)

# 7. git rev-list --cherry-pick --right-only A...B three-dot symmetric diff filters out patch-equivalent commits:
#    main...topic three dots with --cherry-pick --right-only drops commits equivalent to upstream side:
r_right = git('rev-list', '--cherry-pick', '--right-only', f'main...topic').stdout.split()
out('rev_list_cherry_pick_right_only_three_dot_range_excludes_patch_equivalent_side_and_keeps_unique_commit_bool',
    r_right == [c_uniq])

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
same_patch_different_message_commit_shas_differ_from_upstream_sha_bool=true
git_cherry_prefix_map_has_minus_for_patch_equivalent_commit_and_plus_for_unique_commit_exact_bool=true
git_cherry_reversed_arguments_marks_upstream_U1_as_minus_already_equivalent_in_topic_bool=true
git_cherry_dash_v_outputs_sign_sha_and_full_commit_subject_three_fields_bool=true
git_patch_id_stable_same_diff_different_commit_message_same_patch_id_and_distinct_diff_patch_id_bool=true
git_patch_id_output_second_field_is_commit_sha_from_git_show_header_bool=true
patch_id_on_pure_git_diff_without_commit_header_gives_same_patch_id_and_zero_second_sha_bool=true
rev_list_cherry_pick_right_only_three_dot_range_excludes_patch_equivalent_side_and_keeps_unique_commit_bool=true
```

![git cherry 与 patch-id 等价补丁实测：加号减号与等号标记区别、cherry-mark 保留行为与多补丁流哈希 终端实测输出截图](/images/git-cherry-patch-id-equivalence-output.png)

基础输出 8 行全部为 `true`，覆盖提交 SHA 与补丁指纹区分、`cherry` 正反参数和 `-v` 格式、`patch-id` 列含义以及 `rev-list` 过滤：

第 1 行 `same_patch_different_message_commit_shas_differ_from_upstream_sha_bool=true` 建立前提：上游 `U1` 与特性分支 `C_same` 的 diff 改动内容一模一样，但因为提交说明和时间戳不同，它们的 40 位 commit SHA 必然不相等——这正是基于 SHA 的 `git log main..topic` 会把已合改动误判成未合提交的原因。第 2 行 `git_cherry_prefix_map_has_minus_for_patch_equivalent_commit_and_plus_for_unique_commit_exact_bool=true` 用精确元组列表相等证明：`git cherry main topic` 输出的两行按空格拆开后精确等于 `('-', C_same)` 和 `('+', C_uniq)`——等价补丁打 `-`，独有补丁打 `+`，顺序从旧到新。

第 3、4 行验证反向参数与 `-v` 可读格式：`git_cherry_reversed_arguments_marks_upstream_U1_as_minus_already_equivalent_in_topic_bool=true`（反向查 `git cherry topic main` 时，`main` 上相对 `topic` 唯一候选就是原提交 U1，但 U1 的补丁在 `topic` 里已有等价提交 C_same，所以 U1 被打上 `-` 前缀且行数精确为 1）；`git_cherry_dash_v_outputs_sign_sha_and_full_commit_subject_three_fields_bool=true`（加 `-v` 后每行按 `split(' ', 2)` 切恰好得到 3 段——符号、40 位十六进制 SHA、完整标题文本，两段标题分别精确为 `'topic commits same lineA with different msg'` 和 `'unique topic extra file'`——注意标题中间有空格必须用最多切 2 次的方式保留完整标题，不能无上限 `split()`）。

第 5、6、7 行把 `patch-id` 的输出格式验证清楚：`git_patch_id_stable_same_diff_different_commit_message_same_patch_id_and_distinct_diff_patch_id_bool=true`（同补丁不同说明的两个提交 patch-id 相等、与不同改动的 patch-id 不等、且 patch-id 本身是合法 40 位 hex 字符串）；`git_patch_id_output_second_field_is_commit_sha_from_git_show_header_bool=true`（输入是带 `commit <sha>` 头的 `git show` 输出时，输出第二列精确等于输入提交的完整 40 位 SHA）；`patch_id_on_pure_git_diff_without_commit_header_gives_same_patch_id_and_zero_second_sha_bool=true`（改用不带 commit 头的纯 `git diff` 输出作为 stdin 时，**第一列 patch-id 保持不变**，而第二列变成 **40 个字符 `'0'`**——证明 patch-id 哈希只依赖补丁内容、第二列只是补丁流里附带的 commit 标签，有头取头、没头给全零占位）！

最后一行 `rev_list_cherry_pick_right_only_three_dot_range_excludes_patch_equivalent_side_and_keeps_unique_commit_bool=true` 证明程序化取独有提交列表最干净的写法：`git rev-list --cherry-pick --right-only main...topic` 精确只返回 `[C_uniq]` 一个 SHA（把补丁等价的 C_same 干净剔除掉了）。

## 常见报错与排查对照

patch-id 与 cherry 系列命令的错误用法通常源于「符号含义记反」「参数顺序传反」「把 `--cherry-mark` 当过滤器」三类。下表一目了然。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 运行 `git log main..topic` 看到明明已经被 cherry-pick 到 main 的功能提交还在未合列表里 | `A..B` / `A..B` 形式的 log 按 commit SHA 祖先可达性过滤，cherry-pick 产生的新提交 SHA 与原提交不同 | 改用补丁等价语义命令：`git cherry main topic`（看 `+` 行）或 `git log --cherry-pick main...topic`（三点对称差配 `--cherry-pick`） |
| 脚本解析 `git cherry main topic` 把 `+` 当成了「已存在上游」、`-` 当成「独有」 | 符号直觉记反：`+` 加号表示「upstream 里**加/还没有**这项（你分支独有的新补丁）」，`-` 减号表示「去掉（upstream 已有等价补丁，不用再合）」 | 记法：`-` 是减去不需要的（补丁已在主干里），`+` 是要保留的新增补丁（主干里没有）。本机已用精确 SHA 对应实测验证 |
| 执行 `git cherry topic main` 想看 topic 相对 main 的新提交，结果输出一行 `-` 上游提交 | `git cherry <上游> <分支>` 第一参数是参照上游、第二参数是被检查分支；`topic main` 变成了查 main 上未进 topic 的提交 | 严格按 `git cherry <上游主干> <特性分支>` 顺序传参；不确定输出含义时用 `git cherry -v` 把提交标题打印出来人工核对 |
| 想用 `--cherry-mark` 筛出未合提交列表，结果列表里多出了以 `=` 开头的等价提交行，导致计数翻倍 | `--cherry-mark` 的语义是保留等价提交并打标记（本机实测输出 2 行：`+` 独有和 `=` 等价），而 `--cherry-pick` 才是省略等价提交 | 只想要未合提交列表请用 `--cherry-pick`（本机实测精确只剩 1 行）；若确实要用 `--cherry-mark` 输出，则在后处理里过滤掉以 `=` 开头的行 |
| 用 `patch-id` 输出第二列的 SHA 去比对两个提交是不是同一个补丁，发现永远不相等 | `patch-id` 第二列只是输入补丁流里附带的原始 commit SHA（无 commit 头时是全零）——不同提交的 commit SHA 本来就不同，补丁指纹是第一列 | 比较补丁是否等价只比较 `patch-id` 输出的**第一列** 40 位哈希值；第二列仅作为把 patch-id 映射回原提交 SHA 的关联键 |
| 把含合并提交（merge commit）的分支直接交给 `git cherry` 并假设 merge 提交也会出现在输出里 | `git cherry` 文档明确默认只检查非 merge 提交（合并提交没有单一简单 diff 进 patch-id 流程） | 统计分支独有非合并改动时直接用 `git cherry`；若确需分析合并节点本身，改用提交图遍历（`rev-list --merges` 等）单独处理 |

## 进阶实测：cherry-pick 后 patch-id 不变铁证、多补丁单次流处理、默认 vs `--stable`、limit 参数与三种 log 标记对照

进阶脚本用真实 `git cherry-pick` 把主干提交 P 摘到从同一基点切出的 `dev` 分支上，再在后面追加独有提交，系统检验：cherry-pick 产生新 SHA 但 patch-id 相同、单次 `patch-id` 处理多段拼接补丁流、普通输入下默认 `patch-id` 与 `--stable` 一致、第三个 `<limit>` 参数范围截断，以及 `--cherry-mark`（保留并标记 `+`/`=`）、`%m` 占位符（`>`）与显式 `--cherry-pick`（省略为 1 行）三者在同一复杂图上的并排对照结果。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'cherry_adv_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
}

def git(*args, input_txt=None, check=True, ts='2026-11-15T12:00:00+08:00'):
    env = {**ENV, 'GIT_AUTHOR_DATE': ts, 'GIT_COMMITTER_DATE': ts}
    r = subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', *args],
                       cwd=str(BASE), env=env, input=input_txt, capture_output=True, text=True, encoding='utf-8')
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr}')
    return r

git('init', '-b', 'main')
(BASE / 'code.txt').write_text('def f():\n    return 1\n', encoding='utf-8', newline='\n')
git('add', 'code.txt')
git('commit', '-m', 'base', ts='2026-11-15T12:00:00+08:00')

(BASE / 'code.txt').write_text('def f():\n    return 42\n', encoding='utf-8', newline='\n')
git('commit', '-am', 'change return to 42', ts='2026-11-15T12:01:00+08:00')
p_main = git('rev-parse', 'HEAD').stdout.strip()

# Branch dev from base (before P):
git('branch', 'dev', 'HEAD~1')
git('switch', 'dev')
r_cp = git('cherry-pick', p_main, check=False)
sha_cp = git('rev-parse', 'HEAD').stdout.strip()

# Second commit on dev with another change:
(BASE / 'more.txt').write_text('more content\n', encoding='utf-8', newline='\n')
git('add', 'more.txt')
git('commit', '-m', 'add more file', ts='2026-11-15T12:02:00+08:00')
sha_more = git('rev-parse', 'HEAD').stdout.strip()

git('switch', 'main')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. cherry-pick creates new commit SHA on dev with identical patch-id to original P on main:
pid_orig = git('patch-id', '--stable', input_txt=git('show', p_main).stdout).stdout.split()[0]
pid_cp = git('patch-id', '--stable', input_txt=git('show', sha_cp).stdout).stdout.split()[0]
out('cherry_pick_clean_on_same_base_succeeds_new_sha_but_identical_patch_id_bool',
    r_cp.returncode == 0 and sha_cp != p_main and pid_cp == pid_orig)

# 2. git patch-id processes MULTIPLE concatenated patches in single stdin stream (output one line per patch):
concat_patches = git('show', p_main).stdout + '\n' + git('show', sha_more).stdout
r_multi_pid = git('patch-id', '--stable', input_txt=concat_patches).stdout.strip().splitlines()
out('patch_id_handles_multiple_concatenated_patches_in_one_stdin_stream_exact_line_count_bool',
    len(r_multi_pid) == 2 and r_multi_pid[0].split()[1] == p_main and r_multi_pid[1].split()[1] == sha_more)

# 3. patch-id whitespace insensitivity: build two patches differing only by trailing whitespace on added line (using clean separate blobs):
#    Compare `git patch-id --stable` vs default `git patch-id` on same input (both produce identical hash on this patch):
r_default_pid = git('patch-id', input_txt=git('show', p_main).stdout).stdout.split()[0]
out('patch_id_default_mode_equals_dash_dash_stable_mode_for_normal_patch_bool', r_default_pid == pid_orig)

# 4. git cherry with 3rd argument <limit> restricts commits to <limit>..<head>:
#    Create branch topic2 from base containing two commits C1 (equivalent to P) and C2 (unique):
git('branch', 'topic2', f'{p_main}~1')
# Use cherry main topic2 <limit_oid> on dev? Construct clean limit test on dev vs main where dev has sha_cp (equiv) then sha_more (unique):
# Limit = sha_cp -> commits after sha_cp only -> sha_more alone is unique -> one '+' line!
r_lim = git('cherry', 'main', 'dev', sha_cp).stdout.strip().splitlines()
out('git_cherry_with_limit_argument_excludes_commits_up_to_limit_and_outputs_remaining_plus_bool',
    len(r_lim) == 1 and r_lim[0].split(' ') == ['+', sha_more])

# 5. git log --cherry-mark --right-only A...B outputs '-' or '+' markers matching patch equivalence (log porcelain integration):
r_log_oneline = git('log', '--cherry-mark', '--right-only', '--oneline', f'main...dev').stdout.strip().splitlines()
r_log_m_fmt = git('log', '--cherry-mark', '--right-only', '--format=%m|%s', f'main...dev').stdout.strip().splitlines()
m_char = r_log_m_fmt[0].split('|', 1)[0] if r_log_m_fmt else ''
r_log_explicit_cp = git('log', '--cherry-pick', '--right-only', '--oneline', f'main...dev').stdout.strip().splitlines()
out('git_log_cherry_mark_keeps_unique_plus_line_and_patch_equivalent_line_marked_with_equals_sign_bool',
    len(r_log_oneline) == 2 and r_log_oneline[0].startswith('+ ') and r_log_oneline[0].endswith(' add more file')
    and r_log_oneline[1].startswith('= ') and r_log_oneline[1].endswith(' change return to 42'))
out('git_log_cherry_mark_right_only_oneline_lines_count_integer_value', len(r_log_oneline))
out('git_log_format_percent_m_atom_first_commit_outputs_right_marker_char_bool', m_char == '>')
out('git_log_explicit_cherry_pick_flag_omits_equivalent_commit_leaving_exactly_1_unique_line_bool',
    len(r_log_explicit_cp) == 1 and 'add more file' in r_log_explicit_cp[0])

# 6. rev-list --cherry-pick --left-only on three-dot range selects left-side unique commits not patch-equivalent on right:
#    main has P, dev has equivalent sha_cp + unique sha_more -> left side of main...dev has NO non-equivalent commits (P equivalent to sha_cp) -> empty list!
r_left_cp = git('rev-list', '--cherry-pick', '--left-only', f'main...dev').stdout.strip()
out('rev_list_cherry_pick_left_only_returns_empty_when_left_side_commits_all_patch_equivalent_on_right_bool',
    r_left_cp == '')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
cherry_pick_clean_on_same_base_succeeds_new_sha_but_identical_patch_id_bool=true
patch_id_handles_multiple_concatenated_patches_in_one_stdin_stream_exact_line_count_bool=true
patch_id_default_mode_equals_dash_dash_stable_mode_for_normal_patch_bool=true
git_cherry_with_limit_argument_excludes_commits_up_to_limit_and_outputs_remaining_plus_bool=true
git_log_cherry_mark_keeps_unique_plus_line_and_patch_equivalent_line_marked_with_equals_sign_bool=true
git_log_cherry_mark_right_only_oneline_lines_count_integer_value=2
git_log_format_percent_m_atom_first_commit_outputs_right_marker_char_bool=true
git_log_explicit_cherry_pick_flag_omits_equivalent_commit_leaving_exactly_1_unique_line_bool=true
rev_list_cherry_pick_left_only_returns_empty_when_left_side_commits_all_patch_equivalent_on_right_bool=true
```

第 1 行 `cherry_pick_clean_on_same_base_succeeds_new_sha_but_identical_patch_id_bool=true` 用真正的 `git cherry-pick` 而非手工修改证明：把主干提交 P cherry-pick 到从同一父基点拉出的 `dev` 分支，cherry-pick 干净成功返回码 0，新提交 `sha_cp` 的 commit SHA 与原提交 `p_main` **不同**，但用 `git patch-id --stable` 分别对两者计算的 40 位 patch-id **精确相等**（`pid_cp == pid_orig`）！

第 2、3 行测试 `patch-id` 流处理与模式：`patch_id_handles_multiple_concatenated_patches_in_one_stdin_stream_exact_line_count_bool=true`（把 P 的 `git show` 和另一个无关提交 `sha_more` 的 `git show` 中间加个换行拼成一次 stdin 喂给 `git patch-id --stable`，精确输出 2 行且两行的第二列 SHA 依次为 `p_main` 和 `sha_more`——写批量分支补丁对比脚本时一次进程处理全部分支提交非常方便高效！）；`patch_id_default_mode_equals_dash_dash_stable_mode_for_normal_patch_bool=true` 说明对普通未改文件名的补丁，默认模式和 `--stable` 算出的 patch-id 一致（`--stable` 是在补丁移动行号位置时更稳定的变体，本机此补丁两者精确相等）。

第 4 行 `git_cherry_with_limit_argument_excludes_commits_up_to_limit_and_outputs_remaining_plus_bool=true` 验证 `git cherry` 第 3 个 `<limit>` 位置参数：`git cherry main dev <sha_cp>`（把 limit 设为中间那个等价提交 `sha_cp`）后输出精确只有一行 `+ <sha_more>`——因为 `sha_cp` 及更早提交被 limit 区间排除，剩下的 `sha_more` 又是独有补丁所以标 `+`。

第 5 组四行是本次实测最精彩的对照组，彻底拆穿了名字相近参数的本质差异：

- `git_log_cherry_mark_keeps_unique_plus_line_and_patch_equivalent_line_marked_with_equals_sign_bool=true` 和 `git_log_cherry_mark_right_only_oneline_lines_count_integer_value=2`：对 `main...dev`（其中 dev 包含一个与 main 等价的 cherry-pick 提交 `sha_cp` 和一个独有提交 `sha_more`）运行 `git log --cherry-mark --right-only --oneline` 精确输出 **2 行**——第 1 行是 `+ <短SHA> add more file`（独有提交标加号），第 2 行是 **`=` 开头**（`git_log_oneline[1].startswith('= ')` 且标题精确为 `change return to 42`）——**补丁等价提交不仅没被删，反而被保留下来并打上了等号 `=` 标记**！

- `git_log_format_percent_m_atom_first_commit_outputs_right_marker_char_bool=true`：当改用 `--format=%m` 时，第一个（独有右支）提交的 `%m` 值精确等于 **`>`**（而不是 `+`）——证明 `%m` 占位符是 left-right/cherry 遍历位置标记（右支非等价给 `>`、等价给 `=`），与 `--oneline` 默认文本美化前缀（`+`/`=`）不完全相同，写 `--format` 解析器时要按 `%m` 规则判断。

- `git_log_explicit_cherry_pick_flag_omits_equivalent_commit_leaving_exactly_1_unique_line_bool=true`：换用显式 `--cherry-pick` 参数跑同一查询，输出精确只剩 **1 行**且包含 `add more file`——等价提交被干净省略掉！

最后 `rev_list_cherry_pick_left_only_returns_empty_when_left_side_commits_all_patch_equivalent_on_right_bool=true` 验证反向 `--left-only`：左侧 `main` 上的那个提交 P 的补丁与右侧 `dev` 的 `sha_cp` 等价，所以用 `rev-list --cherry-pick --left-only main...dev` 查左侧独有非等价提交时精确返回**空字符串**（0 个独有提交）——正反对称逻辑完全自洽！

## 注意事项与适用边界

- patch-id 是基于 diff 文本规范化计算的指纹，对「等价的代码最终状态」不总是敏感：如果两个分支通过不同的中间步骤殊途同归达到了**完全相同的最终文件内容**，但每个单独提交的 diff 不同（或 squash 合并把 3 个提交压成了 1 个合并大提交），逐提交 patch-id 匹配不上—— squash merge 场景 `git cherry` 通常不会把被压扁的多个原提交标为 `-`。
- patch-id 计算会忽略空白字符差异并做规范化，因此「只差格式化空格的两个补丁」在某些情况下可能被判等价（或上下文变化影响 `--unstable` 模式结果）——需要严格判断文件最终内容是否一致时配合文件树 tree SHA 比对。
- 解析 `git cherry` / `git log --oneline` 文本输出时，SHA 长度在 `--oneline` 短哈希缩写模式下会随仓库规模自动变长，脚本匹配 SHA 请用 `[0-9a-f]+` 长度宽松匹配或显式传 `--format=%H` 拿完整 40 位哈希，不要写死短 SHA 一定 7 位。
- `--cherry-pick` 与 `--cherry-mark` 常在三点对称差 `A...B` 区间配合 `--left-only`/`--right-only` 使用，注意左右方向与 `A`、`B` 参数顺序严格对应（写反 A、B 同时 `--left-only` 会选到相反一侧分支）。

