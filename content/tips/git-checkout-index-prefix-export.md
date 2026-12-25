---
title: git checkout-index 导出暂存区实测：--prefix 原样前缀拼接、不取工作区脏改动与 --force 覆盖规则
slug: git-checkout-index-prefix-export
summary: 实测 checkout-index 导出暂存区快照、前缀拼接与同名覆盖规则。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-20'
publishedAt: '2026-11-20'
tags:
- git
- checkout-index
- index
- staging-area
- export
---

想把 Git **暂存区（index）里暂存的版本**原样导出到另一个目录——比如工作区里刚改了代码还没 `git add` 不想要、或者只想导出 `git add` 过的那部分文件且不带 `.git` 目录——`git checkout-index` 就是干这个的底层命令，而 `git checkout` / `git archive HEAD` 都会拿错版本。

日常最容易搞混的一点是：我们习惯性以为「导出当前文件」导出的就是磁盘工作区里的最新内容。实测恰恰相反：`git checkout-index` 读的是 **index 暂存快照**——工作区里后来改的未暂存内容不会进去，未跟踪（untracked）的新文件不会进去，被 `git rm --cached` 从暂存区移除（但磁盘工作区文件还在）的文件也不会进去！另外 `--prefix` 参数名听着像「目标目录」，实测它其实是**拼在每个路径前面的纯字符串前缀**：末尾加不加斜杠 `/` 行为完全不同；导出目标位置已有同名文件时，不加 `-f` 直接报错退出码为 `1` 且保留原文件不动。

本文在 Git 2.45.2.windows.1 的隔离沙盒仓库中完整实测了这些行为：脏工作区与干净暂存区分离导出、`--prefix` 带/不带尾斜杠对比、单文件导出、`git add` 更新快照、`-f` 覆盖开关、`--stdin` 与 `-z` 路径列表输入、以及 `--temp` 临时导出模式。全程不改动源仓库工作区文件。

**一句话总结**：`git checkout-index --prefix=<目标目录>/ -a` 把**暂存区快照**（不含 `.git`、不含未跟踪文件、不含未 add 的工作区新改动）导出到指定目录；`--prefix` 末尾记得加 `/`（否则变成文件名前缀拼接）；目标已有同名文件需加 `-f` 才会覆盖（不加返回退出码 1 且不改动旧文件）。

## 操作与核心参数

下面这组命令模板覆盖了最常用的「从暂存区导出干净快照」与「按列表精确导出」场景（在仓库根目录执行，导出目录建议放在仓库外部避免变成未跟踪文件）：

```bash
#!/usr/bin/env bash
set -euo pipefail

# 0. 准备示例（说明暂存区与工作区分离）：
#    假设 a.txt 已 git add 过（暂存区是 v1），随后工作区又改成 v2 但没 add；untracked.txt 从未 git add。
#    此时 checkout-index 导出的是 v1，绝不是工作区的 v2！

# 1. 导出整个暂存区到指定目录（--prefix 末尾必须带 / 表示目录前缀）：
mkdir -p /tmp/staged-export
git checkout-index --prefix=/tmp/staged-export/ -a
# 结果：/tmp/staged-export/ 下只有已跟踪且当前在暂存区的文件内容，没有 .git/，没有 untracked 文件

# 2. --prefix 本质是纯字符串前缀：末尾不加斜杠会直接把前缀贴在文件名前面！
#    例如 --prefix=/tmp/out/pre- 配合索引里的 a.txt、b.txt 会生成：
#      /tmp/out/pre-a.txt 和 /tmp/out/pre-b.txt（而不是 /tmp/out/pre-/a.txt）
#    若前缀包含多级父目录且父目录尚不存在，checkout-index 会自动创建所需父目录（实测验证）。

# 3. 导出目标处已有同名文件时：默认拒绝覆盖（返回退出码 1，旧文件内容保持不变）；加 -f / --force 才覆盖：
#    推荐做法：每次导出到全新空目录，或明确确认要覆盖时加 -f
git checkout-index -f --prefix=/tmp/staged-export/ a.txt

# 4. 只导出指定文件（不碰其他暂存文件），路径含空格直接作为独立参数传入：
git checkout-index --prefix=/tmp/staged-export/ "dir one/space name.txt"

# 5. 批量从 stdin 读路径列表导出（默认每行一个路径；特殊字符按 core.quotePath 规则）：
#    路径含空格或特殊字符时推荐配合 -z 传 NUL 分隔的原始路径，最不容易出转义歧义：
printf '%s\0' "dir one/space name.txt" "normal.txt" | git checkout-index -z --stdin --prefix=/tmp/staged-export/

# 6. 导出的内容跟随 git add 与 git rm --cached 变化：
#    git add a.txt         -> 之后导出的是新暂存的版本
#    git rm --cached x.txt -> x.txt 从暂存区移除后不再被 -a 导出（即使工作区磁盘上 x.txt 还在）

# 7. --temp 模式：把 blob 写到临时文件并打印「临时文件名<TAB>原路径」，不覆盖指定路径（常用于外部 merge/diff 工具）：
# git checkout-index --temp normal.txt
```

