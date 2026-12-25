---
title: git ls-files 进阶实测：索引真相、中文八进制转义、-z 安全解析与合并冲突三阶段
slug: git-ls-files
summary: 实测 ls-files 索引语义、中文八进制转义、-z 分隔解析与合并冲突三阶段。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-16'
publishedAt: '2026-12-16'
tags:
- git
- cli
- git-workflow
---

想知道「Git 到底跟踪了哪些文件」，很多人会跑 `git status` 或者直接遍历目录。但 `git status` 把已暂存、未暂存、未跟踪混在一屏显示，遍历磁盘目录又会把 `.git`、未跟踪文件全算进去。真正直接回答「**索引（index）里现在登记了什么**」的命令是 `git ls-files`。

它看着简单，真用在脚本里却有四个经典暗礁：默认会把中文文件名转成一串带引号的八进制转义字符（脚本匹配中文名直接失败）；已 `git add` 但还没 commit 的新文件已经在它输出里；文件从磁盘删了但没 `git add` 删除时它照样列出来；还有 `-o` 不加 `--exclude-standard` 会把 `.gitignore` 忽略的文件也列出来。本篇在本机临时仓库里把所有选项和冲突 stage 状态实测一遍。

## 操作与核心参数

日常在脚本和终端里安全使用 git ls-files 的命令清单：

```bash
# 默认列出索引（暂存区）中的文件；中文路径默认显示为八进制转义引号串
git ls-files

# 让中文等非 ASCII 路径直接显示 UTF-8 原字符（不在输出里加引号/八进制转义）
git -c core.quotePath=false ls-files

# 脚本解析首选：-z 用 NUL(\0) 分隔且不做 C 风格引号转义，空格/中文/换行文件名都安全
git ls-files -z

# 显示 stage 详情（权限模式、blob 哈希、stage 编号 <制表符> 文件名）
git ls-files -s

# 只列已删除未暂存(-d) / 未合并冲突(-u) / 未跟踪(-o) 文件；未跟踪要配 --exclude-standard 排除 gitignore
git ls-files -d
git ls-files -u
git ls-files -o --exclude-standard

# 检查某路径是否被索引跟踪（注意 --error-unmatch 的真实语义见下文实测）
git ls-files --error-unmatch -- path/to/file
```

| 选项 | 读取的数据来源与过滤规则 | 本机实测要点 |
|---|---|---|
| 默认（无选项） | 列出索引中所有记录的路径（含已提交的和仅暂存未提交的）；已删除未暂存文件仍在索引里所以也会列出 | 新建但未 commit 的暂存文件出现在结果中；删了磁盘文件没暂存删除时它依然列出 |
| 中文 / 特殊字符文件名输出 | 受 `core.quotePath`（默认 true）控制：非 ASCII 字节转成八进制 `\nnn` 序列并用双引号包起来 | 默认输出里搜不到明文中文字；加 `-c core.quotePath=false` 后输出正常 UTF-8 中文路径 |
| `-z`（NUL 分隔） | 用 NUL 字节分隔路径，禁用 C 风格转义与外层引号 | 带空格文件名 `space name.txt` 与中文文件名都能按 NUL 精确切出原字符串 |
| `-d` / `-o` / `-o --exclude-standard` | `-d` 列工作区已删但索引还在的文件；`-o` 列未跟踪文件，不加 `--exclude-standard` 时连被忽略的也算 | 实测裸 `-o` 把 `.gitignore` 里的 `*.log` 文件也列出来了；加 `--exclude-standard` 才只剩未忽略新文件 |
| `-s` / `-u` | `-s` 显示索引 stage 信息；`-u` 只列未合并（unmerged）条目 | 正常文件 stage 编号为 0；合并冲突时同一文件在索引里同时有 stage 1、2、3 三条记录 |

## 基础实测：在一个含中文名、空格名、忽略文件与暂存新文件的仓库里逐项验证

