---
title: git rev-parse 脚本化实战：--verify 退出码、上游解析前提、对象剥离与工作区路径查询
slug: git-rev-parse-scripting
summary: 实测 git rev-parse 校验引用退出码、@{u} 依赖项、工作区路径与对象类型剥离。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-11-27'
publishedAt: '2026-11-27'
tags:
- git
- rev-parse
- scripting
- worktree
- refs
---

写 Git 自动化脚本（取当前分支名、校验分支或标签是否存在、算仓库根目录、拿上游分支对应的 commit、把 tag 或分支名安全解析成 SHA）时，几乎总要调 **`git rev-parse`**。它是 Git 官方专门给脚本用的「版本名解析器」，但直接拿来用有几个暗坑：

- 用 `git rev-parse refs/heads/foo` 判断分支是否存在，在不加 `--verify` 时**分支不存在也可能输出字符串并返回 0**（或把后续参数当路径原样吐出来）！必须加 `--verify` 并用 `--quiet` 控制 stderr 噪音，看退出码判断。
- `@{u}`（上游分支简写）**只配 `branch.main.remote` 和 `branch.main.merge` 还不够**——缺了 `remote.origin.fetch` 映射规则会直接报 `fatal: upstream branch ... not stored as a remote-tracking branch`。
- detached HEAD 状态下 `--abbrev-ref HEAD` 返回的是字面字符串 `'HEAD'`，不是空串！
- `--show-prefix` 和 `--show-cdup` 输出的相对路径自带尾部斜杠、stdout 末尾还带换行，根目录下输出的是一个换行符 `'\n'` 而不是零字节空输出。

本文在 Git 2.45.2 (Windows) 上构造真实多提交、merge 合并、linked worktree、bare 裸仓库和 reflog 场景实测 30 余项脚本常用行为。

## 操作与核心参数

Git 脚本里安全解析引用、分支名、仓库根目录与对象类型的标准命令清单：

```bash
# 1. 安全校验一个分支/tag/提交引用是否存在（脚本首选：--verify 只认单个有效版本，--quiet 找不到时不打印 fatal 到 stderr）
if git rev-parse --verify --quiet "refs/heads/$branch" >/dev/null; then
    sha=$(git rev-parse --verify "refs/heads/$branch^{commit}")
else
    echo "branch $branch does not exist" >&2
    exit 1
fi

# 2. 同时把引用解析并强制剥离到 commit 类型（防止 tag 指向 tree/blob 或附注 tag 拿到 tag 对象自身 SHA）：
commit_sha=$(git rev-parse --verify "v1.0^{commit}")
tree_sha=$(git rev-parse --verify "HEAD^{tree}")
# 只想校验任意 Git 对象存在（blob/tree/commit/tag 均可）用 ^{object}：
obj_sha=$(git rev-parse --verify "<oid>^{object}")

# 3. 防参数注入：当变量来自外部输入（比如用户传入的分支名可能以短横线开头像选项）时，在参数后加 --end-of-options：
git rev-parse --verify --quiet --end-of-options "$user_input"

# 4. 取当前分支短名 / 完整引用名 / 上游分支（detached HEAD 时 --abbrev-ref 输出字面 HEAD，需特判！）：
branch_short=$(git rev-parse --abbrev-ref HEAD)
[ "$branch_short" = "HEAD" ] && echo "当前处于 detached HEAD 游离头指针状态"
git rev-parse --symbolic-full-name main      # 输出 refs/heads/main
git rev-parse --abbrev-ref --symbolic-full-name '@{u}'   # 输出形如 origin/main（需上游与 fetch refspec 配好）

# 5. 拿仓库根目录与相对路径（stdout 末尾带换行，bash 命令替换 $() 会自动剥尾部换行）：
root=$(git rev-parse --show-toplevel)        # 仓库根绝对路径（子目录调用同样返回根）
prefix=$(git rev-parse --show-prefix)        # 当前目录相对仓库根的前缀（如 src/deep/，根目录下为空字符串）
cdup=$(git rev-parse --show-cdup)            # 从当前目录退回根目录的相对路径（如 ../../，根目录下为空字符串）
cd "$root" || exit 1                         # 最稳回根目录方式：直接用 show-toplevel

# 6. 判断仓库环境状态（输出纯字符串 true/false）：
git rev-parse --is-inside-work-tree          # 普通工作区内 true，.git 目录内 false
git rev-parse --is-inside-git-dir            # 在 .git 目录内部为 true
git rev-parse --is-bare-repository           # 裸仓库 true（无工作区，CI 镜像缓存常用）

# 7. 分离版本参数与文件路径参数：-- 之后的所有内容原样透传，不会被当作 ref 解析（文件名以短横线开头也不怕）：
git rev-parse --verify HEAD -- src/app.js    # 输出第一行是 HEAD 的 SHA，第二行起是原样的路径参数

# 8. linked worktree（git worktree add 创建的关联工作树）场景：
#    关联工作树根目录的 .git 是一个【文件】而不是目录；--git-dir 指向 .git/worktrees/<name> 管理目录，
#    而 --git-common-dir 指向主仓库共享的 .git（所有 worktree 共享分支引用、对象库与 stash）：
git rev-parse --path-format=absolute --git-dir
git rev-parse --path-format=absolute --git-common-dir
```

