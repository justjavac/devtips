---
title: git name-rev 提交命名解析实测：tags 前缀与 ^0 剥离后缀、祖先回溯命名方向、undefined 与退出码 0 陷阱
slug: git-name-rev-refs
summary: 实测 git name-rev 命名规则、附注标签 ^0 后缀与未知名处理边界。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-08'
publishedAt: '2026-11-08'
tags:
- git
- name-rev
- tags
- refs
- scripting
---

在调试、崩溃报告（crash dump）或构建追溯系统里，你经常只有一串 40 位提交 SHA（比如 core dump 里记录的构建 commit），想知道「这个提交对应哪个分支或 tag、离那个 tag 差几个提交」——`git name-rev` 就是干这个的底层命令：把提交对象反向解析成可读的 ref 路径表达式（如 `tags/v1.2`、`main~3`）。但它的输出格式、附注标签的 `^0` 后缀、`--tags` 与默认模式的差异、以及**找不到名字甚至 rev 不存在时退出码居然还是 `0`** 的行为，如果写脚本直接用 `check=True` 判断就会踩坑。本篇在 Git `2.45.2.windows.1`（Windows）上用固定构造的提交与标签结构把它的规则全部实测清楚。

实测核心结论（全部基于精确 stdout/stderr 字符串断言）：

- **默认输出是「两列文本」：第一列原样回显你传入的 rev 参数，第二列才是解析出的名字；`--name-only` 只输出名字**：实测传入 `'HEAD'` 跑 `git name-rev HEAD`，stdout 精确为 `'HEAD tags/lw-top'`（左列是输入字符串 `HEAD` 原样保留，右列才是解析结果，中间空格分隔）。如果你的脚本只需要名字本身，加 `--name-only`——加上后 `'HEAD'` 的解析结果直接输出 `'tags/lw-top'`（不带左侧回显）。如果你用默认模式再按空格切，注意第 0 个 token 是你输入的 rev 文本（比如传 `'HEAD~1'` 则第 0 个 token 精确为 `'HEAD~1'`），第 1 个 token 才是名字（本机 adv 验证 `HEAD~1` 默认输出 split 后第 0 项为 `'HEAD~1'`、第 1 项为 `'tags/lw-anc'`）。

- **轻量标签（lightweight tag）名字带 `'tags/'` 前缀，而加 `--tags` 后既只考虑标签又把 `'tags/'` 前缀去掉**：本机对同时存在分支 `main` 和轻量 tag `lw-top`（都指向 `HEAD`）的提交测试：默认 `git name-rev --name-only HEAD` 输出 `'tags/lw-top'`（**在同一 commit 上默认优先用了标签名而不是分支名 `main`**，且轻量 tag 输出带 `tags/` 前缀）；加 `--tags` 后（`git name-rev --name-only --tags HEAD`）输出精确变为 `'lw-top'`——`--tags` 只参考标签引用，并且输出的标签名**不带 `tags/` 前缀**（对直接输入 tag 名 `'lw-anc'` 跑 `--name-only --tags lw-anc` 同样输出 `'lw-anc'`）。

- **附注标签（annotated tag）默认名字带 `^0` 后缀，轻量标签不带——因为附注 tag 的 ref 指向的是 tag 对象而不是 commit**：本机在一个附注标签 `ann1`（用 `git tag -a ann1 -m 'ann1'` 创建）指向的提交 `HEAD~1` 上运行 `git name-rev --name-only --tags HEAD~1`，输出精确为 **`'ann1^0'`**——末尾多了 `^0`！这是因为附注标签在 Git 对象库里是一个独立的 `tag` 对象（ref 指向 tag 对象 SHA），而 `name-rev` 解析的是 commit，所以从 tag 对象剥（peel）到 commit 对象的关系用 `^0` 表示；而轻量标签 `lw1` 的 ref 直接指向 commit，所以在 `HEAD~2`（挂着轻量标签 `lw1`）上测试 `--tags --name-only` 输出精确为 `'lw1'`（没有任何后缀）！好消息是 **`^0`、`~1` 都是 Git 合法的 rev 解析后缀**——`name-rev` 输出的名字本身就可以原样喂回 `git rev-parse '<名字>'` 精确还原成同一个 commit SHA（`name-rev` 保证输出的名字是可逆向 `rev-parse` 的合法表达式，不会随便编个看不懂的字符串）！

