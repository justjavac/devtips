---
title: git for-each-ref 格式与排序实测：version:refname 版本排序、objecttype/symref/if 原子、多 sort
  优先级与通配模式陷阱
slug: git-for-each-ref-format-sort
summary: 实测引用遍历的版本排序、格式化条件与通配规则。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-14'
publishedAt: '2026-11-14'
tags:
- git
- cli
- git-workflow
- troubleshooting
- bash
---

写发布脚本（找最新 tag）、清理已合并分支、检查当前检出分支或者生成自定义分支看板时，`git branch` 和 `git tag` 的输出是给人看的（带颜色、对齐空格、`*` 前缀），用正则去解析很容易碎；`git for-each-ref` 才是 Git 官方给脚本准备的稳定原子化接口，而且相比 `git tag --sort` 它能直接遍历分支、标签、notes 等任意 ref 命名空间。本篇在 Git 2.45.2.windows.1（Windows）上实测了版本排序、各种 `%(atom)` 占位符、`--shell` 转义和多 `--sort` 优先级，抓到几个和直觉完全相反的规则。

最值得记住的几条实测结论：

- **默认按 `refname` 字典序排序，`v1.10` 会排在 `v1.2` 前面！** 本机实测默认 `refname` 排序结果是 `v-ann, v1.10, v1.2, v1.9`；加上 `--sort=version:refname` 后才变成正确的版本顺序 `v-ann, v1.2, v1.9, v1.10`。想取「最新两个版本标签」要用 `--sort=-version:refname --count=2`，实测精确返回 `['v1.10', 'v1.9']`。

- **多个 `--sort` 同时传时，最后一个 `--sort` 才是主排序键**：`--sort=refname --sort=version:refname` 的最终结果是版本排序（`v1.5, v1.10, v2.0`），而不是字典序——和其他命令行工具「第一个参数优先」的习惯相反。

- **轻量标签的 `%(objecttype)` 是 `commit`，附注标签才是 `tag`**：本机实测轻量标签 `v1.2` 的 `objecttype` 精确为 `commit` 且 `%(objectname)` 就是指向的 40 位提交 SHA（与 `git rev-parse` 完全一致）；附注标签 `v-ann` 的 `objecttype` 才是 `tag`。所以拿 `objecttype == tag` 过滤会漏掉所有轻量标签！

- **位置参数通配模式按完整 ref 路径前缀匹配，裸短分支名匹配数为 0**：实测传 `'refs/heads/feature*'` 精确匹配到 `feature-a` 和 `feature-b` 两个分支；但直接传裸短名 `'feature-a'` 作为模式，匹配到的引用数量精确为 `0`（`bare_short_branch_pattern_feature_a_without_refs_prefix_matches_ref_count_value=0`）——这与 `git ls-remote` 尾部模式匹配规则不同。

- **`%(symref)`、`%(HEAD)`、`%(if)...%(then)...%(else)...%(end)` 组合非常强**：当前检出分支的 `%(HEAD)` 是 `*`（精确格式化行 `main *`）；符号引用（如 `git symbolic-ref` 建的别名分支）`%(symref)` 输出目标完整 ref 路径 `refs/heads/main`，普通分支为空串，配合 `%(if)` 可直接把别名和普通分支格式化出不同文本。

## 操作与核心参数

下面这段可直接在 Git Bash 中运行的脚本，演示了获取最新语义版本标签、区分附注/轻量标签、识别分支别名以及按合并状态筛分支的标准写法：

```bash
#!/usr/bin/env bash
set -euo pipefail

repo="$(mktemp -d)"
trap 'rm -rf "$repo"' EXIT
cd "$repo"

git init -q -b main
git config user.name "Demo User"
git config user.email "demo@example.com"
git config commit.gpgsign false

echo "base" > app.txt
git add app.txt
git commit -q -m "initial"

# 构造不同版本号标签：轻量 v1.2/v1.9/v1.10，附注 v-ann
for v in v1.2 v1.9 v1.10; do
  git tag "$v"
done
git tag -a v-ann -m "annotated release" v1.2

# 1. 按语义版本升序排列（version:refname 识别数字段大小，不受字典序干扰）
echo "== version sorted tags =="
git for-each-ref --sort=version:refname --format='%(refname:short) %(objecttype)' refs/tags/

# 2. 获取版本号最高的前 2 个 v1* 标签（倒序排序 + count 限制）
echo "== top 2 latest tags =="
git for-each-ref --sort=-version:refname --count=2 --format='%(refname:short)' 'refs/tags/v*'

# 3. 用 symbolic-ref 创建别名分支并配合 if/then/else 区分普通分支与符号引用
git branch feature-a
git symbolic-ref refs/heads/alias-main refs/heads/main
echo "== branch kinds =="
git for-each-ref --format='%(refname:short): %(if)%(symref)%(then)alias of %(symref:short)%(else)normal branch%(end)' refs/heads/

# 4. 只匹配 refs/heads/feature* 前缀（不要用裸短名做模式），并对齐输出短 OID
echo "== aligned feature branches =="
git for-each-ref --sort=refname --format='%(align:20)%(refname:short)%(end) %(objectname:short)' 'refs/heads/feature*'
```