脚本在全新临时目录初始化独立 Git 仓库（禁用全局/系统配置污染，固定测试提交身份），放入中文文件名 `中文文件.txt`、带空格文件名 `space name.txt`（只 `git add` 从不 commit）、被 `.gitignore` 忽略的 `ignored.log` 和未跟踪的 `untracked.txt`，执行上述各组 `ls-files` 命令并用原始字节比较验证行为。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, pathlib, os

env = dict(os.environ)
env['GIT_CONFIG_NOSYSTEM'] = '1'
env['GIT_CONFIG_GLOBAL'] = str(pathlib.Path.cwd() / '.gitconfig-sandbox')

def run(cwd, *args, check=True):
    r = subprocess.run(['git', *args], cwd=cwd, env=env, capture_output=True)
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r

repo = pathlib.Path('repo')
run('.', 'init', '-b', 'main', 'repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false')]:
    run(repo, 'config', k, v)

(repo / 'a.txt').write_bytes(b'alpha\n')
(repo / 'dir').mkdir()
(repo / 'dir' / 'b.txt').write_bytes(b'beta\n')
(repo / '中文文件.txt').write_bytes('中文内容\n'.encode('utf-8'))
(repo / '.gitignore').write_bytes(b'*.log\n')
(repo / 'ignored.log').write_bytes(b'should be ignored\n')
run(repo, 'add', 'a.txt', 'dir/b.txt', '中文文件.txt', '.gitignore')
run(repo, 'commit', '-m', 'initial')

# Staged-only new file (never committed), plus untracked normal file
(repo / 'space name.txt').write_bytes(b'staged new\n')
run(repo, 'add', 'space name.txt')
(repo / 'untracked.txt').write_bytes(b'untracked\n')

# 1. Default core.quotePath escapes non-ASCII paths as octal sequences inside quotes
out_plain = run(repo, 'ls-files').stdout
text_plain = out_plain.decode('utf-8')
print('default_quotepath_octal_escape_present=' + str(b'\\344' in out_plain))
print('default_quotepath_hides_literal_chinese=' + str('中文文件.txt' not in text_plain))

out_utf8 = run(repo, '-c', 'core.quotePath=false', 'ls-files').stdout.decode('utf-8')
print('quotepath_false_shows_literal_chinese=' + str('中文文件.txt' in out_utf8))

# 2. -z NUL-delimited output gives exact filenames (spaces and UTF-8 clean, no C-style quoting)
raw_z = run(repo, 'ls-files', '-z').stdout
names_z = [x.decode('utf-8') for x in raw_z.split(b'\x00') if x]
expected_index = sorted(['a.txt', 'dir/b.txt', '中文文件.txt', '.gitignore', 'space name.txt'])
print('ls_files_z_exact_names_match=' + str(sorted(names_z) == expected_index))
print('staged_never_committed_in_index=' + str('space name.txt' in names_z))
print('untracked_and_ignored_absent_from_plain=' + str('untracked.txt' not in names_z and 'ignored.log' not in names_z))

# 3. Deleted in worktree but not staged: still in index
(repo / 'dir' / 'b.txt').unlink()
plain_now = run(repo, 'ls-files').stdout.decode().splitlines()
del_flag = run(repo, 'ls-files', '-d').stdout.decode().splitlines()
print('deleted_file_still_in_index_ls=' + str('dir/b.txt' in plain_now))
print('d_flag_lists_worktree_deleted=' + str(del_flag == ['dir/b.txt']))

# 4. -o (--others) WITHOUT --exclude-standard also lists ignored files!
o_default = run(repo, 'ls-files', '-o').stdout.decode('utf-8').splitlines()
o_excl = run(repo, 'ls-files', '-o', '--exclude-standard').stdout.decode('utf-8').splitlines()
print('o_flag_includes_ignored_without_exclude_standard=' + str('ignored.log' in o_default))
print('o_flag_with_exclude_standard_clean=' + str(sorted(o_excl) == ['untracked.txt']))