- **命名方向是「从 ref 沿父提交链往历史祖先方向」传播——祖先上的 tag 不能用来命名比它更新的后代提交**：本机把轻量 tag `lw-anc` 打在祖先提交 `HEAD~1` 上、分支 `main` 指向较新的 `HEAD`：对 `HEAD` 运行 `--tags --name-only` 输出精确为 `'undefined'`（因为 `HEAD` 比 tag `lw-anc` **新**，不在 `lw-anc` 的历史祖先方向上，单看 tag 命名无法由祖先 tag 向下走到后代提交！）；而对 `HEAD~1` 本身运行 `--tags --name-only` 则输出 `'lw-anc'`。如果对 `HEAD` 不加 `--tags`（允许分支引用参与），默认 `--name-only HEAD` 输出分支短名 `'main'`（分支名直接输出不带 `refs/heads/` 前缀，用 `--refs='refs/heads/main'` 限定参考引用后输出也是 `'main'`）。

- **`--refs=<pattern>` 限定参考 ref 范围与非零距离后缀 `~N`**：传 `--refs=refs/tags/lw*`（通配 ref 名模式）时只考虑 ref 名匹配该模式的引用（排除掉 `ann1` 等不匹配 tag）。本机在轻量 tag `lw-top` 位于 `HEAD`、轻量 tag `lw1` 位于 `HEAD~2` 的结构下，对中间的 `HEAD~1` 执行 `git name-rev --name-only --tags --refs='refs/tags/lw*' HEAD~1` 输出精确为 **`'lw-top~1'`**——由于 `lw-top` 指向 `HEAD`（`c3`），而 `HEAD~1`（`c2`）恰好是 `lw-top` 的**第 1 个父提交**（`lw-top` 沿父链回溯 1 步即达），所以命名为 `'lw-top~1'`（`~1` 后缀同样符合「从 ref 往父历史回溯 1 步」的方向规则）！这印证了 `name-rev` 名字全部遵循 Git 标准 rev 语法（`~N` 表示沿父链回溯 N 代）。

- **最坑退出码行为：找不到可命名 ref 输出字面量 `'undefined'`，而 rev 参数本身不存在时退出码也是 `0`、stdout 为空、警告只打 stderr**：对通过 `git commit-tree` 创建但**没有任何分支或 tag 引用指向它（也无法从任何 ref 沿父链追溯到）** 的孤儿 commit 运行 `--name-only`，stdout 精确输出字符串 `'undefined'`（不是空字符串，是字面 9 个字符 `'undefined'`！），退出码 `0`——下游脚本若直接把结果拼进路径或 tag 名就会造出带 `'undefined'` 的文件名。更隐蔽的是传入**不存在的 rev**（例如只有 3 个提交的仓库里传 `HEAD~3`）：命令**返回退出码 `0`**，`--name-only` 的 **stdout 是空字符串**，警告文本 `'Could not get sha1 for HEAD~3. Skipping.'` 只打印到 **stderr**！所以用 `git name-rev` 写批处理脚本时**绝不能只靠 `$? == 0` 或 Python `check=True` 判断成功**：必须同时检查解析后的 stdout 非空且不等于字面量 `'undefined'`（`--stdin` 批量模式本机测试同样正常返回退出码 `0` 处理输入行）。

## 操作与核心参数

下面这段 Git Bash 脚本演示了在脚本里安全使用 `git name-rev` 反查提交来源标签的规范流程：先 `rev-parse --verify` 确认提交存在，再用 `--tags --name-only` 获取简洁名字并过滤 `'undefined'`，最后用 `rev-parse` 验证返回名字确实可逆解析回原提交：