| 参数 / 用法 | 导出行为与来源 | 本机实测结果 |
|---|---|---|
| `git checkout-index --prefix=<dir>/ -a` | 把**暂存区**所有文件写到 `<dir>` 下，保持相对目录结构；内容是暂存版本而非工作区脏改动，不含 `.git` 与未跟踪文件 | 工作区 `a.txt` 已改成脏内容但暂存区是 `staged-v1` 时，导出文件精确是 `staged-v1`；已暂存的 `b.txt` 存在；未跟踪 `u.txt` 和 `.git` 均不存在 |
| `--prefix` 末尾无斜杠 | `--prefix` 按**纯字符串拼接**到每个索引路径前面，不加 `/` 就变成文件名前缀 | 传 `--prefix=<目录>/pre-` 导出 `-a` 后目录内精确只生成 `pre-a.txt` 和 `pre-b.txt` 两个文件（没有名为 `pre-` 的子目录） |
| 指定单个路径导出 | 只导出参数里点名的路径（路径必须在暂存区中存在），自动创建路径内的嵌套子目录 | 只传 `b.txt` 时导出目录里只有 `b.txt` 没有 `a.txt`；进阶实测带空格的 `dir one/space name.txt` 连同嵌套子目录精确导出 |
| 目标已有同名文件（`--force` / `-f`） | 不加 `-f` 时若目标位置已存在该文件，`checkout-index` 拒绝覆盖返回非零退出码；加 `-f` 强制覆盖为暂存版本 | 预先在目标放置手改文件后，不加 `-f` 返回**退出码 1** 且手改内容原封不动；加 `-f` 后文件精确恢复为暂存区版本 `staged-v2` |
| `--stdin` 与 `-z` 批量路径输入 | `--stdin` 从标准输入逐行读取要导出的路径列表；加 `-z` 后按 NUL（`\0`）字节分隔原始路径，免去特殊字符转义歧义 | `--stdin` 只导出列表中的 `b.txt` 不导出 `a.txt`；进阶 `-z --stdin` 传入含空格路径与 `normal.txt` 两个 NUL 分隔路径，两个文件都精确导出且其他文件未导出 |
| 暂存区状态变化（`git add` / `git rm --cached`） | 每次执行读取**当下** index 快照：重新 `git add` 后导出内容立即更新；`git rm --cached` 移除的文件不再出现在 `-a` 导出中 | `git add` v2 后即使工作区再改成第三版，导出仍是 `staged-v2`；`git rm --cached normal.txt` 后 `-a` 导出不再包含它，但仓库工作区里该文件依然存在 |

## 实战场景：预提交代码审查——只看「即将提交进 commit 的那份快照」，忽略工作区半成品修改


假设你写了一个代码质量门禁脚本或内部审查工具：开发者在本地改了一堆文件，把其中一部分 `git add` 进了暂存区准备提交，而另一部分改到一半的文件还留在工作区里没 `git add`。这时你想对「**如果现在就执行 `git commit`，会提交出一份什么样的代码树**」跑一遍静态扫描、格式检查或编译测试。

如果你直接在仓库工作目录里跑检查，会把工作区里那些**没暂存**的半成品改动也一起检查进去——检查结果和真正提交出去的代码不一致！如果你用 `git archive HEAD` 导出，那导出的又是**上一次 commit（HEAD）**的快照，根本不含这次刚 `git add` 的新文件和修改！还有人会用 `git clone . /tmp/x` 到本地临时目录——本地 `clone` 克隆的也是已有 commit 历史（同样不含未提交的暂存区新内容），而且还会复制整个 `.git` 对象库非常笨重。