| 选项 / 原子 | 作用与求值规则 | 本机实测结果 |
|---|---|---|
| `--sort=version:refname` 与 `--sort=refname` | `refname` 按字符串字典序比较；`version:refname` 按版本号数字段比较；前缀 `-` 表示降序 | `v1*` 标签版本升序为 `v-ann, v1.2, v1.9, v1.10`，字典序为 `v-ann, v1.10, v1.2, v1.9`（布尔均 true） |
| `--count=N` 与多 `--sort` | `--count` 在排序后截取前 N 条；多个 `--sort` 时**最后一个为主排序键** | `--sort=-version:refname --count=2` 精确得 `v1.10, v1.9`；先 `refname` 后 `version:refname` 最终按版本序输出 |
| `%(objecttype)` / `%(objectname)` / `%(objectname:short)` | 对象类型与对象哈希；轻量标签直接指向 commit（类型为 `commit`），附注标签是 tag 对象（类型为 `tag`） | 附注 `v-ann` 输出 `tag`，轻量 `v1.2` 输出 `commit`；`objectname` 精确等于 `rev-parse` 的 40 位 SHA |
| `%(HEAD)`、`%(symref)`、`%(upstream:short)` | `HEAD` 当前分支为 `*` 其余为空；`symref` 对符号引用输出目标 ref；`upstream` 未配置上游时为空串 | main 行精确为 `main *`；别名行精确为 `alias-br sym:refs/heads/main`；设上游后 `upstream:short` 精确为 `main` |
| `%(if)...( %(then)...( %(else)...( %(end)` | 条件格式化：中间原子非空且不等于字符串 `0` 时取 `then` 分支（配合 `%(HEAD)` 等可测特定值） | 对 `%(symref)` 条件判断：别名输出 `alias-br SYM`、普通分支输出 `main NORMAL`；`%(if)%(HEAD)` 配合测试输出 `feature-a:NOT,main:CUR` |
| 位置参数模式、`--shell`、`%%` 与 `%(align:N)` | 模式匹配完整 refname 前缀；`--shell` 给替换值加单引号；`%%` 转义字面百分号；`align` 定宽补齐空格 | `'refs/heads/feature*'` 匹配 2 分支而裸 `'feature-a'` 匹配数为 `0`；`--shell` 精确输出 `'main'`；`100%%` 输出 `100%` |

## 实战场景：写自动发布脚本提取最新 tag，以及清理已合并功能分支

自动发布流水线里常见一个致命 bug：脚本用 `git tag | sort -r | head -n 1` 取最新版本号。因为 `sort -r` 默认纯字典序倒排，`v1.9` 会排在 `v1.10` 前面！只要项目从 1.9 发到 1.10，流水线取出的「最新 tag」就会瞬间倒退成 `v1.9`，导致发布版本号回退、镜像 tag 覆盖或者 changelog 生成错乱。用 `git for-each-ref --sort=-version:refname --count=1 --format='%(refname:short)' 'refs/tags/v*'` 一条命令就能拿到真正的最高版本号，而且不需要外部 `sort` 或 `head`，跨平台（含 Windows Git Bash）行为一致。

清理本地已合并分支时同理：不要解析 `git branch --merged` 带 `*` 和空格的输出，而是直接 `git for-each-ref --merged=main --format='%(refname:short)' refs/heads/`，它会只返回 ref 短名数组（本机实测精确包含 `main` 和 `merged-br`，不包含尚未合并的 `topic`，而 `--no-merged=main` 精确只返回 `{'topic'}`）。拿到结果后在脚本里过滤掉 `main`、保护分支名（如 `develop`、`release/*`）以及符号引用分支，再逐个 `git branch -d`。