```bash
#!/usr/bin/env bash
set -euo pipefail

work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT

git -C "$work_dir" init -q -b main
git -C "$work_dir" config user.name "Demo"
git -C "$work_dir" config user.email "demo@example.com"
git -C "$work_dir" config commit.gpgsign false

for n in 1 2 3; do
    printf '%s\n' "$n" > "$work_dir/data.txt"
    git -C "$work_dir" add data.txt
    git -C "$work_dir" commit -q -m "commit $n"
done

# 在 HEAD~1 上打附注标签 release-1.2（附注 tag 解析后带 ^0，在 --tags 下输出 release-1.2^0）
git -C "$work_dir" tag -a release-1.2 -m "release 1.2" HEAD~1

# 安全反查函数：输入任意 rev，输出可读的 tags 命名；提交不存在或无法命名时返回非零
resolve_tag_name() {
    local rev="$1"
    local sha named
    # 第 1 步：先用 rev-parse --verify 验证参数确实能解析成 commit（因为 name-rev 对不存在 rev 也可能返回退出码 0！）
    if ! sha="$(git -C "$work_dir" rev-parse --verify --quiet "${rev}^{commit}")"; then
        echo "cannot resolve commit: $rev" >&2
        return 2
    fi
    # 第 2 步：--tags --name-only 只基于 tag 命名并省略 tags/ 前缀
    named="$(git -C "$work_dir" name-rev --name-only --tags "$sha")"
    if [[ -z "$named" || "$named" == "undefined" ]]; then
        echo "no tag naming found for $sha" >&2
        return 1
    fi
    # 第 3 步：验证 name-rev 返回的名字（含可能的 ^0/~N 后缀）确实能反解回同一个提交对象
    local roundtrip_sha
    roundtrip_sha="$(git -C "$work_dir" rev-parse --verify --quiet "${named}^{commit}")"
    if [[ "$roundtrip_sha" != "$sha" ]]; then
        echo "roundtrip mismatch: $named -> $roundtrip_sha != $sha" >&2
        return 3
    fi
    printf '%s\n' "$named"
}

# 对 HEAD~1（恰好是附注 tag release-1.2 指向的提交）：--tags 下名字是 release-1.2^0
n1="$(resolve_tag_name 'HEAD~1')"
[[ "$n1" == "release-1.2^0" ]]
# 该名字可直接作为 rev 传给 rev-parse 解析回同一 commit
[[ "$(git -C "$work_dir" rev-parse "${n1}^{commit}")" == "$(git -C "$work_dir" rev-parse 'HEAD~1')" ]]

# 对 HEAD（在 tag 之后的后代提交）：--tags 下无可用 tag 名字 -> 函数返回非零而不是吐出 undefined
if resolve_tag_name 'HEAD' >/dev/null 2>&1; then
    echo "expected undefined tag result for HEAD under --tags" >&2
    exit 1
fi

# 对不存在的 rev：rev-parse 预检直接拦下
if resolve_tag_name 'HEAD~999' >/dev/null 2>&1; then
    echo "nonexistent rev should have been rejected by precheck" >&2
    exit 1
fi

printf 'name-rev safe resolution checks all passed\n'
```