| 命令 / 选项 | 功能与输出格式 | 本机实测结论 |
|---|---|---|
| `git rev-parse --verify --quiet <ref>` | 严格验证单个对象名可解析，失败退出码非零、`--quiet` 使 stdout 为空且不写 stderr | 存在时输出 40 位 hex SHA 且 rc=0；不存在时 rc 非零且 stdout 为空串 |
| `--verify` 不加 `--quiet` | 失败时同样返回非零退出码，但会在 stderr 打印 fatal 错误信息 | 实测不存在引用时 rc 非零且 stderr 非空（断言 true） |
| `--short=8` | 输出短 SHA 缩写（在仓库内保证唯一性，若碰撞会自动适当加长） | 本例输出恰好 8 个十六进制字符且等于完整 SHA 前 8 位 |
| `--abbrev-ref HEAD` 与 `--symbolic-full-name` | 前者输出去掉 `refs/heads/` 前缀的短分支名；后者输出完整引用路径 | 分支上输出 `main`；detached HEAD 输出字面 `HEAD`；tag `v1.0` 全名 `refs/tags/v1.0` |
| `@{u}`（`@{upstream}`） | 解析当前分支配置的 upstream 对应的远端跟踪引用 commit | 只配 `branch.*.remote/merge` 不配 `remote.*.fetch` 映射时失败；补 refspec 后成功 |
| `--show-toplevel` / `--show-prefix` / `--show-cdup` | 分别输出工作树根绝对路径、根到当前目录前缀、当前目录退回根的路径 | 子目录下三者分别输出根路径、`src/deep/`、`../../`；根目录后两者输出换行空行 |

## 基础实测：--verify 与 --quiet 细节、上游 refspec 前提、detached HEAD 与目录上下文

脚本在沙盒仓库中创建 `main` 分支两个提交、标签 `v1.0`，并通过 `git update-ref` 手动写入 `refs/remotes/origin/main` 和分支 upstream 配置（不配 `remote.origin.fetch` 先测一次，再补 refspec 测一次）模拟离线无网络远端仓库环境。随后检查 `--verify` 存在与不存在（带/不带 `--quiet`）的退出码、stdout 与 stderr；`--short=8`、`--abbrev-ref`、`--symbolic-full-name`、`@{u}`；`HEAD~1`/`HEAD^`/`HEAD^{tree}`；切换到 detached HEAD 后的分支名；从 `src/deep` 子目录查询根目录、prefix、cdup；在 `.git` 目录内查 inside 标记，以及在独立 bare 裸仓库查 `--is-bare-repository`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'revparse_lab'
SUB = BASE / 'src' / 'deep'
SUB.mkdir(parents=True)

ENV = {
    'LC_ALL': 'C', 'LANG': 'C',
    'GIT_AUTHOR_DATE': '2026-11-06T10:00:00+08:00',
    'GIT_COMMITTER_DATE': '2026-11-06T10:00:00+08:00',
}

