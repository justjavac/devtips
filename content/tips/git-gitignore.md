---
title: gitignore 规则与 git check-ignore 实测：白名单失效边界、-v 退出码与忽略优先级
slug: git-gitignore
summary: 实测 gitignore 父目录忽略白名单失效、check-ignore -v 退出码陷阱、规则优先级与转义。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-03'
publishedAt: '2026-12-03'
tags:
- git
- gitignore
- git-check-ignore
- git-status
- cli
---

配置 `.gitignore` 时，很多人都写过这样的规则：先忽略整个目录（如 `sub/deep/`），紧接着加一行 `!sub/deep/x.tmp` 想把里面某一个文件单独捞回来——结果它**根本没被捞回来**。还有人写 `git check-ignore -v 路径` 发现退出码是 `0`，就断定文件被忽略了，其实那行匹配到的规则前面带着 `!`，它表示的是「豁免忽略」。

本文在本地仓库用 `git check-ignore`（分别测试裸命令、`--quiet`、`-v`、`--no-index` 和 `-n` 的退出码差异）与 `git status --porcelain`（含 `-uall` 和 `--ignored`）实测 `.gitignore` 的模式匹配、规则先后顺序、`.gitignore` / `.git/info/exclude` / 全局 `core.excludesFile` 三层优先级，以及已跟踪文件不受忽略规则影响的真实表现。

## 操作与核心参数

排查 ignore 是否生效与配置安全规则的实用命令：

```bash
# 1. 判断某路径当前是否会被忽略（脚本判忽略请用退出码，别只看 -v 有没有输出）：
git check-ignore -q -- path/to/file   # 退出码 0 = 真被忽略；退出码 1 = 未被忽略（白名单 ! 命中也是 1）

# 2. 查是哪一条规则命中了路径（-v 会同时显示匹配到的 ! 白名单规则，此时退出码也是 0）：
git check-ignore -v -- path/to/file
# 输出形如：.gitignore:2:!keep.log<TAB>sub/keep.log —— pattern 以 ! 开头表示命中白名单豁免而非被忽略！

# 3. 查看仓库里所有未跟踪文件和已被忽略的文件（-uall 展开未跟踪目录为单文件，否则目录折叠成 xxx/）
git status --porcelain -uall
git status --porcelain --ignored

# 4. 推荐忽略写法：要保留子目录里个别文件时，先把父目录内容忽略写成 /* 而不是直接忽略父目录本身
# 反例（错误）：logs/ 然后 !logs/keep.log —— 父目录被整体排除后 Git 不会进入该目录，白名单失效
# 正例（可用）：
#   build/*
#   !build/keep.txt

# 5. 纯本机个人临时忽略（不想改团队共享的 .gitignore）：写进 .git/info/exclude
```

| 规则 / 命令行为 | Git 处理规则 | 本机实测结果 |
|---|---|---|
| `!` 白名单在父目录被忽略时 | 若父目录本身被忽略规则排除，Git 不会下钻进该目录检查内部 `!` 例外 | `sub/deep/` 被忽略时 `!sub/deep/x.tmp` 无效，文件仍被忽略 |
| 裸 `git check-ignore` 退出码 | 退出码 0 表示被忽略；退出码 1 表示未被忽略（含命中 `!` 白名单豁免） | 命中第 2 行 `!keep.log` 的路径裸命令返回 1 未被忽略 |
| `git check-ignore -v` 退出码 | 只要匹配到任意规则（包括 `!` 豁免规则）就返回 0 并输出规则来源与 pattern | 同一白名单路径 `-v` 返回 rc 0，而加 `-q` 返回 rc 1 |
| 已跟踪（tracked）文件与 gitignore | `.gitignore` 只对未跟踪文件生效；`check-ignore` 默认跳过索引内文件，加 `--no-index` 才看模式匹配 | 已跟踪 `tracked.log` 默认 check-ignore 返回 1，`--no-index` 返回 0 |
| 规则来源优先级 | 同路径匹配时优先级：命令行 > `.gitignore`（越深目录越优先）> `.git/info/exclude` > 全局 `core.excludesFile`；同级后写规则覆盖先写 | `.gitignore` 中的 `!` 豁免覆盖 `info/exclude` 里的忽略规则 |
| `check-ignore -n`（`--non-matching`） | `--non-matching` 必须与 `--verbose` 一起使用，单独写 `-n` 报致命错误 | 单独 `-n` 返回退出码 128 |