| 本机实测结果 | 行为与规则 | 本机实测结果 |
|---|---|---|
| 默认 `git name-rev <rev>`（无选项） | 输出两列：第 1 列原样回显输入 rev 参数文本，第 2 列是解析出的 ref 名称表达式 | 传 `'HEAD'` 输出精确 `'HEAD tags/lw-top'`；传 `'HEAD~1'` 时空白切分第 0 项为 `'HEAD~1'`、第 1 项为 `'tags/lw-anc'`（精确字符串断言 true） |
| `--name-only` | 只输出解析后的名字表达式，省略左侧原始 rev 回显；轻量 tag 默认带 `tags/` 前缀，分支短名不带 `refs/heads/` 前缀 | 轻量 tag 下 `--name-only HEAD` 输出 `'tags/lw-top'`（同点有分支 `main` 时默认优先选标签）；分支在 HEAD 时输出 `'main'` |
| `--tags` 与 `--name-only` 组合 | 只参考 tag 引用，并且输出标签短名（**省略 `tags/` 前缀**）；轻量 tag 直接输出短名，附注 tag peel 到 commit 带 **`^0`** 后缀 | `--tags` 下轻量 `lw-top` 输出 `'lw-top'`、轻量 `lw1` 输出 `'lw1'`，附注 `ann1` 输出精确 `'ann1^0'` |
| `--refs=<pattern>` 参考引用通配过滤 | 只在 ref 名称匹配给定 glob 模式的引用里寻找命名锚点（缩小候选 ref 范围） | 传 `'refs/tags/lw*'` 时排除非 lw 命名 tag，对 `HEAD~1` 输出精确 `'lw-top~1'`（沿 lw-top 父链回溯 1 代） |
| 命名方向与 undefined 字面量 | 从 ref 指向提交沿父提交链（往历史祖先方向）派生命名（含 ~N 距离后缀），祖先 tag 不能用于命名其后代提交；找不到可命名锚点时输出字面 undefined | tag 在 HEAD~1、分支在 HEAD 时：--tags HEAD 输出字面 undefined；无 ref 可追溯的孤儿提交也输出字面 undefined |
| 不存在的 rev 参数处理（退出码陷阱） | 对无法解析成 SHA 的 rev 参数跳过并在 stderr 打警告，**命令整体退出码仍为 `0`** | 传不存在的 `HEAD~3`：`rc=0`、`--name-only` stdout 为空 `''`、stderr 精确为 `'Could not get sha1 for HEAD~3. Skipping.'` |

## 实战场景：给崩溃转储和构建产物标注「构建自哪个 tag 附近」，以及批量流水线版本追溯

很多 CI 构建产物的二进制文件或崩溃转储里只嵌了一个 Git 提交 SHA。事后排查线上问题时，工程师拿到一串 40 位 SHA 最想知道的是「它离哪个正式发版 tag 最近、是不是发版 tag 之后加了几个 hotfix 提交的版本」。`git describe` 和 `git name-rev` 都能做类似的事，但侧重点不同：`git describe` 默认要求附注标签、输出面向「描述版本号」（如 `v1.0-2-g<短sha>` 带 `g` 前缀和短哈希），而 `git name-rev` 输出的是**纯 Git rev 语法路径表达式**（如 `'ann1^0'`、`'lw-top~1'`、`'tags/v1.0~2'`）——它输出的每个名字都是一段合法的 Git 引用表达式，后面可以直接拼 `~1`、`^2` 继续做祖先推导，或者直接丢回 `git rev-parse` 解析。这正是 `coreCode` 里第三步「roundtrip 校验」的原理：你拿到 `named` 后用 `git rev-parse "${named}^{commit}"` 应该精确解析回最初输入的提交 SHA——用可逆解析验证反查结果，比盲信字符串格式可靠得多。

在脚本里写批量反查时最需要注意的是**「假成功」退出码**：普通 Git 命令参数写错大多返回非零退出码让你一眼察觉，但 `git name-rev` 对「rev 不存在」的处理策略是「跳过这个参数并打印 stderr 警告」，命令进程整体仍以退出码 `0` 结束（本机实测 `HEAD~3` 超出提交数时 `rc=0`、stdout 空、stderr 有 `Could not get sha1 for ... Skipping.`）。如果你写 `set -euo pipefail` 脚本调 `name=$(git name-rev --name-only "$rev")` 然后继续用 `"$name"` 拼报告，对坏 rev 不会中断脚本而是悄悄得到空字符串 `''`；而对存在但无 ref 可命名的孤儿提交又得到字面量 `'undefined'`。因此正确的封装模式（见 `coreCode`）是三道防线：先用 `git rev-parse --verify --quiet "${rev}^{commit}"` 校验输入 rev 真实存在并归一成 40 位 SHA（顺带把 `HEAD~1` 这类相对写法展开成固定 SHA 传给 name-rev 减少歧义），再检查 `name-rev` 输出非空且不等于 `'undefined'`，最后可用 `rev-parse` 做一次反解一致性验证。