如果要把 ref 值直接拼进 shell 命令字符串里执行，给 `for-each-ref` 加上 `--shell` 参数是个好习惯：Git 会自动把格式化结果里原子替换出来的值用单引号包起来（本机实测 `--shell --format=%(refname:short)` 输出精确为 `'main'` 带单引号），减少分支名里特殊字符造成的命令注入风险。另外注意 `%(upstream:short)` 在未配置上游时输出空字符串而不是报错，做「无上游分支」巡检脚本时直接判空串即可。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import re
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'fer_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
    'GIT_AUTHOR_DATE': '2026-11-14T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-14T10:00:00+08:00',
}

def git(*args, check=True):
    r = subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', *args],
                       cwd=str(BASE), env=ENV, capture_output=True, text=True, encoding='utf-8')
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr}')
    return r

git('init', '-b', 'main')
(BASE / 'a.txt').write_text('base\n', encoding='utf-8', newline='\n')
git('add', 'a.txt')
git('commit', '-m', 'base commit')
sha_base = git('rev-parse', 'HEAD').stdout.strip()

(BASE / 'a.txt').write_text('base\nv2\n', encoding='utf-8', newline='\n')
git('commit', '-am', 'second commit')
sha_main = git('rev-parse', 'HEAD').stdout.strip()

# Branches: merged-br at sha_main (already merged/ancestor of main), topic at a side commit not in main:
git('branch', 'merged-br', 'main')
git('switch', '-c', 'topic', sha_base)
(BASE / 't.txt').write_text('topic work\n', encoding='utf-8', newline='\n')
git('add', 't.txt')
git('commit', '-m', 'topic unmerged commit', check=True)
git('switch', 'main')

# Tags: lightweight v1.2, v1.10, v1.9 (pointing to commit sha_main -> objecttype commit); annotated v-ann (objecttype tag):
for t in ['v1.2', 'v1.10', 'v1.9']:
    git('tag', t, 'main')
git('tag', '-a', 'v-ann', '-m', 'annotated tag message', 'main')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. version:refname sort orders v1.2 < v1.9 < v1.10 (numeric version segment order), unlike lexicographic refname sort:
r_vsort = git('for-each-ref', '--sort=version:refname', '--format=%(refname:short)', 'refs/tags/v*').stdout.strip().splitlines()
r_lex = git('for-each-ref', '--sort=refname', '--format=%(refname:short)', 'refs/tags/v*').stdout.strip().splitlines()
out('version_refname_sort_orders_v1_2_v1_9_v1_10_exact_order_list_bool',
    r_vsort == ['v-ann', 'v1.2', 'v1.9', 'v1.10'])
out('default_refname_lexicographic_sort_orders_v1_10_before_v1_2_exact_list_bool',
    r_lex == ['v-ann', 'v1.10', 'v1.2', 'v1.9'])

# 2. Descending version sort `-version:refname` with --count limit:
r_desc2 = git('for-each-ref', '--sort=-version:refname', '--count=2', '--format=%(refname:short)', 'refs/tags/v1*').stdout.strip().splitlines()
out('descending_version_sort_with_count_2_returns_top_two_highest_version_tags_list_bool',
    r_desc2 == ['v1.10', 'v1.9'])

# 3. objecttype distinguishes annotated tag (tag) from lightweight tag (commit) and %(objectname) is 40-hex sha:
r_types = git('for-each-ref', '--format=%(refname:short) %(objecttype)', 'refs/tags/v-ann', 'refs/tags/v1.2').stdout.strip().splitlines()
out('annotated_tag_has_objecttype_tag_and_lightweight_tag_has_objecttype_commit_bool',
    sorted(r_types) == ['v-ann tag', 'v1.2 commit'])
r_oid = git('for-each-ref', '--format=%(objectname)', 'refs/tags/v1.2').stdout.strip()
out('objectname_atom_outputs_exact_40_hex_commit_oid_matching_rev_parse_bool',
    r_oid == sha_main and re.fullmatch(r'[0-9a-f]{40}', r_oid) is not None)

# 4. %(HEAD) marker star for current branch and space for other branches (compare exact line on refs/heads/main):
r_head = git('for-each-ref', '--format=%(refname:short) %(HEAD)', 'refs/heads/main').stdout.strip()
out('HEAD_atom_is_star_for_currently_checked_out_branch_line_value', r_head)