# 5. -s stage format and rm --cached effect
stage_line = run(repo, 'ls-files', '-s', '--', 'a.txt').stdout.decode().strip()
parts = stage_line.split(None, 3)
print('stage_entry_mode_and_stage_num_ok=' + str(parts[0] == '100644' and parts[2] == '0' and parts[3] == 'a.txt'))

run(repo, 'rm', '--cached', 'a.txt')
after_rm = run(repo, 'ls-files', '-z').stdout.split(b'\x00')
print('rm_cached_removes_from_index=' + str(b'a.txt' not in [x for x in after_rm if x]))
print('rm_cached_keeps_worktree_file=' + str((repo / 'a.txt').exists()))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_quotepath_octal_escape_present=True
default_quotepath_hides_literal_chinese=True
quotepath_false_shows_literal_chinese=True
ls_files_z_exact_names_match=True
staged_never_committed_in_index=True
untracked_and_ignored_absent_from_plain=True
deleted_file_still_in_index_ls=True
d_flag_lists_worktree_deleted=True
o_flag_includes_ignored_without_exclude_standard=True
o_flag_with_exclude_standard_clean=True
stage_entry_mode_and_stage_num_ok=True
rm_cached_removes_from_index=True
rm_cached_keeps_worktree_file=True
```

![git ls-files 进阶实测：索引真相、中文八进制转义、-z 安全解析与合并冲突三阶段 终端实测输出截图](/images/git-ls-files-output.png)

第一组三行直接演示中文路径默认转义问题：不改配置直接跑 `git ls-files`，原始 stdout 里出现了 `\344` 形式的八进制字节转义序列（`default_quotepath_octal_escape_present=True`），而且肉眼可见的中文字符串 `中文文件.txt` 在输出文本里根本搜不到（`default_quotepath_hides_literal_chinese=True`）——因为默认开启的 core.quotePath 会把高位字节逐个格式化成 `\ooo` 并用双引号把整条路径包起来。加上 `-c core.quotePath=false` 后，UTF-8 原生的中文文件名立刻原样出现（`quotepath_false_shows_literal_chinese=True`）。

但写脚本解析文件列表时，**最推荐的并不是改 quotePath，而是加 `-z`**：实测 `-z` 输出按 NUL 字节切开后得到的文件名数组，与预期 5 个索引文件（含 `space name.txt` 和 `中文文件.txt`）逐个完全相等（`ls_files_z_exact_names_match=True`），既没有引号包裹也没有八进制转义。同时验证了 `space name.txt` 这个**只 add 过、从未 commit 过**的文件也在结果里（`staged_never_committed_in_index=True`）——因为 `ls-files` 读的是索引不是 HEAD 提交历史！而未跟踪文件和 gitignore 忽略文件不在索引中，自然都不出现（`untracked_and_ignored_absent_from_plain=True`）。

接着把 `dir/b.txt` 从磁盘删掉但不执行 `git rm` 或 `git add`：普通 `git ls-files` 依然把它列出来（`deleted_file_still_in_index_ls=True`，因为索引还没收到删除通知），而专门加 `-d`（`--deleted`）能精确筛出「索引里在、工作区已不在」的文件，结果恰好只有 `dir/b.txt`（`d_flag_lists_worktree_deleted=True`）。

第九、十行是极易踩的 `-o` 陷阱：`git ls-files -o` 本意是列「未跟踪文件（others）」，但如果**不加 `--exclude-standard`**，它连 `.gitignore` 明确忽略的 `ignored.log` 也一起列了出来（`o_flag_includes_ignored_without_exclude_standard=True`）！只有在加上 `--exclude-standard`（告诉 Git 应用 `.gitignore`、`.git/info/exclude` 和全局 excludesFile 规则）后，结果才干净地只剩真正的未忽略新文件 `untracked.txt`（`o_flag_with_exclude_standard_clean=True`）。最后三行验证 `-s` 输出第一列为 `100644` 权限模式、第三段 stage 编号为 `0`（`stage_entry_mode_and_stage_num_ok=True`），以及 `git rm --cached a.txt` 把 `a.txt` 从索引移除（`rm_cached_removes_from_index=True`）同时磁盘文件完好保留（`rm_cached_keeps_worktree_file=True`）。

## 常见报错与排查对照

脚本里用 git ls-files 做文件检查时的常见坑与对策：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Python/Node 脚本按行 split 解析 `git ls-files` 输出，中文路径全部匹配失败 | 默认 core.quotePath=true 把中文转成 `\ä\270...` 并加双引号，带空格/引号路径也被 C 风格转义 | 解析文件列表永远用 `git ls-files -z` 拿原始 Buffer/bytes 按 `\0` 切分再按 UTF-8 解码，不要用普通换行分割 |
| 用 `git ls-files` 检查某文件是否「已提交到仓库」，未 commit 的新文件也被判为已存在 | `git ls-files` 检查的是索引（暂存区），刚 `git add` 未 commit 的文件已经进了索引 | 要判断「是否已提交进 HEAD 提交树」用 `git ls-tree -r --name-only HEAD -- 路径`（需容忍路径不存在报错） |
| 列「所有未跟踪文件」准备清理临时产物，结果把 `.env.local` 等 gitignore 文件也列出来了 | `ls-files -o` 默认不读 ignore 规则，必须显式加 `--exclude-standard` | 清理未跟踪文件优先用 `git clean -ndX`（只看忽略文件）或 `git clean -nd`（dry-run 预览）先核对列表再动手 |
| 工作区文件删了但 `git ls-files` 还能搜到它，误以为删除没生效 | 删除工作区文件不等于更新索引，索引里仍保留该 blob 记录 | 用 `git add -A` 或 `git rm 路径` 把删除暂存进索引后再查看 |
| 在子目录里跑 `git ls-files` 想拿全仓库根相对路径，结果路径全变成了相对子目录的短路径 | `git ls-files` 默认以当前目录为范围并把输出路径相对当前目录打印，且不列其它子目录的文件 | 在子目录需要仓库根路径时加 `--full-name`（注意它仍只过滤当前目录下的文件，要全仓库列表需回到仓库根目录或用 `git rev-parse --show-toplevel` 切换） |

## 进阶实战：合并冲突时的 stage 1/2/3 三阶段记录与 --error-unmatch 精确语义

进阶脚本构造一次真实的两分支合并冲突，在冲突未解决状态下分别执行 `git ls-files -u`、`-s` 与不带选项的 `ls-files` 统计同一冲突路径的记录数和 stage 编号；随后把冲突文件改写成解决后的内容执行 `git add`（不 commit），观察阶段记录如何合并回单个 stage 0。后半部分测试 `--error-unmatch` 对「不存在的路径」和「磁盘上真实存在但未跟踪的文件」分别返回什么退出码与标准输出，并验证子目录下默认输出与 `--full-name` 的路径格式。

```python
import subprocess, pathlib, os