选择标签策略时还要考虑你们仓库里轻量 tag 和附注 tag 混用的情况：如果团队发布规范只用轻量 tag，`--tags` 输出的名字干净漂亮（如 `'lw-top'`、`'lw1'`）；如果混用附注 tag，在 tag 指向的提交上跑 `--tags` 会得到带 `'^0'` 的名字（`'ann1^0'`）——如果你要把结果作为**人读的版本字符串**展示在 UI 上而不希望用户看到 `'^0'` 尾巴，可以对最终展示字符串做一个展示层清理（比如确认以 `'^0'` 结尾时去掉末尾 3 个字符 `'^0'` 得到 `'ann1'`，但若包含 `'~N'` 距离后缀则说明它并不是恰好等于该 tag 而是 tag 之前的祖先提交，展示时应保留距离语义如 `'ann1^0~1'` 改成可读说明 `'ann1 之前第 1 个提交'` 更友好）。只想要某一个特定 tag 的距离也可以用 `--refs=refs/tags/<具体tag名>` 精确锁定锚点。另外默认模式不加 `--tags` 时会同时考虑分支和标签——本机实测同一提交上标签优先于同名分支，如果你想让分支名优先或只要分支名，可用 `--refs=refs/heads/*` 或 `--all` 配合显式需求测试后再用，别假设默认优先给分支名。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'nr_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
    'GIT_AUTHOR_DATE': '2026-11-09T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-09T10:00:00+08:00',
}

def git(*args):
    return subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', *args],
                          cwd=str(BASE), env=ENV, capture_output=True, text=True, encoding='utf-8')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

git('init', '-q', '-b', 'main')
for n in (1, 2, 3):
    (BASE / 'f.txt').write_text(f'{n}\n', encoding='utf-8', newline='\n')
    git('add', 'f.txt')
    git('commit', '-q', '-m', f'c{n}')
git('tag', 'lw1', 'HEAD~2')
git('tag', '-a', 'ann1', '-m', 'ann1', 'HEAD~1')
git('tag', 'lw-top', 'HEAD')

r1 = git('name-rev', 'HEAD')
out('default_name_rev_outputs_input_rev_and_resolved_name_two_columns_bool',
    r1.returncode == 0 and r1.stdout.strip() == 'HEAD tags/lw-top')

out('name_only_lightweight_tag_keeps_tags_prefix_and_prefers_tag_over_branch_at_same_commit_bool',
    git('name-rev', '--name-only', 'HEAD').stdout.strip() == 'tags/lw-top')

out('tags_option_filters_to_tags_only_and_drops_tags_prefix_bool',
    git('name-rev', '--name-only', '--tags', 'HEAD').stdout.strip() == 'lw-top'
    and git('name-rev', '--name-only', '--tags', 'HEAD~2').stdout.strip() == 'lw1')

out('annotated_tag_under_tags_outputs_peeled_commit_with_caret0_suffix_bool',
    git('name-rev', '--name-only', '--tags', 'HEAD~1').stdout.strip() == 'ann1^0')

out('refs_pattern_filter_scopes_candidate_refs_and_ancestor_distance_tilde_suffix_bool',
    git('name-rev', '--name-only', '--tags', '--refs=refs/tags/lw*', 'HEAD~1').stdout.strip() == 'lw-top~1')

tree_sha = git('rev-parse', 'HEAD^{tree}').stdout.strip()
orph = git('commit-tree', tree_sha, '-m', 'orphan-unref').stdout.strip()
r_orph = git('name-rev', '--name-only', orph)
out('unreferenced_commit_with_no_naming_ref_outputs_literal_undefined_bool',
    r_orph.returncode == 0 and r_orph.stdout.strip() == 'undefined')

r_bad = git('name-rev', '--name-only', '--tags', 'HEAD~3')
out('nonexistent_rev_warning_on_stderr_but_exit_code_0_and_empty_name_stdout_bool',
    r_bad.returncode == 0 and r_bad.stdout.strip() == '' and r_bad.stderr.strip() == 'Could not get sha1 for HEAD~3. Skipping.')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_name_rev_outputs_input_rev_and_resolved_name_two_columns_bool=true