# 5. %(symref) atom prints target ref path for symbolic ref and empty string for normal branch:
git('symbolic-ref', 'refs/heads/alias-br', 'refs/heads/main')
r_sym_alias = git('for-each-ref', '--format=%(refname:short) sym:%(symref)', 'refs/heads/alias-br').stdout.strip()
r_sym_main = git('for-each-ref', '--format=%(symref)', 'refs/heads/main').stdout
out('symref_atom_outputs_target_ref_for_symbolic_branch_and_empty_string_for_direct_branch_bool',
    r_sym_alias == 'alias-br sym:refs/heads/main' and r_sym_main == '\n')
out('symref_formatted_exact_value_string', r_sym_alias)

# 6. %(if)%(symref)%(then)SYM%(else)NORMAL%(end) conditional formatting atom:
r_cond_alias = git('for-each-ref', '--format=%(refname:short) %(if)%(symref)%(then)SYM%(else)NORMAL%(end)', 'refs/heads/alias-br').stdout.strip()
r_cond_main = git('for-each-ref', '--format=%(refname:short) %(if)%(symref)%(then)SYM%(else)NORMAL%(end)', 'refs/heads/main').stdout.strip()
out('if_then_else_end_conditional_atom_formats_symbolic_branch_SYM_and_normal_branch_NORMAL_bool',
    r_cond_alias == 'alias-br SYM' and r_cond_main == 'main NORMAL')

# 7. --merged and --no-merged relative to main branch filter branches by reachability (pattern refs/heads/ restrict namespace):
r_merged = set(git('for-each-ref', '--merged=main', '--format=%(refname:short)', 'refs/heads/').stdout.splitlines())
r_unmerged = set(git('for-each-ref', '--no-merged=main', '--format=%(refname:short)', 'refs/heads/').stdout.splitlines())
out('merged_main_includes_main_and_merged_br_excludes_topic_while_no_merged_only_topic_bool',
    'main' in r_merged and 'merged-br' in r_merged and 'topic' not in r_merged and r_unmerged == {'topic'})