env = dict(os.environ)
env['GIT_CONFIG_NOSYSTEM'] = '1'
env['GIT_CONFIG_GLOBAL'] = str(pathlib.Path.cwd() / '.gitconfig-sandbox')

def run(cwd, *args, check=True):
    r = subprocess.run(['git', *args], cwd=cwd, env=env, capture_output=True)
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r

repo = pathlib.Path('repo').resolve()
run('.', 'init', '-b', 'main', 'repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false')]:
    run(repo, 'config', k, v)
(repo / 'conflict.txt').write_text('base line\n', encoding='utf-8')
(repo / 'dir').mkdir()
(repo / 'dir' / 'inner.txt').write_text('inner\n', encoding='utf-8')
run(repo, 'add', 'conflict.txt', 'dir/inner.txt')
run(repo, 'commit', '-m', 'base')
(repo / 'untracked.txt').write_text('u\n', encoding='utf-8')

# 1. Merge conflict -> index holds stage 1 (base), 2 (ours), 3 (theirs)
run(repo, 'checkout', '-b', 'br-ours')
(repo / 'conflict.txt').write_text('ours version\n', encoding='utf-8')
run(repo, 'commit', '-am', 'ours')
run(repo, 'checkout', '-b', 'br-theirs', 'main')
(repo / 'conflict.txt').write_text('theirs version\n', encoding='utf-8')
run(repo, 'commit', '-am', 'theirs')
run(repo, 'checkout', 'br-ours')
merge_r = run(repo, 'merge', 'br-theirs', check=False)
assert merge_r.returncode != 0