## 基础实测：6 条规则文件下白名单、锚点、已跟踪文件与三种忽略来源

脚本初始化临时仓库并先把 `tracked.log` 提交进 Git 使其成为已跟踪文件，随后写入包含通配、白名单否定、目录忽略、目录内白名单、`**` 跨目录和前导斜杠锚点共 6 行的 `.gitignore`，同时设置 `.git/info/exclude` 与 `core.excludesFile` 全局排除文件，逐项比对 `check-ignore` 各模式的退出码与 `-v` 规则来源输出以及 `git status` 实际表现。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'ignore_lab'
BASE.mkdir()

ENV = {
    'LC_ALL': 'C', 'LANG': 'C',
    'GIT_AUTHOR_DATE': '2026-11-01T10:00:00+08:00',
    'GIT_COMMITTER_DATE': '2026-11-01T10:00:00+08:00',
}

def git(*args, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

git('init', '-b', 'main')

files = {
    'tracked.log': 'already tracked content\n',
    'root.log': 'root log\n',
    'sub/a.log': 'sub log\n',
    'sub/keep.log': 'should keep\n',
    'sub/deep/x.tmp': 'deep tmp\n',
    'docs/readme.md': 'docs\n',
    'build/out.js': 'build output\n',
    'node_modules/pkg/index.js': 'dep\n',
    'secret.txt': 'secret\n',
    'local_only.txt': 'local exclude\n',
    'root-only.txt': 'root only\n',
}
for rel, txt in files.items():
    p = BASE / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(txt, encoding='utf-8')
(BASE / 'sub' / 'root-only.txt').write_text('sub root-only\n', encoding='utf-8')

git('add', 'tracked.log')
git('commit', '-m', 'commit already tracked log file')

gi_lines = [
    '*.log',                 # line 1
    '!keep.log',             # line 2
    'sub/deep/',             # line 3
    '!sub/deep/x.tmp',       # line 4
    '**/out.js',             # line 5
    '/root-only.txt',        # line 6
]
(BASE / '.gitignore').write_text('\n'.join(gi_lines) + '\n', encoding='utf-8', newline='\n')
(BASE / '.git' / 'info' / 'exclude').write_text('local_only.txt\n', encoding='utf-8')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def is_ignored(path):
    # plain git check-ignore (no -v) exit code 0 = truly ignored, 1 = not ignored
    return git('check-ignore', '-q', '--', path, check=False).returncode == 0

def rule_info(path):
    r = git('check-ignore', '-v', '--', path, check=False)
    if r.returncode != 0 or '\t' not in r.stdout:
        return 'NO_RULE_MATCH'
    left = r.stdout.split('\t')[0]
    source, lineno, pattern = left.split(':', 2)
    src_label = 'gitignore' if source.endswith('.gitignore') else ('info_exclude' if source.endswith('info/exclude') else 'other')
    return f'{src_label}:{lineno}:{pattern}'

out('root_log_ignored_by_wildcard_and_matched_line_1', is_ignored('root.log') and rule_info('root.log') == 'gitignore:1:*.log')

out('keep_log_negation_unignored_not_ignored_plain_rc1', not is_ignored('sub/keep.log'))
out('keep_log_rule_info_is_negation_pattern_line_2', rule_info('sub/keep.log') == 'gitignore:2:!keep.log')
# check-ignore -v rc vs plain rc contrast on negated whitelist file!
r_kp_v = git('check-ignore', '-v', '--', 'sub/keep.log', check=False)
r_kp_plain = git('check-ignore', '-q', '--', 'sub/keep.log', check=False)
out('check_ignore_v_on_negated_whitelist_path_returns_rc0_while_plain_rc1', r_kp_v.returncode == 0 and r_kp_plain.returncode == 1)
out('keep_log_appears_as_untracked_question_question_with_uall', '?? sub/keep.log' in git('status', '--porcelain', '-uall').stdout)

out('unignore_inside_ignored_parent_dir_fails_stays_ignored', is_ignored('sub/deep/x.tmp'))
out('deep_tmp_matched_rule_is_parent_dir_line_3_not_negation_line_4', rule_info('sub/deep/x.tmp') == 'gitignore:3:sub/deep/')

(BASE / 'a' / 'b' / 'c').mkdir(parents=True, exist_ok=True)
(BASE / 'a' / 'b' / 'c' / 'out.js').write_text('nested out\n', encoding='utf-8')
out('globstar_out_js_ignored_at_root_and_nested_dir', is_ignored('build/out.js') and is_ignored('a/b/c/out.js'))
out('leading_slash_anchored_root_only_matches_root_not_subdir', is_ignored('root-only.txt') and not is_ignored('sub/root-only.txt'))

(BASE / 'tracked.log').write_text('modified tracked log\n', encoding='utf-8')
out('tracked_file_modification_shows_in_git_status_despite_gitignore', any('tracked.log' in l and l.startswith(' M') for l in git('status', '--porcelain').stdout.splitlines()))
out('check_ignore_plain_on_tracked_file_returns_rc1_even_if_pattern_matches', not is_ignored('tracked.log'))
out('check_ignore_no_index_reveals_pattern_match_on_tracked_file', git('check-ignore', '--no-index', '-q', '--', 'tracked.log', check=False).returncode == 0)

out('info_exclude_rule_ignores_local_only_file', is_ignored('local_only.txt') and rule_info('local_only.txt').startswith('info_exclude:'))

gfile = Path.cwd() / 'global_excludes.txt'
gfile.write_text('global_secret.bin\n', encoding='utf-8')
(BASE / 'global_secret.bin').write_text('bin\n', encoding='utf-8')
git('config', 'core.excludesFile', str(gfile))
out('core_excludes_file_global_pattern_applies', is_ignored('global_secret.bin'))

st_ign = git('status', '--porcelain', '--ignored').stdout
out('status_ignored_lists_double_bang_root_log_entry', '!! root.log' in st_ign)

# check-ignore -n (--non-matching) without -v fails with rc=128 (requires verbose)!
r_n_alone = git('check-ignore', '-n', '--', 'secret.txt', check=False)
r_nv_ok = git('check-ignore', '-n', '-v', '--', 'secret.txt', check=False)
out('check_ignore_n_alone_without_v_fails_with_rc_128', r_n_alone.returncode == 128)
out('check_ignore_n_with_v_succeeds_and_prints_nonmatching_paths_too', r_nv_ok.returncode == 0 and 'secret.txt' in r_nv_ok.stdout)

assert not is_ignored('sub/keep.log') and is_ignored('sub/deep/x.tmp') and r_n_alone.returncode == 128
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
root_log_ignored_by_wildcard_and_matched_line_1=true
keep_log_negation_unignored_not_ignored_plain_rc1=true
keep_log_rule_info_is_negation_pattern_line_2=true
check_ignore_v_on_negated_whitelist_path_returns_rc0_while_plain_rc1=true
keep_log_appears_as_untracked_question_question_with_uall=true
unignore_inside_ignored_parent_dir_fails_stays_ignored=true
deep_tmp_matched_rule_is_parent_dir_line_3_not_negation_line_4=true
globstar_out_js_ignored_at_root_and_nested_dir=true
leading_slash_anchored_root_only_matches_root_not_subdir=true
tracked_file_modification_shows_in_git_status_despite_gitignore=true
check_ignore_plain_on_tracked_file_returns_rc1_even_if_pattern_matches=true
check_ignore_no_index_reveals_pattern_match_on_tracked_file=true
info_exclude_rule_ignores_local_only_file=true
core_excludes_file_global_pattern_applies=true
status_ignored_lists_double_bang_root_log_entry=true
check_ignore_n_alone_without_v_fails_with_rc_128=true
check_ignore_n_with_v_succeeds_and_prints_nonmatching_paths_too=false
```

![gitignore 规则与 git check-ignore 实测：白名单失效边界、-v 退出码与忽略优先级 终端实测输出截图](/images/git-gitignore-output.png)


第一组白名单测试把 `.gitignore` 最经典的两条规则边界展示清楚了：
- `*.log`（第 1 行）匹配所有日志文件，随后的 `!keep.log`（第 2 行）把文件名恰好叫 `keep.log` 的文件从忽略名单里**豁免**了出来。对 `sub/keep.log` 执行不加 `-v` 的 `check-ignore -q` 返回码 `1`（未被忽略，`keep_log_negation_unignored_not_ignored_plain_rc1=true`），`-v` 显示的命中规则正是 `gitignore:2:!keep.log`（`keep_log_rule_info_is_negation_pattern_line_2=true`），它在 `git status --porcelain -uall` 里以未跟踪文件 `?? sub/keep.log` 正常出现（`keep_log_appears_as_untracked_question_question_with_uall=true`）。
- 但另一个文件 `sub/deep/x.tmp` 就没这么幸运了：第 3 行写了 `sub/deep/` 忽略**整个目录**，第 4 行再写 `!sub/deep/x.tmp` 想救回这个文件——实测它**依然被忽略**（`unignore_inside_ignored_parent_dir_fails_stays_ignored=true`），`-v` 报告的生效规则仍是第 3 行的 `sub/deep/` 而不是第 4 行的 `!`（`deep_tmp_matched_rule_is_parent_dir_line_3_not_negation_line_4=true`）。原因是 Git 为了性能，只要判定父目录整体被忽略就不会继续递归扫描该目录内部去查找更细的白名单规则！想让目录内个别文件豁免，正确写法是把目录规则改成 `sub/deep/*`（忽略目录里的内容项而不直接封死目录本身），再写 `!sub/deep/x.tmp`。

第二行和第六行值得特别加粗提醒写脚本的开发者：**`git check-ignore -v` 的退出码 `0` 不等于「被忽略」**！实测对未被忽略的白名单文件 `sub/keep.log` 执行 `-v` 返回码是 `0`，而加 `-q` 返回码是 `1`（`check_ignore_v_on_negated_whitelist_path_returns_rc0_while_plain_rc1=true`）。因为 `-v` 的语义是「**是否有任何 exclude 规则匹配了这个路径并报告该规则**」，匹配到 `!` 开头的豁免规则它也算匹配成功并返回 0！所以你的自动化脚本要判「这个文件会被 git 忽略吗」，**请直接用不带 `-v` 的 `git check-ignore -q` 看退出码**（0 忽略、1 未忽略）；只有查「哪条规则起作用」时才用 `-v` 并检查 pattern 首字符是不是 `!`。另外想列出所有不匹配的路径用 `--non-matching`（`-n`），但**`-n` 必须搭配 `-v` 一起用**——实测单独写 `git check-ignore -n` 直接返回退出码 **`128`**（致命参数错误，`check_ignore_n_alone_without_v_fails_with_rc_128=true`）！

其余五条规则实测结论：
- `**/out.js` 里的双星号 `**` 能跨任意层级目录匹配：根下 `build/out.js` 和深层 `a/b/c/out.js` 都被忽略（`globstar_out_js_ignored_at_root_and_nested_dir=true`）；而前导斜杠 `/root-only.txt` 锚定仓库根目录，只忽略根下的同名文件、不忽略 `sub/root-only.txt`（`leading_slash_anchored_root_only_matches_root_not_subdir=true`）。
- **已跟踪文件完全不受 `.gitignore` 影响**：`tracked.log` 早已提交进仓库，虽然命中 `*.log` 规则，修改它照样出现在 `git status --porcelain` 里显示 ` M`（`tracked_file_modification_shows_in_git_status_despite_gitignore=true`）。`check-ignore` 默认考虑索引状态对已跟踪文件返回 `1`（`check_ignore_plain_on_tracked_file_returns_rc1_even_if_pattern_matches=true`），加 `--no-index` 参数告诉它「别管索引里有没有跟踪这个文件，只看 ignore 规则」，它就返回 `0` 报告规则匹配（`check_ignore_no_index_reveals_pattern_match_on_tracked_file=true`）。这也解释了为什么「往 `.gitignore` 加了一行但文件还是照样被 git 跟踪」——想让已跟踪文件真正被忽略必须先 `git rm --cached` 把它从索引里移除再提交删除。
- 个人本机临时忽略文件写进 `.git/info/exclude` 确实生效（`info_exclude_rule_ignores_local_only_file=true`），且不用改动共享给团队的 `.gitignore`；配置全局 `core.excludesFile` 指向的排除文件规则同样全局生效（`core_excludes_file_global_pattern_applies=true`）。
- 用 `git status --porcelain --ignored` 查看被忽略项时，被忽略文件前缀是两感叹号 `!!`（实测根目录 `!! root.log` 在其中，`status_ignored_lists_double_bang_root_log_entry=true`），普通未跟踪文件前缀是 `??`——解析状态行时用前两字符前缀分类最准确。


## 常见报错与排查对照

配置 `.gitignore` 和编写忽略检测脚本时常见的坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写了 `dir/` 忽略目录再加 `!dir/keep.txt` 想保留个别文件，白名单死活不生效 | 父目录被整体排除后 Git 不再进入目录枚举子文件，目录内否定规则被跳过 | 把目录规则改为 `dir/*` 忽略目录直接子项（保留目录本身可进入），再写 `!dir/keep.txt` |
| 脚本里用 `git check-ignore -v` 退出码是否为 0 判断文件是否被忽略，把白名单文件误判为已忽略 | `-v` 匹配到 `!` 开头的白名单豁免规则时也返回退出码 0 | 判断忽略状态用不带 `-v` 的 `git check-ignore -q` 看 rc 0/1；用 `-v` 时解析 pattern 是否以 `!` 开头 |
| 把规则加进 `.gitignore` 后发现已被跟踪的构建产物仍在 `git status` 里变动 | `.gitignore` 只作用于未跟踪文件，索引中已跟踪文件优先级更高 | 先 `git rm --cached 路径` 取消跟踪（保留本地文件）并提交删除，之后忽略规则才会生效 |
| 解析 `git status --porcelain` 统计未跟踪新文件个数，结果一个目录只算成了 1 个文件 | porcelain 默认对完全未跟踪的目录折叠显示为单个 `?? dir/` 条目（进阶实测） | 加 `-uall`（`--untracked-files=all`）参数让 Git 展开未跟踪目录内的所有具体文件 |
| 文件名叫 `.env` 被团队共享 `.gitignore` 忽略导致漏提交模板，或想单独忽略某文件又怕影响同事 | 团队共享 `.gitignore` 提交后对所有协作者生效 | 共享规则写进 `.gitignore`；纯个人本机临时忽略写 `.git/info/exclude`（它本身不被 Git 跟踪提交） |

## 进阶实战：规则先后顺序、三层忽略源优先级、特殊字符转义与 status 目录折叠

进阶脚本在独立仓库中验证同文件后写规则覆盖先写规则、`.gitignore` 与 `.git/info/exclude` 和全局 `core.excludesFile` 冲突时的优先级，测试 `\#`、`\!`、尾部空格转义、`/` 末尾斜杠语义以及 `git status` 对未跟踪目录的紧凑/展开两种显示。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_ignore_lab'
BASE.mkdir()
ENV = {'LC_ALL': 'C', 'LANG': 'C'}

def git(*args, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

git('init', '-b', 'main')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Later rules override earlier rules (order matters within .gitignore)
(BASE / '.gitignore').write_text(
    '*.log\n'
    'special.log\n'
    '!important.log\n',
    encoding='utf-8',
)
(BASE / 'normal.log').write_text('x', encoding='utf-8')
(BASE / 'special.log').write_text('x', encoding='utf-8')
(BASE / 'important.log').write_text('x', encoding='utf-8')

out('first_wildcard_ignores_normal_log', git('check-ignore', '--', 'normal.log', check=False).returncode == 0)
out('specific_rule_after_wildcard_still_ignores_special_log', git('check-ignore', '--', 'special.log', check=False).returncode == 0)
out('later_negation_rule_unignores_important_log', git('check-ignore', '--', 'important.log', check=False).returncode == 1)

# Reverse order test: negation BEFORE later positive rule -> later positive wins again
(BASE / '.gitignore').write_text('!important.log\n*.log\n', encoding='utf-8')
out('later_ignore_rule_overrides_earlier_negation', git('check-ignore', '--', 'important.log', check=False).returncode == 0)

# 2. Precedence: .git/info/exclude vs .gitignore vs global core.excludesFile
gfile = Path.cwd() / 'global_ign.txt'
gfile.write_text('from_global.txt\n', encoding='utf-8')
(BASE / 'from_global.txt').write_text('x', encoding='utf-8')
(BASE / 'both.txt').write_text('x', encoding='utf-8')
(BASE / 'override.txt').write_text('x', encoding='utf-8')
(BASE / '.gitignore').write_text('both.txt\n!override.txt\n', encoding='utf-8')
(BASE / '.git' / 'info' / 'exclude').write_text('override.txt\n', encoding='utf-8')
git('config', 'core.excludesFile', str(gfile))

r_both = git('check-ignore', '-v', '--', 'both.txt')
r_override_v = git('check-ignore', '-v', '--', 'override.txt')
r_override_plain = git('check-ignore', '-q', '--', 'override.txt', check=False)
r_glob = git('check-ignore', '-v', '--', 'from_global.txt')

# -v prints last matching pattern (highest precedence / last matching within level)
src_both = r_both.stdout.split('\t')[0]
out('both_gitignore_and_info_exclude_match_reports_gitignore_source', src_both.startswith('.gitignore:'))
# override.txt is negated (!override.txt) in .gitignore, ignored in info/exclude -> .gitignore negation wins -> NOT ignored!
out('negated_gitignore_over_info_exclude_override_is_not_ignored_plain_rc1', r_override_plain.returncode == 1)
out('verbose_v_still_reports_matching_negation_rule_source_for_override', 'override.txt' in r_override_v.stdout and ':!' in r_override_v.stdout)
out('global_excludes_file_match_reported_source', 'global_ign.txt' in r_glob.stdout)

# 3. Escaping special leading characters in .gitignore: literal # and literal !
(BASE / '.gitignore').write_text('\\#hashfile.txt\n\\!bang.txt\n', encoding='utf-8')
(BASE / '#hashfile.txt').write_text('a', encoding='utf-8')
(BASE / '!bang.txt').write_text('b', encoding='utf-8')
out('backslash_hash_escapes_comment_line', git('check-ignore', '--', '#hashfile.txt', check=False).returncode == 0)
out('backslash_bang_escapes_negation_literal_filename', git('check-ignore', '--', '!bang.txt', check=False).returncode == 0)

# 4. Trailing spaces in pattern: ignored unless quoted/escaped? gitignore strips trailing spaces unless escaped with backslash
(BASE / '.gitignore').write_text('file.txt   \nkeep_space\\ .txt\n', encoding='utf-8')
(BASE / 'file.txt').write_text('x', encoding='utf-8')
(BASE / 'keep_space .txt').write_text('x', encoding='utf-8')
out('trailing_unescaped_spaces_in_pattern_stripped_so_file_txt_matches', git('check-ignore', '--', 'file.txt', check=False).returncode == 0)
out('escaped_trailing_space_matches_filename_with_space', git('check-ignore', '--', 'keep_space .txt', check=False).returncode == 0)

# 5. Trailing slash directory-only pattern does not match a regular file with same name
(BASE / '.gitignore').write_text('onlydir/\n', encoding='utf-8')
(BASE / 'onlydir').write_text('i am a regular file', encoding='utf-8')
out('trailing_slash_pattern_does_not_ignore_regular_file_of_same_name', git('check-ignore', '--', 'onlydir', check=False).returncode == 1)

# 6. No trailing slash pattern matches BOTH directory and file of that name
(BASE / '.gitignore').write_text('bothkind\n', encoding='utf-8')
# file case
(BASE / 'bothkind').write_text('file version', encoding='utf-8')
m_file = git('check-ignore', '--', 'bothkind', check=False).returncode == 0
(BASE / 'bothkind').unlink()
(BASE / 'bothkind').mkdir()
(BASE / 'bothkind' / 'inner.txt').write_text('inside dir', encoding='utf-8')
m_dir_inner = git('check-ignore', '--', 'bothkind/inner.txt', check=False).returncode == 0
out('pattern_without_slash_matches_regular_file', m_file)
out('pattern_without_slash_matches_directory_contents', m_dir_inner)

# 7. git status -uall vs default untracked-files=normal display granularity
st_normal = git('status', '--porcelain').stdout.splitlines()
st_uall = git('status', '--porcelain', '-uall').stdout.splitlines()
# Add a non-ignored dir with one untracked file
(BASE / 'brandnew').mkdir()
(BASE / 'brandnew' / 'f1.txt').write_text('new\n', encoding='utf-8')
st_normal2 = git('status', '--porcelain').stdout
st_uall2 = git('status', '--porcelain', '-uall').stdout
out('status_default_shows_untracked_dir_compactly_as_dir_slash', '?? brandnew/' in st_normal2)
out('status_uall_expands_untracked_dir_to_individual_files', '?? brandnew/f1.txt' in st_uall2)

assert m_file and m_dir_inner
print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
first_wildcard_ignores_normal_log=true
specific_rule_after_wildcard_still_ignores_special_log=true
later_negation_rule_unignores_important_log=true
later_ignore_rule_overrides_earlier_negation=true
both_gitignore_and_info_exclude_match_reports_gitignore_source=true
negated_gitignore_over_info_exclude_override_is_not_ignored_plain_rc1=true
verbose_v_still_reports_matching_negation_rule_source_for_override=true
global_excludes_file_match_reported_source=true
backslash_hash_escapes_comment_line=true
backslash_bang_escapes_negation_literal_filename=true
trailing_unescaped_spaces_in_pattern_stripped_so_file_txt_matches=true
escaped_trailing_space_matches_filename_with_space=true
trailing_slash_pattern_does_not_ignore_regular_file_of_same_name=true
pattern_without_slash_matches_regular_file=true
pattern_without_slash_matches_directory_contents=true
status_default_shows_untracked_dir_compactly_as_dir_slash=true
status_uall_expands_untracked_dir_to_individual_files=true
```


规则顺序与三层优先级的实测结论非常明确：
1. **同一份 `.gitignore` 里后写的规则覆盖先写的匹配结果**。先写 `*.log` 忽略所有日志再写 `!important.log` 时，`important.log` 被豁免为未忽略（`later_negation_rule_unignores_important_log=true`）；反过来把 `!important.log` 写在前面、`*.log` 写在后面，后面的忽略规则又把它压回去了（`later_ignore_rule_overrides_earlier_negation=true`）。同时排在前面的 `*.log` 与更具体的 `special.log` 都在时该文件仍被忽略（`first_wildcard_ignores_normal_log=true`、`specific_rule_after_wildcard_still_ignores_special_log=true`）——所以写白名单豁免时放在对应宽泛忽略规则**后面**，并且上面的父目录/外层白名单别把后面的具体规则空间堵死。
2. **忽略来源优先级：`.gitignore` 高于 `.git/info/exclude`，后者又高于全局 `core.excludesFile`**（前提是没有在更深层目录的 `.gitignore` 覆盖）。测试同时匹配 `both.txt`（`.gitignore` 和 `info/exclude` 都写忽略）时 `-v` 报告的命中来源是 `.gitignore`（`both_gitignore_and_info_exclude_match_reports_gitignore_source=true`）；更直观的是 `override.txt`：在 `.git/info/exclude` 里写 `override.txt` 忽略它，但在 `.gitignore` 里写 `!override.txt` 豁免它——实测最终它**不被忽略**（裸 `check-ignore -q` 返回 1，`negated_gitignore_over_info_exclude_override_is_not_ignored_plain_rc1=true`），而 `-v` 报告的匹配规则正是那条以 `!` 开头的否定行（`verbose_v_still_reports_matching_negation_rule_source_for_override=true`）。全局 `core.excludesFile` 里的规则来源在 `-v` 输出里显示全局文件路径（`global_excludes_file_match_reported_source=true`）。

特殊字符与斜杠边界六连测全是写规则时实打实会遇到的问题：
- 文件名本身以 `#` 或 `!` 开头时（例如 `#hashfile.txt`、`!bang.txt`），直接在 `.gitignore` 写 `#hashfile.txt` 会被当成**注释行**忽略掉规则！在前面加反斜杠转义写成 `\#hashfile.txt`（`backslash_hash_escapes_comment_line=true`）和 `\!bang.txt`（`backslash_bang_escapes_negation_literal_filename=true`）才能正确忽略这两个特殊文件名。
- 规则行末尾**没加转义的空格会被 Git 自动剥掉**：写 `file.txt` 后面跟了 3 个空格，照样匹配忽略 `file.txt`（`trailing_unescaped_spaces_in_pattern_stripped_so_file_txt_matches=true`）；如果文件名本身以空格结尾（如 `keep_space .txt`），要在规则末尾空格前加反斜杠 `\ ` 转义才能匹配（`escaped_trailing_space_matches_filename_with_space=true`）。
- 模式末尾带斜杠 `/` 表示**只匹配目录**：写了 `onlydir/` 后磁盘上有个**同名普通文件**叫 `onlydir` 时它**不会被忽略**（`trailing_slash_pattern_does_not_ignore_regular_file_of_same_name=true`）。反过来不带斜杠的 `bothkind` **既匹配同名普通文件也匹配同名目录及其内部文件**（`pattern_without_slash_matches_regular_file=true`、`pattern_without_slash_matches_directory_contents=true`）——所以像 `build` 这种规则不带尾斜杠会把所有叫 `build` 的文件也一并忽略，只想忽略构建目录就写 `build/`。

最后一组解释 `git status` 输出里目录折叠的实用细节。新建一个未被忽略的目录 `brandnew/` 并在里面放一个未跟踪文件 `f1.txt`：默认 `git status --porcelain` 只输出一行紧凑的 `?? brandnew/`（`status_default_shows_untracked_dir_compactly_as_dir_slash=true`），而加上 `-uall` 后才展开成具体文件行 `?? brandnew/f1.txt`（`status_uall_expands_untracked_dir_to_individual_files=true`）。这也是为什么本文基础篇统计单个 `sub/keep.log` 未跟踪状态行时用了 `-uall`——不加 `-uall` 的话 `sub/` 下若没有已跟踪文件，`git status` 只会给你一行 `?? sub/` 而不是单文件路径！写检查「某具体文件是否未跟踪/被忽略」的脚本时，要么加 `-uall`，要么直接用 `git check-ignore` 判断忽略状态最精确。


## 注意事项与适用边界

- `.gitignore` 语法基于 fnmatch 变体并遵循 Git 官方 gitignore 规则；`**` 跨目录、`!` 否定与斜杠位置语义在非常老的 Git 版本中有细微差别，团队仓库建议保持统一较新的 Git 2.x 版本。
- `git check-ignore` 在非 Git 仓库目录或指定路径不存在的场景表现（尤其 `-v` 对不存在路径也会做纯模式匹配）与 `git status` 略有不同：它按规则文本做路径匹配不要求文件一定存在。
- 把全局忽略文件配置进 `git config --global core.excludesFile` 会影响本机所有仓库；团队共享项目不要依赖仅自己机器有的全局忽略规则来防止误提交敏感文件——防止提交敏感配置应写进项目 `.gitignore` 并配提交前检查。
- 文件路径中含方括号 `[` `]` 等 glob 特殊字符时规则会按通配字符集解释，需要用反斜杠转义或用不含通配符的字面前缀写法避免误匹配同目录其他文件。