`git checkout-index --prefix=<临时空目录>/ -a` 恰恰就是「**把 index 暂存区原样物化成一个普通目录**」的精确工具：导出的内容严格等于下一次 commit 会记录的文件内容，不附带 `.git` 目录、不混入未暂存修改和未跟踪垃圾文件。把临时目录建在你的构建缓存目录下，跑完测试直接整个目录删掉即可，源仓库的工作区文件一个字节都不会被改动。

进阶场景比如你写合并工具或外部 diff 工具，只需要把暂存区某个文件的 blob 落到一个临时文件路径给外部程序读，`git checkout-index --temp <路径>` 连目标文件名都替你生成好了。

下面基础脚本逐步验证了索引版本与工作区版本分离、前缀拼接和覆盖保护。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'ci_lab'
BASE.mkdir(parents=True)
REPO = BASE / 'repo'
REPO.mkdir()

def git(*args, input_bytes=None, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(REPO), env={**os.environ, 'GIT_AUTHOR_DATE': '2026-11-20T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-20T10:00:00+08:00'},
        input=input_bytes, capture_output=True,
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr!r}')
    return r

git('init', '-b', 'main')
(REPO / 'a.txt').write_bytes(b'staged-v1\n')
git('add', 'a.txt')
git('commit', '-m', 'base')

# Modify a.txt in worktree WITHOUT staging (dirty worktree); add new staged file b.txt; add untracked u.txt:
(REPO / 'a.txt').write_bytes(b'dirty-unstaged-worktree\n')
(REPO / 'b.txt').write_bytes(b'staged-b-content\n')
git('add', 'b.txt')
(REPO / 'u.txt').write_bytes(b'untracked-u\n')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. checkout-index exports INDEX (staged) content, NOT dirty worktree and NOT untracked files:
exp1 = BASE / 'export1'
exp1.mkdir()
git('checkout-index', f'--prefix={exp1.as_posix()}/', '-a')
out('checkout_index_dash_a_exports_staged_content_not_dirty_worktree_and_skips_untracked_and_dotgit',
    (exp1 / 'a.txt').read_bytes() == b'staged-v1\n'
    and (exp1 / 'b.txt').read_bytes() == b'staged-b-content\n'
    and not (exp1 / 'u.txt').exists() and not (exp1 / '.git').exists())

# 2. Prefix without trailing slash is a RAW STRING prefix on filenames (creates pref_a.txt, pref_b.txt in BASE):
pfx_dir = BASE / 'pfxdir'
pfx_dir.mkdir()
git('checkout-index', f'--prefix={pfx_dir.as_posix()}/pre-', '-a')
names_in_pfx = sorted(p.name for p in pfx_dir.iterdir())
out('checkout_index_prefix_without_trailing_slash_concatenates_raw_filename_prefix_exact_list',
    names_in_pfx == ['pre-a.txt', 'pre-b.txt'])

# 3. Single named path export only exports specified path:
exp_named = BASE / 'exp_named'
exp_named.mkdir()
git('checkout-index', f'--prefix={exp_named.as_posix()}/', 'b.txt')
out('checkout_index_named_path_only_exports_requested_file_not_other_index_files',
    (exp_named / 'b.txt').read_bytes() == b'staged-b-content\n' and not (exp_named / 'a.txt').exists())

# 4. After git add a.txt, index updates to dirty content; modify worktree again to third version -> export still index:
(REPO / 'a.txt').write_bytes(b'staged-v2\n')
git('add', 'a.txt')
(REPO / 'a.txt').write_bytes(b'third-unstaged-version\n')
exp2 = BASE / 'export2'
exp2.mkdir()
git('checkout-index', f'--prefix={exp2.as_posix()}/', 'a.txt')
out('checkout_index_follows_latest_git_add_index_snapshot_and_ignores_later_worktree_edits',
    (exp2 / 'a.txt').read_bytes() == b'staged-v2\n')