u_out = run(repo, 'ls-files', '-u', '--', 'conflict.txt').stdout.decode().splitlines()
s_out = run(repo, 'ls-files', '-s', '--', 'conflict.txt').stdout.decode().splitlines()
plain_conflict = run(repo, 'ls-files', '--', 'conflict.txt').stdout.decode().splitlines()
u_stages = [l.split(None, 3)[2] for l in u_out]
print(f'unmerged_u_entry_count={len(u_out)}')
print('unmerged_stage_numbers=' + ','.join(u_stages))
print('s_flag_also_shows_3_stages=' + str(len(s_out) == 3))
print(f'plain_ls_lines_for_conflicted_path={len(plain_conflict)}')

# git add resolved file collapses stages 1/2/3 into single stage 0 entry (without needing commit)
(repo / 'conflict.txt').write_text('resolved manually\n', encoding='utf-8')
run(repo, 'add', 'conflict.txt')
u_after = run(repo, 'ls-files', '-u', '--', 'conflict.txt').stdout.decode().strip()
s_after = run(repo, 'ls-files', '-s', '--', 'conflict.txt').stdout.decode().splitlines()
print('unmerged_u_empty_after_add=' + str(u_after == ''))
print('resolved_single_stage0_entry=' + str(len(s_after) == 1 and s_after[0].split(None, 3)[2] == '0'))

# 2. Plain ls-files missing path exits 0 (empty output); --error-unmatch exits non-zero AND rejects untracked files
r_miss_plain = run(repo, 'ls-files', '--', 'not-in-index.xyz', check=False)
r_miss_strict = run(repo, 'ls-files', '--error-unmatch', '--', 'not-in-index.xyz', check=False)
r_untracked_strict = run(repo, 'ls-files', '--error-unmatch', '--', 'untracked.txt', check=False)
print('plain_ls_missing_exit_code=' + str(r_miss_plain.returncode))
print('error_unmatch_missing_exit_nonzero=' + str(r_miss_strict.returncode != 0))
print('error_unmatch_untracked_exit_code=' + str(r_untracked_strict.returncode))
print('error_unmatch_untracked_stdout_still_empty=' + str(r_untracked_strict.stdout.decode().strip() == ''))
print('error_unmatch_untracked_stderr_mentions_git_add=' + str('git add' in r_untracked_strict.stderr.decode('utf-8', 'replace')))