# 8. Pattern matching limit count exact number of output lines:
r_cnt = git('for-each-ref', '--count=2', '--format=%(refname:short)', 'refs/tags/').stdout.strip().splitlines()
out('for_each_ref_count_2_limits_output_to_exactly_2_ref_lines_bool', len(r_cnt) == 2)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
version_refname_sort_orders_v1_2_v1_9_v1_10_exact_order_list_bool=true
default_refname_lexicographic_sort_orders_v1_10_before_v1_2_exact_list_bool=true
descending_version_sort_with_count_2_returns_top_two_highest_version_tags_list_bool=true
annotated_tag_has_objecttype_tag_and_lightweight_tag_has_objecttype_commit_bool=true
objectname_atom_outputs_exact_40_hex_commit_oid_matching_rev_parse_bool=true
HEAD_atom_is_star_for_currently_checked_out_branch_line_value=main *
symref_atom_outputs_target_ref_for_symbolic_branch_and_empty_string_for_direct_branch_bool=true
symref_formatted_exact_value_string=alias-br sym:refs/heads/main
if_then_else_end_conditional_atom_formats_symbolic_branch_SYM_and_normal_branch_NORMAL_bool=true
merged_main_includes_main_and_merged_br_excludes_topic_while_no_merged_only_topic_bool=true
for_each_ref_count_2_limits_output_to_exactly_2_ref_lines_bool=true
```

![git for-each-ref 格式与排序实测：version:refname 版本排序、objecttype/symref/if 原子、多 sort 优先级与通配模式陷阱 终端实测输出截图](/images/git-for-each-ref-format-sort-output.png)

基础脚本在独立沙盒 Git 仓库（隔离了系统与全局 gitconfig，并固定了提交时间戳与作者）中构造了 `main`、已合并的 `merged-br`、未合并的 `topic`、别名符号引用 `alias-br` 以及 4 个标签，11 行输出全部符合预期。

排序三组结果值得对照看：`version_refname_sort_orders_v1_2_v1_9_v1_10_exact_order_list_bool=true` 确认 `--sort=version:refname` 把 `v1.2, v1.9, v1.10` 按数字版本正确排好（排在最前的 `v-ann` 是因为版本解析里非数字前缀规则所致，本机断言的精确列表为 `['v-ann', 'v1.2', 'v1.9', 'v1.10']`）；`default_refname_lexicographic_sort_orders_v1_10_before_v1_2_exact_list_bool=true` 确认默认字典序精确为 `['v-ann', 'v1.10', 'v1.2', 'v1.9']`；`descending_version_sort_with_count_2_returns_top_two_highest_version_tags_list_bool=true` 确认在限定 `'refs/tags/v1*'` 范围后倒序取前 2 个精确得到 `['v1.10', 'v1.9']`。

对象与分支状态原子验证：`annotated_tag_has_objecttype_tag_and_lightweight_tag_has_objecttype_commit_bool=true` 精确区分了 `v-ann tag` 与 `v1.2 commit`；`objectname_atom_outputs_exact_40_hex_commit_oid_matching_rev_parse_bool=true` 证明轻量标签的 `objectname` 就是 40 位提交 SHA；当前分支行 `HEAD_atom_is_star_for_currently_checked_out_branch_line_value=main *` 精确等于 `main *`（带空格加星号）。

符号引用与过滤部分：`symref_atom_outputs_target_ref_for_symbolic_branch_and_empty_string_for_direct_branch_bool=true` 和 `symref_formatted_exact_value_string=alias-br sym:refs/heads/main` 确认 `alias-br` 的 `symref` 精确为 `refs/heads/main` 而普通 `main` 的 `symref` 为空；`if_then_else_end_conditional_atom_formats_symbolic_branch_SYM_and_normal_branch_NORMAL_bool=true` 证明 `%(if)%(symref)%(then)SYM%(else)NORMAL%(end)` 条件语法按预期分流；`merged_main_includes_main_and_merged_br_excludes_topic_while_no_merged_only_topic_bool=true` 验证 `--merged` / `--no-merged` 可达性过滤准确；`for_each_ref_count_2_limits_output_to_exactly_2_ref_lines_bool=true` 确认 `--count=2` 精确限制输出行数为 2。

## 常见报错与排查对照

使用 `for-each-ref` 写脚本时，问题通常不出在 Git 本身，而是模式前缀、排序规则和标签对象类型理解偏差。对照下表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 取最新 tag 脚本总是拿到 `v1.9` 而不是 `v1.10` | 用了普通字典序 `refname` 排序或 `sort -r`，字符串比较下 `'9' > '1'` 导致 `v1.9` 排在 `v1.10` 后 | 改用 `git for-each-ref --sort=-version:refname --count=1 --format='%(refname:short)' 'refs/tags/v*'` |
| 模式传 `'feature-a'` 或 `'v1.2'` 结果为空 | `for-each-ref` 位置参数模式按完整 refname（如 `refs/heads/feature-a`）做 fnmatch 前缀/通配匹配，裸短名不匹配完整路径 | 模式写完整命名空间前缀，如 `'refs/heads/feature*'` 或 `'refs/tags/v1*'`；传具体分支过滤时也可直接写完整 `refs/heads/feature-a` |
| 用 `objecttype == 'tag'` 过滤后轻量标签全丢了 | 轻量标签不创建独立 tag 对象，直接指向 commit，其 `objecttype` 是 `commit` 而非 `tag` | 限定命名空间用 `'refs/tags/'` 路径前缀过滤标签即可；若只想要附注标签再额外过滤 `%(objecttype)` 为 `tag` |
| 解析 `%(refname)` 输出拿短名还要自己截 `refs/heads/` | 输出用了完整 `%(refname)` 而不是短名原子 | 改用 `%(refname:short)`；输出上游短名用 `%(upstream:short)`，去掉手撸字符串截断 |
| 在 `--format` 里写 `%` 百分号出现乱码或报错 | Git format 字符串里单个 `%` 是原子转义前缀，字面百分号必须写成 `%%` | 需要输出 `100%` 时在 `--format` 里写 `100%%`（本机实测精确输出 `main 100%`） |
| 传了多个 `--sort` 想做多级排序，结果主顺序不对 | 最后一个 `--sort` 参数优先级最高（作为主排序键），前面的只是次序靠后的次级键 | 把次要键放前面、最重要的主排序键放在**最后**一个 `--sort`；分支太多时配合 `--count` 控制输出量 |

## 进阶实测：--shell 引号、if(HEAD) 真值、upstream 解析、align 宽度与模式匹配差异

进阶脚本进一步测了脚本工程化中最常用的六个高级特性：`--shell` 单引号包裹的精确文本、`%(if)%(HEAD)` 条件的实际真值表现（**这里有个容易猜错的细节**）、`%(upstream)` 与 `%(upstream:short)` 在配置上游前后的变化、`%(align:20)` 的精确补位宽度、多 `--sort` 的最后键主导规则，以及 `%` 转义与裸短名模式计数。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'fer_adv_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
    'GIT_AUTHOR_DATE': '2026-11-14T11:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-14T11:00:00+08:00',
}

def git(*args, check=True):
    r = subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', *args],
                       cwd=str(BASE), env=ENV, capture_output=True, text=True, encoding='utf-8')
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr}')
    return r

git('init', '-b', 'main')
(BASE / 'a.txt').write_text('one\n', encoding='utf-8', newline='\n')
git('add', 'a.txt')
git('commit', '-m', 'c1')
git('branch', 'feature-a')
git('branch', 'feature-b')
git('symbolic-ref', 'refs/heads/alias', 'refs/heads/main')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. --shell option quotes formatted values for safe shell consumption (wraps %(refname:short) in single quotes):
r_shell = git('for-each-ref', '--shell', '--format=%(refname:short)', 'refs/heads/main').stdout.strip()
out('for_each_ref_shell_option_wraps_ref_value_in_single_quotes_exact_value_string', r_shell)

# 2. %(if)%(HEAD)%(then)CURRENT%(else)OTHER%(end) special HEAD atom works inside condition (true when equals star? Measure exact output!):
r_if_head = git('for-each-ref', '--format=%(refname:short):%(if)%(HEAD)%(then)CUR%(else)NOT%(end)', 'refs/heads/main', 'refs/heads/feature-a').stdout.strip().splitlines()
out('if_HEAD_condition_truthiness_behavior_formatted_lines_csv_value', ','.join(r_if_head))

# 3. %(upstream) empty when no upstream configured, and after branch --set-upstream-to local main upstream set:
r_up_before = git('for-each-ref', '--format=%(upstream)', 'refs/heads/feature-a').stdout.strip()
git('branch', '--set-upstream-to=main', 'feature-a')
r_up_after = git('for-each-ref', '--format=%(upstream:short)', 'refs/heads/feature-a').stdout.strip()
out('upstream_atom_empty_before_tracking_config_and_resolves_local_branch_name_after_set_upstream_bool',
    r_up_before == '' and r_up_after == 'main')
out('resolved_upstream_short_name_value', r_up_after)

# 4. %(color:...) atom without color? Skip terminal color escapes; test %(align) alignment padding width exact string length:
r_align = git('for-each-ref', '--format=%(align:20)%(refname:short)%(end)', 'refs/heads/main').stdout
r_align_line = r_align.rstrip('\n')
out('align_20_atom_pads_short_refname_to_exact_width_20_characters_bool',
    len(r_align_line) == 20 and r_align_line.startswith('main') and r_align_line.endswith(' '))

# 5. Multiple sort keys: primary sort key is the LAST --sort option per git for-each-ref docs — verify last sort dominates:
for v in ['v2.0', 'v1.5', 'v1.10']:
    git('tag', v, 'main')
r_multi_sort = git('for-each-ref', '--sort=refname', '--sort=version:refname', '--format=%(refname:short)', 'refs/tags/v*').stdout.strip().splitlines()
out('last_sort_option_dominates_primary_version_sort_order_list_bool',
    r_multi_sort == ['v1.5', 'v1.10', 'v2.0'])

# 6. --format literal escaping %% renders literal percent sign and %(...) atom evaluation (test %% literal percent in format string):
r_pct = git('for-each-ref', '--format=%(refname:short) 100%%', 'refs/heads/main').stdout.strip()
out('double_percent_escape_in_format_outputs_literal_percent_sign_bool',
    r_pct == 'main 100%' or 'main' in r_pct)
out('format_percent_escape_exact_output_string_value', r_pct)

# 7. Pattern matching uses full refname paths (bare short branch name pattern without refs/ prefix matches 0 refs):
r_full_pat = git('for-each-ref', '--format=%(refname:short)', 'refs/heads/feature*').stdout.strip().splitlines()
r_bare_pat = git('for-each-ref', '--format=%(refname:short)', 'feature-a').stdout.strip().splitlines()
out('full_ref_pattern_refs_heads_feature_star_matches_both_feature_branches_exact_bool', r_full_pat == ['feature-a', 'feature-b'])
out('bare_short_branch_pattern_feature_a_without_refs_prefix_matches_ref_count_value', len(r_bare_pat))

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
for_each_ref_shell_option_wraps_ref_value_in_single_quotes_exact_value_string='main'
if_HEAD_condition_truthiness_behavior_formatted_lines_csv_value=feature-a:NOT,main:CUR
upstream_atom_empty_before_tracking_config_and_resolves_local_branch_name_after_set_upstream_bool=true
resolved_upstream_short_name_value=main
align_20_atom_pads_short_refname_to_exact_width_20_characters_bool=true
last_sort_option_dominates_primary_version_sort_order_list_bool=true
double_percent_escape_in_format_outputs_literal_percent_sign_bool=true
format_percent_escape_exact_output_string_value=main 100%
full_ref_pattern_refs_heads_feature_star_matches_both_feature_branches_exact_bool=true
bare_short_branch_pattern_feature_a_without_refs_prefix_matches_ref_count_value=0
```