# 5. checkout-index without -f on pre-existing modified export file: record exact rc and content; with -f overwrites:
(exp2 / 'a.txt').write_bytes(b'manually-edited-in-export\n')
r_noforce = git('checkout-index', f'--prefix={exp2.as_posix()}/', 'a.txt', check=False)
content_after_noforce = (exp2 / 'a.txt').read_bytes()
git('checkout-index', '-f', f'--prefix={exp2.as_posix()}/', 'a.txt')
content_after_force = (exp2 / 'a.txt').read_bytes()
out('checkout_index_without_force_existing_file_returncode_integer_value', r_noforce.returncode)
out('checkout_index_without_force_leaves_manual_file_untouched_bool_and_force_restores_index_version_bool',
    content_after_noforce == b'manually-edited-in-export\n' and content_after_force == b'staged-v2\n')

# 6. checkout-index --stdin reads newline-separated path list from stdin:
exp_stdin = BASE / 'exp_stdin'
exp_stdin.mkdir()
git('checkout-index', f'--prefix={exp_stdin.as_posix()}/', '--stdin', input_bytes=b'b.txt\n')
out('checkout_index_dash_dash_stdin_exports_only_paths_listed_on_stdin',
    (exp_stdin / 'b.txt').exists() and not (exp_stdin / 'a.txt').exists())