# 3. Running from subdirectory: default relative scope vs --full-name
from_sub = run(repo / 'dir', 'ls-files').stdout.decode().splitlines()
full_sub = run(repo / 'dir', 'ls-files', '--full-name').stdout.decode().splitlines()
print('sub_dir_default_relative_only=' + str(from_sub == ['inner.txt']))
print('full_name_root_relative_but_still_scoped=' + str(full_sub == ['dir/inner.txt']))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
unmerged_u_entry_count=3
unmerged_stage_numbers=1,2,3
s_flag_also_shows_3_stages=True
plain_ls_lines_for_conflicted_path=3
unmerged_u_empty_after_add=True
resolved_single_stage0_entry=True
plain_ls_missing_exit_code=0
error_unmatch_missing_exit_nonzero=True
error_unmatch_untracked_exit_code=1
error_unmatch_untracked_stdout_still_empty=True
error_unmatch_untracked_stderr_mentions_git_add=True
sub_dir_default_relative_only=True
full_name_root_relative_but_still_scoped=True
```

合并冲突现场揭示了 Git 索引的一个核心底层机制：**一个文件在索引里最多可以同时拥有 4 种 stage（0 为正常状态；冲突时 1 为共同祖先 base、2 为当前分支 ours、3 为被合并分支 theirs）**。实测冲突中 `ls-files -u` 输出 3 条记录（`unmerged_u_entry_count=3`），提取每条记录第三列的 stage 编号拼起来正好是 `1,2,3`（`unmerged_stage_numbers=1,2,3`）；加 `-s` 查该文件同样显示这 3 条 stage 记录（`s_flag_also_shows_3_stages=True`）。而不带 `-s` 或 `-u` 的普通 `git ls-files` 在冲突期间会把这 3 条记录对应的路径重复打印 3 次——实测 `plain_ls_lines_for_conflicted_path=3`！如果你在脚本里对 `ls-files` 输出行数直接当「冲突文件个数」，冲突时会算成 3 倍！正确统计冲突文件数要么对路径去重，要么直接用 `git diff --name-only --diff-filter=U`。

接着把冲突内容改好写入磁盘并执行 `git add conflict.txt`（不需要 commit）：Git 收到 stage 0 新版本记录后会立即清除同路径的 1/2/3 冲突阶段记录——实测 `-u` 输出完全变空（`unmerged_u_empty_after_add=True`），`-s` 只剩 1 条且 stage 编号为 0（`resolved_single_stage0_entry=True`）。这也从底层解释了为什么「解决冲突后要 `git add` 标记已解决」：本质就是把索引里的三条冲突记录收敛成一条正常 stage 0 记录。

`--error-unmatch` 选项的实测区分了未跟踪/未匹配文件的行为。对于根本不在磁盘上的路径 not-in-index.xyz，普通 `ls-files` 退出码是 `plain_ls_missing_exit_code=0`（安静返回空输出），加上 `--error-unmatch` 后退出码变为非零（`error_unmatch_missing_exit_nonzero=True`）。而对于**磁盘上真实存在、但从未 add 过**的未跟踪文件 untracked.txt（脚本特意在首次 commit 之后才创建它，确保它是真未跟踪），执行 `--error-unmatch` 同样以非零状态退出，退出码精确为 `error_unmatch_untracked_exit_code=1`；标准输出为空（`error_unmatch_untracked_stdout_still_empty=True`），stderr 里明确给出了 Git 提示你去执行的命令 git add（`error_unmatch_untracked_stderr_mentions_git_add=True`）。也就是说 `--error-unmatch` 判断的是「这个 pathspec 参数有没有匹配到索引里的文件」，匹配不到就报错退出 1，在 CI 脚本里用来守门「某文件必须已被 git 跟踪」非常顺手；不用它、只看普通 `ls-files` 的退出码（恒为 0）反而永远发现不了漏跟踪文件。

最后两行验证子目录行为：在 dir/ 子目录里直接跑 `ls-files`，输出只有 inner.txt 这一条相对当前子目录的路径（`sub_dir_default_relative_only=True`）；加上 `--full-name` 后输出变成 `dir/inner.txt` 这种仓库根相对路径（`full_name_root_relative_but_still_scoped=True`），但仍只包含当前子目录范围内的文件。

## 注意事项与适用边界

- `git ls-files` 只读索引不读磁盘目录遍历，速度极快（无需 stat 大量未跟踪目录文件），适合做大型仓库的已跟踪文件快速枚举
- 结合 `-z` 在 PowerShell 里解析时要注意 Windows PowerShell 5.1 原生参数/管道会把 NUL 分隔字符串按特殊字符处理，建议在 Python/Node 里以原始字节 Buffer 接收 `git ls-files -z` 最稳妥
- `--full-name` 只改变路径打印形式为相对仓库根，不改变「默认只看当前目录子树」的作用域；需要全仓库根相对路径时 `cd` 到 `git rev-parse --show-toplevel` 再执行最直白
- 稀疏检出（sparse-checkout）场景下，`git ls-files` 默认会列出所有索引项（包括被 skip-worktree 标记未检出到磁盘的文件）；要看磁盘上实际检出的文件需结合 `-t` 标签列看 `H`/`S` 标记或结合工作区文件检查