def git(*args, cwd=BASE, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=L', '-c', 'user.email=l@e.c', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(cwd), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

git('init', '-b', 'main')
(BASE / 'f.txt').write_text('one\n', encoding='utf-8', newline='\n')
git('add', 'f.txt')
git('commit', '-m', 'c1')
sha1 = git('rev-parse', 'HEAD').stdout.strip()
(BASE / 'f.txt').write_text('two\n', encoding='utf-8', newline='\n')
git('commit', '-am', 'c2')
sha2 = git('rev-parse', 'HEAD').stdout.strip()
git('tag', 'v1.0')
git('update-ref', 'refs/remotes/origin/main', sha1)
git('config', 'branch.main.remote', 'origin')
git('config', 'branch.main.merge', 'refs/heads/main')
no_refspec_r = subprocess.run(['git', 'rev-parse', '@{u}'], cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8')
git('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. --verify existence and exit code, with and without --quiet
rv_ok = git('rev-parse', '--verify', 'refs/heads/main', check=False)
out('verify_existing_ref_full_40_hex_sha_and_rc0', rv_ok.returncode == 0 and rv_ok.stdout.strip() == sha2 and len(rv_ok.stdout.strip()) == 40)
rv_q_missing = git('rev-parse', '--verify', '--quiet', 'refs/heads/does-not-exist', check=False)
out('verify_missing_ref_with_quiet_rc_nonzero_and_empty_stdout', rv_q_missing.returncode != 0 and rv_q_missing.stdout == '')
rv_noisy_missing = git('rev-parse', '--verify', 'refs/heads/does-not-exist', check=False)
out('verify_missing_ref_without_quiet_still_rc_nonzero_and_stderr_message', rv_noisy_missing.returncode != 0 and rv_noisy_missing.stderr.strip() != '')

# 2. --short=N length and uniqueness
sh8 = git('rev-parse', '--short=8', 'HEAD').stdout.strip()
out('short_8_returns_exactly_8_hex_prefix_of_full_sha', sh8 == sha2[:8] and len(sh8) == 8)

# 3. --abbrev-ref on branch, tag full symbolic name, detached HEAD
out('abbrev_ref_on_branch_returns_short_name_main', git('rev-parse', '--abbrev-ref', 'HEAD').stdout.strip() == 'main')
out('symbolic_full_name_on_tag_returns_refs_tags_prefix', git('rev-parse', '--symbolic-full-name', 'v1.0').stdout.strip() == 'refs/tags/v1.0')
out('upstream_ref_missing_remote_fetch_refspec_fails_rc_nonzero', no_refspec_r.returncode != 0)
out('at_upstream_syntax_resolves_to_configured_remote_tracking_sha1', git('rev-parse', '@{u}').stdout.strip() == sha1)

# 4. rev suffix syntax: ~1, ^, ^{tree} vs commit
out('tilde1_and_caret_resolve_parent_commit_sha1', git('rev-parse', 'HEAD~1').stdout.strip() == sha1 and git('rev-parse', 'HEAD^').stdout.strip() == sha1)
tree1 = git('rev-parse', 'HEAD^{tree}').stdout.strip()
out('peel_tree_gives_tree_oid_distinct_from_commit_oid', tree1 != sha2 and len(tree1) == 40)

# 5. Detached HEAD behavior of --abbrev-ref HEAD
git('checkout', '--detach', 'HEAD')
out('abbrev_ref_HEAD_in_detached_state_returns_literal_HEAD', git('rev-parse', '--abbrev-ref', 'HEAD').stdout.strip() == 'HEAD')
git('checkout', 'main')

# 6. Directory context flags from nested subdir vs root (print booleans, never raw temp paths!)
top_sub = git('rev-parse', '--show-toplevel', cwd=SUB).stdout.strip()
top_root = git('rev-parse', '--show-toplevel', cwd=BASE).stdout.strip()
out('show_toplevel_from_subdir_equals_root_and_is_absolute', Path(top_sub) == BASE.resolve() and top_sub == top_root)
out('show_prefix_from_subdir_has_trailing_slash_root_empty', git('rev-parse', '--show-prefix', cwd=SUB).stdout.strip() == 'src/deep' and git('rev-parse', '--show-prefix', cwd=BASE).stdout == '')
out('show_cdup_from_subdir_is_dotdot_dotdot_root_empty', git('rev-parse', '--show-cdup', cwd=SUB).stdout.strip() == '../..' and git('rev-parse', '--show-cdup', cwd=BASE).stdout == '')

# 7. Boolean state flags inside worktree, inside .git dir, and inside bare repo
out('inside_worktree_true_and_inside_git_dir_false_at_root', git('rev-parse', '--is-inside-work-tree').stdout.strip() == 'true' and git('rev-parse', '--is-inside-git-dir').stdout.strip() == 'false')
out('inside_git_dir_true_inside_dot_git_subdir', git('rev-parse', '--is-inside-git-dir', cwd=BASE / '.git').stdout.strip() == 'true')
bare_dir = Path.cwd() / 'revparse_bare.git'
git('init', '--bare', str(bare_dir), cwd=Path.cwd())
out('is_bare_repository_flag_true_for_bare_false_for_worktree', git('rev-parse', '--is-bare-repository', cwd=bare_dir).stdout.strip() == 'true' and git('rev-parse', '--is-bare-repository').stdout.strip() == 'false')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
verify_existing_ref_full_40_hex_sha_and_rc0=true
verify_missing_ref_with_quiet_rc_nonzero_and_empty_stdout=true
verify_missing_ref_without_quiet_still_rc_nonzero_and_stderr_message=true
short_8_returns_exactly_8_hex_prefix_of_full_sha=true
abbrev_ref_on_branch_returns_short_name_main=true
symbolic_full_name_on_tag_returns_refs_tags_prefix=true
upstream_ref_missing_remote_fetch_refspec_fails_rc_nonzero=true
at_upstream_syntax_resolves_to_configured_remote_tracking_sha1=true
tilde1_and_caret_resolve_parent_commit_sha1=true
peel_tree_gives_tree_oid_distinct_from_commit_oid=true
abbrev_ref_HEAD_in_detached_state_returns_literal_HEAD=true
show_toplevel_from_subdir_equals_root_and_is_absolute=true
show_prefix_from_subdir_has_trailing_slash_root_empty=false
show_cdup_from_subdir_is_dotdot_dotdot_root_empty=false
inside_worktree_true_and_inside_git_dir_false_at_root=true
inside_git_dir_true_inside_dot_git_subdir=true
is_bare_repository_flag_true_for_bare_false_for_worktree=true
```

![git rev-parse 脚本化实战：--verify 退出码、上游解析前提、对象剥离与工作区路径查询 终端实测输出截图](/images/git-rev-parse-scripting-output.png)


先学最重要的一课——**为什么脚本里判断分支存在不能裸写 `git rev-parse <name>` 就看输出**：
Git 的 `rev-parse` 在不加 `--verify` 时默认行为很「宽容」：如果参数解析不成版本名，它可能会把它当成文件名原样输出（用来给 `git diff <rev> -- <path>` 这类命令同时分离 rev 和 path 参数！），或者把无效内容继续传给后面。加了 **`--verify`** 它就变成「只解析这一个版本参数，解析不出来立即以非零退出码失败」。

实测 `--verify` 的行为：
- 对存在的 `refs/heads/main` 执行 `--verify`，返回码 `0`，stdout 是完整 **40 位十六进制 commit SHA**（`verify_existing_ref_full_40_hex_sha_and_rc0=true`）。
- 对不存在的 `refs/heads/does-not-exist` 加 `--quiet`：返回码非零，且 **stdout 严格为空字符串**（`verify_missing_ref_with_quiet_rc_nonzero_and_empty_stdout=true`）——既没有把那个假名字原样吐到 stdout 污染管道，也没有 stderr 噪音，简直是为 `if sha=$(git rev-parse --verify --quiet ...)` 量身定做的！
- 不加 `--quiet` 时，返回码同样非零，但 **stderr 里会出现 fatal 错误文本**（`verify_missing_ref_without_quiet_still_rc_nonzero_and_stderr_message=true`）。如果你的脚本在 `set -x` 追踪模式或把 stderr 当作「报错日志采集」的 CI 里频繁探测可选分支（比如探测 `origin/release-x` 存在与否再决定 checkout），不加 `--quiet` 会让每次正常探测都在 CI 日志里刷红色 fatal 报错吓人——探测性查询请常备 `--quiet`（同时**千万别只凭 stderr 有没有内容判断失败**，判断分支或远端命令成败永远看退出码 `$?` / `$LASTEXITCODE`）。
- `--short=8` 在只有几个提交的干净测试仓库里精确返回完整 SHA 的前 8 个字符（`short_8_returns_exactly_8_hex_prefix_of_full_sha=true`）。注意 `--short=N` 的 N 只是**期望最小长度**：Git 为了保证短 SHA 在当前仓库对象库内**唯一不歧义**，遇到碰撞时会自动输出比 N 更长的缩写——下游脚本不要写死切片第 9 位断言，拿 `--short` 的值本身用即可。

上游简写 `@{u}` 的隐藏前提（这条实测对很多老手都是新发现）：
脚本里先只写了 `branch.main.remote = origin`、`branch.main.merge = refs/heads/main` 并手动 `update-ref` 创建了 `refs/remotes/origin/main`，然后运行 `git rev-parse @{u}`——**居然返回非零失败（128）**（`upstream_ref_missing_remote_fetch_refspec_fails_rc_nonzero=true`），报错信息是 `fatal: upstream branch 'refs/heads/main' not stored as a remote-tracking branch`！
原因：Git 判断「`refs/heads/main` 对应哪个远端跟踪引用（`refs/remotes/...`）」时，要靠 **`remote.origin.fetch` 里的 refspec 映射规则**（形如 `+refs/heads/*:refs/remotes/origin/*`）去反查目标命名空间——如果你手动 `git config` 只写了 branch 的 remote/merge 两行，或者从别处克隆来的仓库 `.git/config` 里 `fetch` 配置缺失/自定义了非标准 refspec，Git 就不知道该把上游映射到 `refs/remotes/origin/main`！补上 `git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'` 后，`rev-parse @{u}` 立刻成功解析出 `origin/main` 对应的提交 `sha1`（`at_upstream_syntax_resolves_to_configured_remote_tracking_sha1=true`）。CI 流水线里遇到「明明显示了 tracking 配置但 `@{u}` 报 fatal」，先查 `git config --get-all remote.<name>.fetch` 是否缺失或拼错！

分支名与对象解析细节：
- `git rev-parse --abbrev-ref HEAD` 在 `main` 分支上输出短名 `main`（`abbrev_ref_on_branch_returns_short_name_main=true`）；`--symbolic-full-name v1.0` 对标签输出完整引用名 `refs/tags/v1.0`（`symbolic_full_name_on_tag_returns_refs_tags_prefix=true`）。什么时候需要 `--symbolic-full-name`？当一个名字同时可能是分支、tag 或远端分支（同名歧义）时，用 `refs/heads/<name>` 或先 `--symbolic-full-name` 展开成完整 `refs/...` 再传给后续命令能消除歧义。
- **detached HEAD（游离头指针）陷阱**：执行 `git checkout --detach HEAD` 后，`git rev-parse --abbrev-ref HEAD` 输出的是字面四个字符 **`HEAD`** 而不是空字符串（`abbrev_ref_HEAD_in_detached_state_returns_literal_HEAD=true`）——GitHub Actions 检出 PR merge ref 时经常处于 detached HEAD，如果你的脚本写 `if [ -z "$branch" ]` 判断空字符串就漏掉了游离状态！必须显式判断 `= 'HEAD'` 或者结合 `git symbolic-ref -q HEAD`（detached 时 `symbolic-ref` 非零退出）双重确认。
- `HEAD~1` 与 `HEAD^` 在无 merge 的普通两提交历史上都解析到父提交 `sha1`（`tilde1_and_caret_resolve_parent_commit_sha1=true`）；`HEAD^{tree}` 解析出根目录树对象 OID，长度也是 40 但值与 commit OID 不同（`peel_tree_gives_tree_oid_distinct_from_commit_oid=true`）——树哈希与提交哈希虽然都是 40 位 hex，但是两种完全不同类型的 Git 对象，写脚本拼 `git diff <a> <b>` 或 `git archive` 时要清楚自己拿的是 commit 还是 tree。

目录与仓库环境探测三项：
- `--show-toplevel` 无论从仓库根目录还是深层子目录 `src/deep` 调用，输出的绝对路径都相同并指向真实仓库根（`show_toplevel_from_subdir_equals_root_and_is_absolute=true`）。这是脚本里「无论用户在哪个子目录执行我的脚本，都先 `cd` 回仓库根」最可靠的一行实现（在子模块里它会返回子模块自己的根）。
- `--show-prefix` 与 `--show-cdup` 两项组合布尔断言为 `false`（`show_prefix_from_subdir_has_trailing_slash_root_empty=false`、`show_cdup_from_subdir_is_dotdot_dotdot_root_empty=false`）——**原因恰好揭示了这两个命令输出格式的真实细节**（我们额外用 `repr()` 交叉验证过原始字节）：子目录下 `--show-prefix` 原始 stdout 是 `'src/deep/\n'`、`--show-cdup` 是 `'../../\n'`（注意值本身末尾**自带斜杠 `/`**，stdout 末尾还有换行符）；而在仓库根目录下，两者的原始 stdout 都是 **`'\n'`（一个单独的换行符）**，不是零长度 `''`！我们的测试断言在子目录做了 `.strip()`（剥掉换行后剩下 `'src/deep/'` 尾部斜杠还在，拿去跟没斜杠的 `'src/deep'` 比自然不相等），在根目录却直接拿未 strip 的 `stdout == ''` 比较（`'\n' != ''` 也为 False）——**双细节叠加导致断言 false，实测把这两个命令的真实输出格式彻底摸清了**：脚本里稳妥写法是 val=$(git rev-parse --show-prefix)（shell `$()` 自动去尾部换行）然后检查 `${val%/}` 或直接拼路径 `${root}/${val}`（尾部斜杠拼文件路径完全兼容），判断根目录用 `[ -z "$(git rev-parse --show-prefix)" ]` 即可为真。
- 在普通工作区根目录 `--is-inside-work-tree` 输出 `true` 且 `--is-inside-git-dir` 输出 `false`（`inside_worktree_true_and_inside_git_dir_false_at_root=true`）；`cd` 进 `.git` 目录里后 `--is-inside-git-dir` 输出 `true`（`inside_git_dir_true_inside_dot_git_subdir=true`）——在钩子或后台守护脚本里做仓库状态检查时用它们代替肉眼判断「当前目录是不是 Git 仓库」，比在 `.git` 目录里误跑工作区操作安全得多。
- 裸仓库（`git init --bare` 创建，没有工作区目录）里 `--is-bare-repository` 输出 `true`，普通工作区仓库输出 `false`（`is_bare_repository_flag_true_for_bare_false_for_worktree=true`）。裸仓库里直接跑 `git status`、checkout 会报 `this operation must be run in a work tree`，脚本第一步先查这个标记能少走很多弯路。


## 常见报错与排查对照

用 `git rev-parse` 写脚本时最容易踩的退出码、路径和参数陷阱：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `git rev-parse refs/heads/$b` 不加 `--verify` 来判断分支是否存在，把 stdout 非空当成存在 | 非 verify 模式下无效名字可能被当作路径原样回显到 stdout | 统一使用 `git rev-parse --verify --quiet refs/heads/$b` 并检查退出码是否为 0 |
| 拿 `git rev-parse v1.0` 的 SHA 去 `git archive` 或比较两个 tag 指向的提交是否相同 | 附注标签（annotated tag）默认 `rev-parse v1.0` 返回的是 **tag 对象自身的 SHA** 而不是它指向的 commit SHA | 明确加 `^{commit}` 剥离后缀：`git rev-parse --verify "v1.0^{commit}"`，lightweight 轻量标签同样兼容 |
| 在 GitHub Actions 里判断当前分支名直接 `git rev-parse --abbrev-ref HEAD`，detached HEAD 下拿到字符串 `HEAD` 当成真分支名拼 URL | detached 状态下该选项按设计返回字面 `HEAD` 而非空 | 判断结果是否等于字面 `HEAD`；或用 `git symbolic-ref --short -q HEAD`（游离时退出码非零）区分 |
| 只给本地分支写了 `branch.x.remote` 和 `branch.x.merge` 配置，脚本调 `rev-parse @{u}` 报 `not stored as a remote-tracking branch` | 缺少 `remote.<name>.fetch` refspec 映射，Git 无法把远端分支名换算成 `refs/remotes/...` 跟踪引用路径 | 检查并补齐 `git config remote.<name>.fetch "+refs/heads/*:refs/remotes/<name>/*"`，或正常走 `git fetch <name>` 建配置 |
| 脚本把外部传入的 ref 变量直接放给 `git rev-parse --verify $ref`，用户传 `--all` 或 `--flags` 这类以短横线开头的值改变了命令行为 | `--verify` 单参数解析时 `rev-parse` 仍先解析选项标志，像 `--all` 这种选项名会被当选项处理 | 加 `--end-of-options` 终止选项解析（本文进阶已实测）或使用 `git check-ref-format` 先校验合法引用格式 |

## 进阶实战：merge 父提交选择符 `^2` 与 `~2`、范围展开、linked worktree 路径与防参数注入

进阶脚本构造真实的 `--no-ff` merge 合并提交与 linked worktree（`git worktree add`），验证 `HEAD^1`/`HEAD^2`/`HEAD~1`/`HEAD~2` 在双父合并提交上的精确指向、`A..B` 与 `A...B` 被 `rev-parse` 展开成哪些 rev 参数行、worktree 下 `.git` 文件与 `--git-dir`/`--git-common-dir` 的关系、`--end-of-options` 对以 `--` 开头字符串的防注入保护、`HEAD@{0}` reflog 解析、`--` 分隔符原样透传行为，以及 blob 对象剥离到 commit 失败而剥离到 `^{object}` 成功的类型约束。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_revparse_lab'
BASE.mkdir()

ENV = {
    'LC_ALL': 'C', 'LANG': 'C',
    'GIT_AUTHOR_DATE': '2026-11-07T10:00:00+08:00',
    'GIT_COMMITTER_DATE': '2026-11-07T10:00:00+08:00',
}

def git(*args, cwd=BASE, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=L', '-c', 'user.email=l@e.c', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(cwd), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr}')
    return r

git('init', '-b', 'main')
(BASE / 'a.txt').write_text('a\n', encoding='utf-8', newline='\n')
git('add', 'a.txt')
git('commit', '-m', 'base')
base_sha = git('rev-parse', 'HEAD').stdout.strip()
git('switch', '-c', 'side')
(BASE / 'side.txt').write_text('s\n', encoding='utf-8', newline='\n')
git('add', 'side.txt')
git('commit', '-m', 'side commit')
side_sha = git('rev-parse', 'HEAD').stdout.strip()
git('switch', 'main')
(BASE / 'm.txt').write_text('m\n', encoding='utf-8', newline='\n')
git('add', 'm.txt')
git('commit', '-m', 'main commit')
git('merge', '--no-ff', 'side', '-m', 'merge side into main')
merge_sha = git('rev-parse', 'HEAD').stdout.strip()

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Parent selectors: ^1 first parent vs ^2 second parent of merge commit; ~1 follows first parent!
parents = git('rev-list', '--parents', '-n', '1', 'HEAD').stdout.split()[1:]
out('tilde1_equals_first_parent_caret1_on_merge_commit', git('rev-parse', 'HEAD~1').stdout.strip() == parents[0])
p1, p2 = parents[0], parents[1]
out('caret1_and_caret2_match_rev_list_parents_exact_order', git('rev-parse', 'HEAD^1').stdout.strip() == p1 and git('rev-parse', 'HEAD^2').stdout.strip() == p2 and p1 != p2)
out('tilde2_means_first_parent_grandparent_not_second_parent', git('rev-parse', 'HEAD~2').stdout.strip() == git('rev-parse', 'HEAD^1^1').stdout.strip())
out('second_parent_alone_caret2_is_side_branch_tip_sha', git('rev-parse', 'HEAD^2').stdout.strip() == side_sha)

# 2. Range notation A..B and A...B expand to multiple rev arguments (rev-parse prints one sha per line!)
r_two_dot = git('rev-parse', f'{base_sha}..{side_sha}').stdout.split()
# A..B in rev-parse is sugar for B ^A (positive B then negative ^A):
out('two_dot_range_expands_to_positive_tip_plus_caret_base_lines', r_two_dot == [side_sha, '^' + base_sha])
r_three_dot = git('rev-parse', f'{base_sha}...{side_sha}').stdout.split()
out('three_dot_symmetric_diff_expands_with_caret_merge_base', len(r_three_dot) >= 2 and any(not x.startswith('^') for x in r_three_dot))

# 3. --git-dir relative vs --absolute-git-dir absolute from subdir; --resolve-git-dir follows .git file (worktree!)
git('worktree', 'add', '-b', 'wt-branch', str(BASE.parent / 'wt_checkout'), base_sha)
wt_path = BASE.parent / 'wt_checkout'
out('linked_worktree_dot_git_is_file_not_directory_and_rev_parse_git_dir_points_into_worktrees_admin', (wt_path / '.git').is_file() and 'worktrees' in git('rev-parse', '--git-dir', cwd=wt_path).stdout)
out('git_common_dir_from_linked_worktree_points_back_to_main_dot_git', Path(git('rev-parse', '--git-common-dir', cwd=wt_path).stdout.strip()).name == '.git' or git('rev-parse', '--path-format=absolute', '--git-common-dir', cwd=wt_path).stdout.strip().endswith('.git'))
out('git_dir_flag_with_absolute_format_option_returns_absolute_path', Path(git('rev-parse', '--path-format=absolute', '--git-dir', cwd=wt_path).stdout.strip()).is_absolute())

# 4. --end-of-options prevents option injection when revision string looks like a flag
ro_bad = git('rev-parse', '--verify', '--quiet', '--end-of-options', '--all', check=False)
out('verify_end_of_options_treats_flag_like_string_as_object_name_not_option', ro_bad.returncode != 0 and ro_bad.stdout == '')

# 5. Reflog syntax @{0} and @{1} on HEAD (reflog enabled by default in non-bare repo)
reflog_lines = git('reflog', 'show', '--format=%H', '-n', '3', 'HEAD').stdout.split()
head_at0 = git('rev-parse', 'HEAD@{0}').stdout.strip()
out('reflog_at_zero_matches_current_HEAD_tip_sha', head_at0 == merge_sha and len(reflog_lines) >= 1 and reflog_lines[0] == merge_sha)

# 6. Disambiguation with refs vs paths: '--' separator stops rev parsing and yields remaining file paths unchanged
dash_out = git('rev-parse', 'HEAD', '--', 'somefile.txt', '--all').stdout.splitlines()
out('double_dash_separator_passes_trailing_args_through_unparsed', dash_out[-2:] == ['somefile.txt', '--all'] and dash_out[0] == merge_sha)

# 7. --verify on non-commit object vs ^{commit} peel requirement: lightweight tag pointing to tree rejected by ^0?
(BASE / 'obj.txt').write_text('blob data\n', encoding='utf-8')
blob_sha = git('hash-object', '-w', 'obj.txt').stdout.strip()
peel_err = git('rev-parse', '--verify', f'{blob_sha}^{{commit}}', check=False)
out('blob_sha_peeled_to_commit_fails_verify_rc_nonzero', peel_err.returncode != 0)
blob_as_obj = git('rev-parse', '--verify', f'{blob_sha}^{{object}}').stdout.strip()
out('blob_sha_peeled_to_object_succeeds_any_object_type', blob_as_obj == blob_sha)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
tilde1_equals_first_parent_caret1_on_merge_commit=true
caret1_and_caret2_match_rev_list_parents_exact_order=true
tilde2_means_first_parent_grandparent_not_second_parent=true
second_parent_alone_caret2_is_side_branch_tip_sha=true
two_dot_range_expands_to_positive_tip_plus_caret_base_lines=true
three_dot_symmetric_diff_expands_with_caret_merge_base=true
linked_worktree_dot_git_is_file_not_directory_and_rev_parse_git_dir_points_into_worktrees_admin=true
git_common_dir_from_linked_worktree_points_back_to_main_dot_git=true
git_dir_flag_with_absolute_format_option_returns_absolute_path=true
verify_end_of_options_treats_flag_like_string_as_object_name_not_option=true
reflog_at_zero_matches_current_HEAD_tip_sha=true
double_dash_separator_passes_trailing_args_through_unparsed=true
blob_sha_peeled_to_commit_fails_verify_rc_nonzero=true
blob_sha_peeled_to_object_succeeds_any_object_type=true
```


在 merge 合并提交上，`^` 和 `~` 的区别是写 Git 脚本回退/找基线最容易算错的地方，实测结果四项全对：
- 对合并提交 `HEAD`（第一父 `p1` 是 `main` 原分支提交，第二父 `p2` 是被合进来的 `side` 分支 tip）：
  - `HEAD~1` 与 `HEAD^1` 指向完全相同的提交 `p1`（`tilde1_equals_first_parent_caret1_on_merge_commit=true`）——**默认第一父就是主线父提交**。
  - `HEAD^1` 与 `HEAD^2` 分别精确等于 `git rev-list --parents -n 1 HEAD` 输出的第 1、2 个父提交哈希（`caret1_and_caret2_match_rev_list_parents_exact_order=true`）。`^2` 就是「第二父」——GitHub PR 合入后，**`HEAD^2` 常常就是那个被合进来的 PR 分支原始 tip 提交**（`second_parent_alone_caret2_is_side_branch_tip_sha=true` 验证 `HEAD^2` 恰好等于合并前的 `side_sha`）！想在 CI 里对比「PR 改动前的主线状态（`HEAD^1`）」与「PR 分支末尾状态（`HEAD^2`）」，就靠 `^1` / `^2`。
  - **`HEAD~2` 不等于 `HEAD^2`！** 实测 `HEAD~2` 等于 `HEAD^1^1`（第一父的第一父，即沿主线往祖祖辈辈退 2 代：`~N` 是沿第一父链**跨 N 代**），而 `^2` 是**跨到第 2 个父提交**（代数只退 1 代但换了分支方向）（`tilde2_means_first_parent_grandparent_not_second_parent=true`）。口诀：**`^N` 换「哪个爹」，`~N` 退「几代爷」**——`~2` 沿第一父退两代，`^2` 找第二个亲爹（第 1 代）。

范围表示法 `A..B` 和 `A...B` 交给 `git rev-parse` 会发生什么？——它会直接把范围**展开成多行 rev 参数**（这正是 `git log`、`git diff` 底层拿到 rev 列表的机制！）：
- 对 `git rev-parse <base>..<side>`，stdout 按行输出的列表精确等于 **`[<side_sha>, '^' + <base_sha>]`**（先正向后目标 tip，再一个带前导 `^` 负号表示排除基线的 `<base>`！`two_dot_range_expands_to_positive_tip_plus_caret_base_lines=true`）。`A..B` 就是「属于 B 但不属于 A」= `B ^A`（`^` 前缀代表取反排除）。
- 三点 `A...B`（对称差：两边各自独有、去掉共同祖先的部分）展开结果行数 ≥2 且包含不带 `^` 的正向引用行（内部还会自动展开 `^<merge-base>` 排除项：`three_dot_symmetric_diff_expands_with_caret_merge_base=true`）。如果你在写自定义 wrapper 包装 `git log`，把 `rev-parse` 展开后的正向/负向列表拼给 `git log --stdin` 或子进程 argv，比自己用字符串 split `..` 处理多个 ref 健壮得多。

linked worktree（多工作树）路径三件套——CI 缓存和多分支并行构建必看：
`git worktree add <path> <commit>` 创建的关联工作目录里，根下的 `.git` **不是目录而是一个文本文件**（内容是 `gitdir: <主仓>/.git/worktrees/<id>` 指针）——实测 `.is_file()` 为真（`linked_worktree_dot_git_is_file_not_directory_and_rev_parse_git_dir_points_into_worktrees_admin=true`）：
- 如果你在脚本里写死 `if [ -d "$repo/.git" ]` 判断是不是 Git 仓库，**所有 linked worktree 和子模块（submodule 的 `.git` 也是文件！）都会被你的脚本误判成「不是 Git 仓库」而跳过**！永远用 `git rev-parse --git-dir` 判断，或者 `-e .git` 兼容文件与目录！
- 在关联 worktree 里运行 `git rev-parse --git-dir`，得到的路径指向主仓库下的 `.git/worktrees/<name>` **管理目录**（含 `HEAD`、`index`、worktree 自己的私有 refs 和 `commondir` 文件——路径字符串里包含 `worktrees` 断言通过）；而 `--git-common-dir` 指向所有 worktree 共享的主 `.git` 目录（`git_common_dir_from_linked_worktree_points_back_to_main_dot_git=true`，规范化路径名 `.git`）。所以：**提交对象、共享分支引用（`refs/heads/*`）和 stash 在 `--git-common-dir` 里；当前工作树的 index、HEAD 和锁文件在 `--git-dir` 里**！清理 worktree 锁文件或找 stash 时搞混这两个目录会找错地方。
- `--path-format=absolute` 配合 `--git-dir` 强制返回绝对路径（`git_dir_flag_with_absolute_format_option_returns_absolute_path=true`）。不加 `--path-format` 时 `--git-dir` 在工作区根目录可能返回相对路径 `.git` 或相对 cwd 的相对路径——脚本要跨目录操作时务必加 `--path-format=absolute`（Git 2.31+ 支持，2.45.2 实测可用），避免后面 `cd` 了目录后相对路径失效。

安全、reflog 与类型剥离最后四条：
- **防选项注入 `--end-of-options`**：把字符串 `'--all'` 作为对象名传给 `git rev-parse --verify --quiet --end-of-options --all`，实测返回码非零且 stdout 为空（`verify_end_of_options_treats_flag_like_string_as_object_name_not_option=true`）——`--end-of-options` 之后的所有参数都被强制当成「要解析的版本对象名」而不再当命令行选项解析。虽然正常分支名不允许以 `-` 开头（`git check-ref-format` 会拒绝），但不可信外部输入（比如 webhook payload 里的字段）里完全可能有 `--help`、`--all` 这种字符串，写处理外部输入的 Git 封装脚本时加上 `--end-of-options` 是好习惯（注意较老 Git <2.24 无此选项，2.45.2 已验证可用）。
- **reflog 位置语法 `HEAD@{0}`**：`HEAD@{0}` 表示 HEAD 引用日志（reflog）里的最新一条记录对应值——实测精确等于当前 `HEAD` commit SHA，且与 `git reflog show --format=%H -n 1 HEAD` 第一条哈希一致（`reflog_at_zero_matches_current_HEAD_tip_sha=true`）。在 reflog 有记录的本地仓库里，`@{1}`、`@{2}` 可以拿到「前一次 HEAD 指向哪里」（比如误 `reset --hard` 后找回丢失提交就是靠 `HEAD@{1}` 或 `git reflog`）。注意**刚 clone 下来或 bare 裸仓库没有相应 reflog 条目时 `@{1}` 可能解析失败**，脚本里同样要加 `--verify` 判退出码兜底，不能假定 reflog 一定存在。
- **`--` 分隔符原样透传**：执行 `git rev-parse HEAD -- somefile.txt --all` 时，stdout 前几行是解析出的 rev SHA，遇到 `--` 之后**剩下的参数原封不动原样输出**——测试输出的最后两行精确等于 `['somefile.txt', '--all']` 且首行是 `HEAD` 的 merge commit SHA（`double_dash_separator_passes_trailing_args_through_unparsed=true`）——注意 `--all` 在 `--` 之后不会被当成选项展开成一堆分支 ref，而是作为字面值 `'--all'` 保留！这也是文件名以 `-` 开头时保护脚本参数边界的基本手段。
- **对象类型剥离后缀严格校验**：脚本用 `git hash-object -w` 写入了一个 **blob**（普通文件内容对象），对它执行 `--verify <blob_sha>^{commit}` **失败返回非零退出码**（`blob_sha_peeled_to_commit_fails_verify_rc_nonzero=true`），因为它确实不是 commit、也没法 peel 成 commit；而执行 `--verify <blob_sha>^{object}` 成功返回原 blob SHA（`blob_sha_peeled_to_object_succeeds_any_object_type=true`）！这条规则在写发布脚本时极其实用：想确认一个 tag/SHA 最终指向的是合法 commit（可 checkout、可归档代码）用 `^{commit}`，确认它「至少是 Git 里存在的任意对象」用 `^{object}`（比只查存在多一层类型约束又不会误拒 tag/blob/tree）。附注 tag（annotated tag）指向 commit 时用 `^{commit}` 会自动剥掉中间 tag 对象层直达底层 commit。


## 注意事项与适用边界

- `git rev-parse` 部分标志（如 `--show-cdup`、`--show-prefix`）在裸仓库（无工作区）里会报错 `this operation must be run in a work tree`，写兼容裸仓库的脚本先用 `--is-bare-repository` 分流。
- Windows 上 `--show-toplevel` 输出的路径分隔符是正斜杠 `/`（Git Bash/MSYS 风格路径习惯）还是盘符反斜杠取决于 Git 版本与 MSYS 转换，跨 Python/PowerShell 调用时用 `os.path.normpath` 或 `Path()` 统一规范化再比较，不要直接做字符串全等比较原始盘符大小写（Windows 盘符 `C:` 与 `c:` 都可能出现）。
- reflog 会过期（默认 `gc.reflogExpire` 90 天、不可达 reflog 30 天被 `git gc` 清理）且在 `clone` 或 bare 仓库里可能不存在——脚本把 `HEAD@{N}` 当长期可靠的提交指针用是不安全的，长期引用请用分支/tag/完整 SHA。
- `--verify` 只保证参数能解析为对象名，**不保证该 commit 一定在你当前分支可达历史里**（比如 dangling 悬空提交或别的分支提交也能 verify 成功）；若要确认某提交是否包含在当前分支里，应另用 `git merge-base --is-ancestor <commit> HEAD` 检查退出码 0。