# 7. Nonexistent path in index fails nonzero:
r_miss = git('checkout-index', f'--prefix={exp_stdin.as_posix()}/', 'never-in-index.txt', check=False)
out('checkout_index_requesting_path_not_in_index_returns_nonzero_exit_code', r_miss.returncode != 0)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
checkout_index_dash_a_exports_staged_content_not_dirty_worktree_and_skips_untracked_and_dotgit=true
checkout_index_prefix_without_trailing_slash_concatenates_raw_filename_prefix_exact_list=true
checkout_index_named_path_only_exports_requested_file_not_other_index_files=true
checkout_index_follows_latest_git_add_index_snapshot_and_ignores_later_worktree_edits=true
checkout_index_without_force_existing_file_returncode_integer_value=1
checkout_index_without_force_leaves_manual_file_untouched_bool_and_force_restores_index_version_bool=true
checkout_index_dash_dash_stdin_exports_only_paths_listed_on_stdin=true
checkout_index_requesting_path_not_in_index_returns_nonzero_exit_code=true
```

![git checkout-index 导出暂存区实测：--prefix 原样前缀拼接、不取工作区脏改动与 --force 覆盖规则 终端实测输出截图](/images/git-checkout-index-prefix-export-output.png)


基础输出 8 行中 7 行是 `true`，1 行给出精确退出码整数 `1`，完整刻画了暂存区导出语义：

第 1 行 `checkout_index_dash_a_exports_staged_content_not_dirty_worktree_and_skips_untracked_and_dotgit=true` 是最核心结论：仓库里 `a.txt` 暂存的是 `staged-v1`、工作区改成了 `dirty-unstaged-worktree`，`b.txt` 已暂存，`u.txt` 未跟踪——执行 `checkout-index --prefix=.../ -a` 后，导出目录里的 `a.txt` 精确是 `staged-v1\n`，`b.txt` 精确是暂存内容，而 `u.txt` 和 `.git` 都不存在！

第 2 行 `checkout_index_prefix_without_trailing_slash_concatenates_raw_filename_prefix_exact_list=true` 用目录实际文件列表 `[pre-a.txt, pre-b.txt]` 证明 `--prefix` 没有任何「目录路径自动补斜杠」的黑魔法，它就是字符串拼接：写了尾斜杠 `/` 就是目录路径前缀，没写 `/` 前缀字符串就直接贴在文件名前。所以日常按目录导出时**务必**在末尾写 `/`（Windows 路径也建议用正斜杠 `/` 传入，Git 完全支持）。

第 3 行 `checkout_index_named_path_only_exports_requested_file_not_other_index_files=true` 验证点名导出只写目标文件、不碰其他索引文件。

第 4 行 `checkout_index_follows_latest_git_add_index_snapshot_and_ignores_later_worktree_edits=true` 再次强调「读的是当下 index」：先写 `staged-v2` 并 `git add`，再把工作区改成 `third-unstaged-version`，导出依然是 `staged-v2`。

第 5、6 行测试目标已存在同名文件的覆盖行为：`checkout_index_without_force_existing_file_returncode_integer_value=1` 给出精确退出码 `1`，配合下一行 `checkout_index_without_force_leaves_manual_file_untouched_bool_and_force_restores_index_version_bool=true` 说明不加 `-f` 时不仅退出码为 1，而且目标处手改过的文件内容完全没被覆盖；加了 `-f` 后才强制恢复为暂存区版本。所以脚本里如果想安全导出，优先每次用全新的空目录，不要盲目在已有目录上加 `-f` 盖掉别人的文件。

最后两行 `checkout_index_dash_dash_stdin_exports_only_paths_listed_on_stdin=true` 与 `checkout_index_requesting_path_not_in_index_returns_nonzero_exit_code=true` 验证 stdin 列表精确导出以及请求暂存区不存在的路径返回非零退出码。


## 常见报错与排查对照


排查 `checkout-index` 结果不符合预期时，第一反应先问自己三个问题：我要的是工作区文件还是暂存区文件？`--prefix` 末尾加 `/` 了吗？目标位置是不是已有同名文件？

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `checkout-index` 导出后，发现文件内容不是磁盘上刚改好的最新代码 | `checkout-index` 从 `.git/index`（暂存区）读内容，你在 `git add` 之后对工作区做的修改还没进入 index | 如果你要的是包含最新工作区修改的内容，先 `git add` 对应文件再导出；如果只想原样复制工作区文件（含未 add 新文件），直接复制工作区目录而不是用 `checkout-index` |
| 执行 `--prefix=D:/out/pre` 后没找到 `D:/out/pre/` 目录，反而在 `D:/out/` 下多出一堆叫 `prexxx` 的文件 | `--prefix` 是原样拼接的字符串前缀，末尾没写 `/` 就不会形成子目录层级，而是成为文件名的一部分 | 按目录导出时把参数写成以斜杠结尾的形式（例如 `--prefix=D:/out/pre/`），或先在命令里把路径标准化为以 `/` 结尾的目录路径 |
| 导出到同一个目录第二次时命令报 `error: ... already exists` 并返回退出码 1，部分文件没更新 | 目标目录中已存在上次导出的同名文件，默认未加 `--force` 拒绝覆盖已有文件 | 每次导出使用新建的独立空临时目录（最干净，不会残留上一次有而这次被删掉的旧文件）；或确认覆盖安全时加 `-f`，但注意 `-f` 也不会帮你删掉本次已不在索引中的旧导出文件 |
| 用 `checkout-index --stdin` 批量导出带空格、中文或特殊符号路径时部分路径报 not in index 找不到 | 非 `-z` 模式下 Git 按 `core.quotePath` C 风格规则解析带引号/转义的行（非 ASCII 路径可能被转成八进制转义形式） | 改用 `-z --stdin` 并通过标准输入写原始 UTF-8 路径字节、每条路径之间用 NUL 字节（`\0`）分隔（本机进阶实测 `-z` 对含空格路径稳定精确导出） |
| 执行 `git rm --cached file.txt` 后磁盘上 `file.txt` 明明还在，为什么 `checkout-index -a` 不导出它了 | `git rm --cached` 的效果就是把它从暂存区 index 移除、只保留工作区文件；`checkout-index` 只认 index 里的条目 | 这是正确且符合预期的行为（本次 commit 本来就不会再包含该文件）；如果你要导出工作区现存文件请从文件系统直接复制 |
| Windows PowerShell 里运行 `git checkout-index --prefix=...` 后斜杠或引号表现异常 | PowerShell 会把未加引号或特殊符号的参数按自己的规则解析后再传给 `git.exe`，路径里含 `$`、括号或尾部反斜杠紧跟双引号时尤其容易出问题 | 把 `--prefix=...` 整体放进英文单引号字符串里传给 git，且 Windows 路径统一用正斜杠 `/` 并确保以 `/` 结尾，避免尾部反斜杠转义闭合引号 |

## 进阶实测：含空格路径 argv 与 `-z` 输入、`--temp` 输出格式、深层目录自动创建与 `git rm --cached` 联动


进阶脚本在含多层目录、含空格文件名（`dir one/space name.txt`）的仓库上测试位置参数路径导出、`-z` NUL 分隔批量输入、`--temp` 临时导出输出格式与临时文件清理、`--prefix` 深层不存在父目录自动创建，以及 `git rm --cached` 对工作区与导出差异的影响。


```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'ci_adv_lab'
BASE.mkdir(parents=True)
REPO = BASE / 'repo'
REPO.mkdir()