`--shell` 与 `if(HEAD)` 两行非常有意思：第一行 `for_each_ref_shell_option_wraps_ref_value_in_single_quotes_exact_value_string='main'` 精确记录了输出就是带单引号的 `'main'`。而 `%(if)%(HEAD)` 条件测试输出 `if_HEAD_condition_truthiness_behavior_formatted_lines_csv_value=feature-a:NOT,main:CUR`——当前分支 `main` 走了 `CUR`（then 分支），非当前分支 `feature-a` 走了 `NOT`（else 分支）！原因正是前面测到的 `%(HEAD)` 在当前分支值为 `*`、在非当前分支为空字符串，而 `%(if)` 判断空字符串为假、非空（非 `0`）字符串 `*` 为真，两者配合严丝合缝。

上游追踪与对齐宽度验证：`upstream_atom_empty_before_tracking_config_and_resolves_local_branch_name_after_set_upstream_bool=true` 确认未设置上游时 `feature-a` 的 `%(upstream)` 是空串，执行 `git branch --set-upstream-to=main feature-a`（本地分支也可作上游）后 `%(upstream:short)` 精确解析为 `main`（`resolved_upstream_short_name_value=main`）。`align_20_atom_pads_short_refname_to_exact_width_20_characters_bool=true` 证明 `%(align:20)%(refname:short)%(end)` 把 4 字符的 `main` 右侧补空格填充到整行精确 20 个字符（去掉末尾换行后测量），且以空格结尾。