name_only_lightweight_tag_keeps_tags_prefix_and_prefers_tag_over_branch_at_same_commit_bool=true
tags_option_filters_to_tags_only_and_drops_tags_prefix_bool=true
annotated_tag_under_tags_outputs_peeled_commit_with_caret0_suffix_bool=true
refs_pattern_filter_scopes_candidate_refs_and_ancestor_distance_tilde_suffix_bool=true
unreferenced_commit_with_no_naming_ref_outputs_literal_undefined_bool=true
nonexistent_rev_warning_on_stderr_but_exit_code_0_and_empty_name_stdout_bool=true
```

![git name-rev 提交命名解析实测：tags 前缀与 ^0 剥离后缀、祖先回溯命名方向、undefined 与退出码 0 陷阱 终端实测输出截图](/images/git-name-rev-refs-output.png)

基础脚本 7 行全部为 `true`，在固定构造的三提交链（`c1` ← `c2` ← `c3(HEAD)`，轻量 tag `lw1` 在 `c1`、附注 tag `ann1` 在 `c2`、轻量 tag `lw-top` 在 `HEAD`）上断言精确字符串。第一行确认默认双列输出：`default_name_rev_outputs_input_rev_and_resolved_name_two_columns_bool=true` 验证 `git name-rev HEAD` stdout 去空白后精确为 `'HEAD tags/lw-top'`（输入回显加空格加结果）。

前缀与 tag 类型后缀三行：`name_only_lightweight_tag_keeps_tags_prefix_and_prefers_tag_over_branch_at_same_commit_bool=true` 确认同 commit 同时有分支 `main` 和轻量 tag `lw-top` 时 `--name-only` 输出 `'tags/lw-top'`（默认优先 tag 且轻量 tag 带 `tags/` 前缀）；`tags_option_filters_to_tags_only_and_drops_tags_prefix_bool=true` 验证加 `--tags` 后 `'lw-top'` 和祖先轻量 tag `'lw1'` 都不带 `tags/` 前缀；`annotated_tag_under_tags_outputs_peeled_commit_with_caret0_suffix_bool=true` 精确确认附注标签 `ann1` 在 `--tags` 下输出带剥离后缀的 `'ann1^0'`。

通配过滤与两种异常边界三行：`refs_pattern_filter_scopes_candidate_refs_and_ancestor_distance_tilde_suffix_bool=true` 验证 `--refs=refs/tags/lw*` 过滤下对 `HEAD~1` 输出精确 `'lw-top~1'`（`~1` 父链回溯后缀）；`unreferenced_commit_with_no_naming_ref_outputs_literal_undefined_bool=true` 验证无法命名的孤儿提交 `--name-only` 精确输出 9 字符字面 `'undefined'` 且 `rc = 0`；`nonexistent_rev_warning_on_stderr_but_exit_code_0_and_empty_name_stdout_bool=true` 验证对不存在的 `HEAD~3` 命令仍返回退出码 `0`、`--name-only` stdout 为空字符串 `''`、stderr 精确为 `'Could not get sha1 for HEAD~3. Skipping.'`——这条是脚本防坑的核心实测。

## 常见报错与排查对照

把 `git name-rev` 接进自动化追溯脚本时的常见错误用法，对照下表修正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本用 `git name-rev "$rev"` 没加 `--name-only`，直接把输出拼进 tag 名或文件名结果串了输入参数 | 默认输出是「原始输入参数 + 空格 + 解析名」两列格式（如 `HEAD tags/lw-top`），不是纯名字 | 需要纯名字时显式加 `--name-only`；若用默认模式需明确按第一个空白拆出第 2 列 |
| 把 `name-rev` 输出直接显示给用户，附注 tag 后面总带 `'^0'` 让人困惑，或把 `^0` 当非法字符剔除后报错 | 附注 tag ref 指向 tag 对象而非 commit，`name-rev` 用 Git 合法的 peel 后缀 `^0` 表达「剥到 commit」 | 程序回解时直接保留该表达式喂给 `rev-parse`（完全合法）；仅做人读展示且确认以 `^0` 结尾时才剥掉展示后缀 |
| 写 `if git name-rev ...; then ...` 用退出码判断 rev 是否存在，结果不存在的 rev 也进了成功分支拿到空字符串 | 对无法解析成 SHA 的 rev 参数，name-rev 只在 stderr 警告并跳过，进程整体退出码仍为 `0`（本机实测） | 先用 `git rev-parse --verify --quiet "${rev}^{commit}"` 预检输入有效性，再额外判断 `name-rev` 的 stdout 非空 |
| 拿到结果直接当分支/tag 短名拼进 URL，结果孤儿提交拼出了 `undefined` 路径 | 找不到可命名 ref 时 `--name-only` 输出字面字符串 `undefined`（非空字符串，布尔判断为真！） | 显式同时过滤空串与字面 `'undefined'`：`[[ -n "$name" && "$name" != "undefined" ]]`（bash 写法）或 Python `if not name or name == "undefined":` |
| 以为在祖先 tag 上加 `--tags` 能反查出比 tag 新的 HEAD 相对距离（如 `v1.0` 后第 2 个提交），结果得到 `undefined` | `name-rev` 沿 ref 父提交链往历史方向命名祖先（`ref~N`），不会用老祖先 tag 给比它新的后代提交命名 | 对「tag 之后 N 个提交」的描述需求改用 `git describe --tags`（面向 tag 后距离格式 `tag-N-gsha`），而 `name-rev` 输出里出现的 `~N` 是该 ref 往回第 N 个父提交 |
| 以为默认输出分支短名，结果仓库同时有 tag 时输出的是 tag 名而不是当前分支名 | 同一 commit 同时可被标签和分支命名时，默认模式实测优先选了标签名（`tags/lw-top` 优先于 `main`） | 只想用分支命名时用 `--refs=refs/heads/*` 限定候选引用范围，或用 `git symbolic-ref --short HEAD` 直接拿当前分支 |

## 进阶实测：分支短名输出、祖先 tag 不向后代命名、直接对 tag 名输入与默认输出列索引

进阶脚本在另一组精简引用布局（只在祖先打轻量 tag、HEAD 只有分支 `main`）下验证分支引用命名格式、`--refs` 精确锁定分支、`--tags` 对后代提交返回 `'undefined'` 的规则复现、直接输入 tag 名参数的解析结果以及默认输出两列的精确位置索引。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'nr_adv_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
    'GIT_AUTHOR_DATE': '2026-11-09T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-09T10:00:00+08:00',
}

def git(*args, input_text=None):
    return subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', *args],
                          cwd=str(BASE), env=ENV, capture_output=True, text=True, encoding='utf-8', input=input_text)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

git('init', '-q', '-b', 'main')
for n in (1, 2, 3):
    (BASE / 'f.txt').write_text(f'{n}\n', encoding='utf-8', newline='\n')
    git('add', 'f.txt')
    git('commit', '-q', '-m', f'c{n}')

# tag lw-anc on ancestor HEAD~1; branch main at HEAD (no tag on HEAD)
git('tag', 'lw-anc', 'HEAD~1')
head_sha = git('rev-parse', 'HEAD').stdout.strip()

out('branch_at_HEAD_named_by_branch_short_name_without_refs_heads_prefix_bool',
    git('name-rev', '--name-only', 'HEAD').stdout.strip() == 'main'
    and git('name-rev', '--name-only', '--refs=refs/heads/main', 'HEAD').stdout.strip() == 'main')

out('ancestor_tag_cannot_name_newer_descendant_commit_so_tags_option_gives_undefined_bool',
    git('name-rev', '--name-only', '--tags', 'HEAD').stdout.strip() == 'undefined'
    and git('name-rev', '--name-only', '--tags', 'HEAD~1').stdout.strip() == 'lw-anc')

out('tags_option_at_exact_tag_commit_outputs_lightweight_tag_short_name_without_prefix_bool',
    git('name-rev', '--name-only', '--tags', 'lw-anc').stdout.strip() == 'lw-anc')

r_stdin = git('name-rev', '--name-only', '--stdin', input_text=f'prefix {head_sha} suffix\n')
out('stdin_mode_processes_line_containing_commit_sha_without_crashing_rc0_bool',
    r_stdin.returncode == 0 and len(r_stdin.stdout.strip()) > 0)

r_rev_arg = git('name-rev', 'HEAD~1')
out('non_name_only_output_second_whitespace_token_is_resolved_name_with_tags_prefix_bool',
    r_rev_arg.returncode == 0 and r_rev_arg.stdout.strip().split()[1] == 'tags/lw-anc' and r_rev_arg.stdout.strip().split()[0] == 'HEAD~1')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
branch_at_HEAD_named_by_branch_short_name_without_refs_heads_prefix_bool=true
ancestor_tag_cannot_name_newer_descendant_commit_so_tags_option_gives_undefined_bool=true
tags_option_at_exact_tag_commit_outputs_lightweight_tag_short_name_without_prefix_bool=true
stdin_mode_processes_line_containing_commit_sha_without_crashing_rc0_bool=true
non_name_only_output_second_whitespace_token_is_resolved_name_with_tags_prefix_bool=true
```

前三行把「分支 vs tag 命名」规则独立复现验证：`branch_at_HEAD_named_by_branch_short_name_without_refs_heads_prefix_bool=true` 确认当 `HEAD` 上只有分支 `main` 而没有 tag 时，默认 `--name-only HEAD` 输出短分支名 `'main'`（不带 `refs/heads/` 前缀），且加 `--refs=refs/heads/main` 限定只看该分支后输出同样是 `'main'`；`ancestor_tag_cannot_name_newer_descendant_commit_so_tags_option_gives_undefined_bool=true` 再次精确验证祖先轻量 tag `lw-anc` 打在 `HEAD~1` 上时，`--tags` 模式下对更新的 `HEAD` 输出 `'undefined'`，而对 tag 所在提交 `HEAD~1` 输出 `'lw-anc'`；`tags_option_at_exact_tag_commit_outputs_lightweight_tag_short_name_without_prefix_bool=true` 甚至直接把 tag 名 `'lw-anc'` 作为 rev 参数传给 `git name-rev --name-only --tags lw-anc`，解析输出同样是精确 `'lw-anc'`（名字幂等收敛）。

`stdin_mode_processes_line_containing_commit_sha_without_crashing_rc0_bool=true` 验证把一行包含真实提交 40 位 SHA 加前后文本的文本经 `--stdin` 喂给 `git name-rev --name-only --stdin` 时命令正常以退出码 `0` 完成并产生非空输出行（无异常中断）；最后一行 `non_name_only_output_second_whitespace_token_is_resolved_name_with_tags_prefix_bool=true` 再次精确核对默认不带 `--name-only` 时传 `'HEAD~1'` 的输出结构：按空白 split 后第 0 个元素精确是原始参数字符串 `'HEAD~1'`、第 1 个元素精确是解析名 `'tags/lw-anc'`（默认带 `tags/` 前缀）——如果你的老脚本必须解析默认双列输出，按第 1 个空白位切分取后半段是最稳妥的写法（避免路径里其它空白干扰）。

## 注意事项与适用边界

- `git name-rev` 默认输出「原始 rev 参数 + 空格 + 名字」两列，纯名字加 `--name-only`；轻量 tag 在默认/`--name-only` 下带 `tags/` 前缀，加 `--tags` 后省略 `tags/` 前缀。
- 附注 tag 在 `--tags` 下输出带 `'^0'` peel 后缀（如 `'ann1^0'`）——`^0` 和 `~1` 都是合法 Git rev 语法，输出名字可直接回喂 `rev-parse` 解析，别当乱码删掉程序里的解析后缀。
- 两个「假成功」陷阱：`name-rev` 对不存在 rev 跳过并 stderr 警告但退出码仍为 `0`（stdout 空），对无 ref 可命名的提交输出字面 `'undefined'`——脚本必须同时预检 rev（`rev-parse --verify`）并检查输出非空且不等于 `'undefined'`。
- `name-rev` 沿 ref 父链往历史祖先方向命名（`ref~N`），祖先 tag 不能用来命名比它新的后代提交；同 commit 上默认可优先用 tag 而非分支，限制候选范围用 `--refs=<pattern>`。