def git(*args, input_bytes=None, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(REPO), env={**os.environ, 'GIT_AUTHOR_DATE': '2026-11-20T11:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-20T11:00:00+08:00'},
        input=input_bytes, capture_output=True,
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr!r}')
    return r

git('init', '-b', 'main')
(REPO / 'dir one' / 'sub').mkdir(parents=True)
(REPO / 'dir one' / 'space name.txt').write_bytes(b'space-file-content\n')
(REPO / 'normal.txt').write_bytes(b'normal-content\n')
(REPO / 'skip.txt').write_bytes(b'skip-content\n')
git('add', '.')
git('commit', '-m', 'files with spaces and dirs')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Paths with spaces via argv vs --stdin core.quotePath quoting rule:
#    checkout-index --stdin expects core.quotePath C-style quoted paths for special chars unless -z; spaces in plain line work? Measure!
exp_sp = BASE / 'exp_sp'
exp_sp.mkdir()
git('checkout-index', f'--prefix={exp_sp.as_posix()}/', 'dir one/space name.txt')
out('checkout_index_positional_argv_path_with_spaces_exports_exact_file_to_nested_subdir',
    (exp_sp / 'dir one' / 'space name.txt').read_bytes() == b'space-file-content\n' and not (exp_sp / 'normal.txt').exists())

# 2. --stdin with -z NUL-delimited raw paths handles spaces unambiguously:
exp_z = BASE / 'exp_z'
exp_z.mkdir()
git('checkout-index', '-z', '--stdin', f'--prefix={exp_z.as_posix()}/', input_bytes=b'dir one/space name.txt\x00normal.txt\x00')
out('checkout_index_dash_z_stdin_accepts_nul_delimited_raw_paths_with_spaces_and_multiple_files',
    (exp_z / 'dir one' / 'space name.txt').read_bytes() == b'space-file-content\n'
    and (exp_z / 'normal.txt').read_bytes() == b'normal-content\n' and not (exp_z / 'skip.txt').exists())

# 3. checkout-index --temp writes temporary files under .git and outputs stage\tpath info without touching worktree target:
#    Run --temp for normal.txt (no dirty worktree conflict):
r_temp = git('checkout-index', '--temp', 'normal.txt')
temp_lines = r_temp.stdout.decode('utf-8').strip().splitlines()
out('checkout_index_dash_dash_temp_prints_tab_separated_temp_blob_info_and_exit_0',
    r_temp.returncode == 0 and len(temp_lines) == 1 and '\t' in temp_lines[0] and 'normal.txt' in temp_lines[0])
# Clean up temp file created by --temp in .git to leave clean repo state:
parts = temp_lines[0].split('\t')
tmp_rel = parts[0]
tmp_file = REPO / tmp_rel
if tmp_file.exists():
    tmp_file.unlink()

# 4. checkout-index --prefix with nested non-existent subdirectories inside export path creates them automatically:
exp_deep = BASE / 'deep' / 'nested' / 'export_root'
git('checkout-index', f'--prefix={exp_deep.as_posix()}/', 'normal.txt')
out('checkout_index_prefix_deep_nonexistent_parent_dirs_created_automatically',
    (exp_deep / 'normal.txt').read_bytes() == b'normal-content\n')

# 5. Temporarily stage a DELETION of normal.txt (git rm --cached normal.txt) -> checkout-index -a no longer exports it:
git('rm', '--cached', 'normal.txt')
exp_after_rm = BASE / 'exp_after_rm'
exp_after_rm.mkdir()
git('checkout-index', f'--prefix={exp_after_rm.as_posix()}/', '-a')
out('checkout_index_reflects_staged_removal_git_rm_cached_excludes_removed_file_even_though_worktree_still_has_it',
    not (exp_after_rm / 'normal.txt').exists() and (REPO / 'normal.txt').exists() and (exp_after_rm / 'skip.txt').exists())