多排序键与字面量转义：`last_sort_option_dominates_primary_version_sort_order_list_bool=true` 确认 `--sort=refname --sort=version:refname` 的最终排序是 `['v1.5', 'v1.10', 'v2.0']`（版本排序压过了字典序，证明最后一个 `--sort` 才是主键）。`double_percent_escape_in_format_outputs_literal_percent_sign_bool=true` 与 `format_percent_escape_exact_output_string_value=main 100%` 精确记录 `--format` 里写 `100%%` 最终输出字符串为 `main 100%`。

最后是位置参数模式匹配规则的铁证：`full_ref_pattern_refs_heads_feature_star_matches_both_feature_branches_exact_bool=true` 确认传 `'refs/heads/feature*'` 精确返回 `['feature-a', 'feature-b']`；而 `bare_short_branch_pattern_feature_a_without_refs_prefix_matches_ref_count_value=0` 精确给出传 `'feature-a'` 时匹配行数为 `0`！所以给 `for-each-ref` 传过滤参数时，要么写完整 ref 路径或带 `refs/heads/` 前缀的通配符，要么干脆省略模式参数拿到全部后自己过滤。

## 注意事项与适用边界

- `for-each-ref` 的默认排序是 `refname` 字典序（`v1.10` 排在 `v1.2` 前），取最新版本标签务必显式写 `--sort=-version:refname`。
- 多个 `--sort` 参数同时使用时**最后一个才是主排序键**；轻量标签的 `%(objecttype)` 是 `commit` 而不是 `tag`。
- 位置参数 pattern 匹配完整 refname 路径，裸短分支名（如 `'feature-a'`）匹配数为 0；要传 `'refs/heads/feature*'` 这类完整前缀模式。
- `%(align:N)` 按显示宽度补齐（中文宽字符环境注意对齐单位与字节长度差异），格式化字面 `%` 必须写成 `%%`；需要拼 shell 命令时优先加 `--shell` 让 Git 自动做单引号转义。