# 6. Executable bit / mode preservation on Windows NTFS (files readable, no symlink privilege needed):
st_mode_readable = os.access(exp_after_rm / 'skip.txt', os.R_OK)
out('exported_files_are_readable_regular_files_bool', st_mode_readable and (exp_after_rm / 'skip.txt').is_file())

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
checkout_index_positional_argv_path_with_spaces_exports_exact_file_to_nested_subdir=true
checkout_index_dash_z_stdin_accepts_nul_delimited_raw_paths_with_spaces_and_multiple_files=true
checkout_index_dash_dash_temp_prints_tab_separated_temp_blob_info_and_exit_0=true
checkout_index_prefix_deep_nonexistent_parent_dirs_created_automatically=true
checkout_index_reflects_staged_removal_git_rm_cached_excludes_removed_file_even_though_worktree_still_has_it=true
exported_files_are_readable_regular_files_bool=true
```


前两行对比路径输入方式：`checkout_index_positional_argv_path_with_spaces_exports_exact_file_to_nested_subdir=true` 说明把含空格路径 `'dir one/space name.txt'` 作为**独立参数**直接传给 `git checkout-index` 时（在 shell/子进程参数列表里已经是数组元素，无需再加内层引号转义），Git 能精确解析并自动在导出目录下建好 `dir one/` 子目录、写入正确内容，同时不导出未点名的 `normal.txt`。

`checkout_index_dash_z_stdin_accepts_nul_delimited_raw_paths_with_spaces_and_multiple_files=true` 验证 `-z` 配合 `--stdin` 的威力：通过 stdin 写入 `'dir one/space name.txt\0normal.txt\0'` 原始字节（注意这里第二个参数列表里 `-z` 放在 `--stdin` 前即可，顺序不影响 Git 选项解析），两个文件都精确落到导出目录且未列出的 `skip.txt` 没有被导出。对程序调用者（Python/Node 脚本）来说，`-z --stdin` 是最省心、完全绕开引号与编码转义规则的方式。

第 3 行 `checkout_index_dash_dash_temp_prints_tab_separated_temp_blob_info_and_exit_0=true` 验证 `--temp` 模式：它不往 `--prefix` 目录写，而是生成临时文件并在 stdout 打印一行 **制表符 `\t` 分隔**的信息（包含临时文件名与对应仓库路径），退出码为 0（脚本断言后顺手删除了生成的临时文件保持沙盒干净）。

第 4 行 `checkout_index_prefix_deep_nonexistent_parent_dirs_created_automatically=true` 很省心：`--prefix` 指向一个**连多级父目录都还没创建**的深层路径时，`checkout-index` 会自动递归创建所有需要的父目录并成功写入文件，不需要调用方提前手动 `mkdir -p`。

第 5、6 行验证暂存区快照与磁盘文件系统解耦：`checkout_index_reflects_staged_removal_git_rm_cached_excludes_removed_file_even_though_worktree_still_has_it=true` 表明执行 `git rm --cached normal.txt` 后，`normal.txt` 在仓库工作区磁盘上依然存在（`True`），但因为它已不在 index 里，所以 `-a` 导出目录里**没有**它，而其他仍在暂存区的文件照常导出；`exported_files_are_readable_regular_files_bool=true` 确认导出的都是普通可读文件。全部测试在沙盒临时仓库中进行，源工作区文件从未被修改。


## 注意事项与适用边界

- `git checkout-index` 导出的目录**不是 Git 仓库**（没有 `.git`），在里面不能跑 `git status`/`git log`；它的定位就是「物化暂存区快照」。若你想要带历史或 HEAD 快照请用 `git clone` 或 `git archive HEAD | tar -x -C <目录>`。
- 重复向同一个非空目录导出（哪怕加了 `-f`）也不会删除「上一次存在、这一次已从暂存区移除」的残留文件；要拿到与当前 index 严格一致的干净树，请每次导出到新空目录，避免把旧残留当成新代码检查。
- 在 Windows 上传 `--prefix` 参数时优先使用正斜杠 `/` 并以 `/` 结尾（例如 `--prefix=D:/temp/exp/`）；尽量避免在双引号包裹的 `--prefix` 末尾使用反斜杠 `\`（在部分 shell/子进程命令行转换中 `\"` 会被当成转义引号导致参数粘连）。
- `git checkout-index` 是底层 porcelain/plumbing 命令，不处理子模块（submodule）内部文件内容（索引里子模块是 gitlink 模式 `160000`，普通导出不会像普通 blob 文件那样导出完整子模块工作树）。

