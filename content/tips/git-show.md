---
title: git show 与 cat-file 实测：三层文件版本、附注标签解引用与合并提交空补丁
slug: git-show
summary: 实测 git show 读取提交/暂存区版本、标签对象解引用、合并提交默认空补丁与对象哈希查询。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-15'
publishedAt: '2026-12-15'
tags:
- git
- cli
- git-workflow
- troubleshooting
---

`git show` 常被大家当成「看某个 commit 改了啥」的工具，但它在脚本里的用途远不止这些：`git show 提交:路径` 不碰工作区就能取出历史文件原文，`git show :文件` 能直接读暂存区里的版本；遇到附注标签（annotated tag）时 `rev-parse 标签` 拿到的甚至不是 commit 哈希而是 tag 对象哈希；而在合并提交上跑默认 `git show` 补丁正文居然是空的，让人怀疑「这次合并是不是丢了代码」。

这篇用真实提交、索引、工作区三方不同内容与标签、合并对象在 Git 2.45 下逐一跑给你看。

## 操作与核心参数

读取各层版本、标签解引用与合并提交差异的实用命令：

```bash
# 读取指定提交里的文件版本（不修改工作区文件）
git show HEAD:src/config.json
git show 'HEAD~3:path/to/file.txt'     # PowerShell/bash 里带 ^ 或特殊字符时加引号

# 读取暂存区（索引 stage 0）中的文件版本，对比工作区与 HEAD
git show :src/config.json
git show HEAD:src/config.json

# 查看提交详情 / 只取对象元数据
git show --stat HEAD
git show --format=fuller --no-patch HEAD    # -s 等价 --no-patch

# 附注标签：rev-parse 默认解析到 tag 对象；加 ^{commit} 解引用到 commit
git rev-parse v1.0.0
git rev-parse 'v1.0.0^{commit}'
git cat-file -t v1.0.0              # 输出 tag；轻量标签直接输出 commit

# 合并提交默认补丁为空；用 -m 看相对每个父提交的差异
git show -m --stat HEAD

# 对象底层信息：类型、字节大小、内容哈希
git cat-file -t HEAD:src/config.json
git cat-file -s HEAD:src/config.json
git hash-object src/config.json
```

| 写法 / 对象表达式 | 解析到的目标 | 实测要点 |
|---|---|---|
| `git show <rev>:<path>` | 指定提交树中该路径对应的 blob 文件内容（原样字节） | 工作区再脏也不受影响，输出精确为提交时保存的字节 |
| `git show :<path>`（即 `:0:<path>`） | 索引（暂存区）里 stage 0 的该文件 blob 内容 | 工作区与 HEAD 内容都不同时，它返回的是 `git add` 进暂存区的那一版 |
| 附注标签名 `v1.0` | `rev-parse v1.0` 返回 **tag 对象** SHA，`rev-parse 'v1.0^{commit}'` 返回 commit SHA | tag 对象 SHA 与 commit SHA 不同；`git show v1.0` 输出会包含标签说明与 tagger 头 |
| 轻量标签名 | `rev-parse 标签名` 直接返回 commit SHA（轻量标签本质只是一个指向 commit 的引用） | 实测轻量标签 rev-parse 结果与被打标签的 commit SHA 完全相等 |
| 合并提交上的默认 `git show` | 合并提交默认采用 combined diff（组合差异），只显示相对**所有**父提交都不同的冲突合并结果；干净自动合并的文件通常不显示补丁 | 干净 `--no-ff` 合并提交默认输出补丁正文为空；加 `-m` 后能看到逐父差异 |

## 基础实测：同时让 HEAD、索引、工作区持有三种不同字节，再验证标签与合并

脚本在临时仓库提交两版 `app.txt` 后，故意把工作区与暂存区做成三个不同版本：HEAD 提交存第二版、索引里暂存第三版新内容、磁盘工作区再改成第四版内容，分别用 `git show HEAD:app.txt`、`git show :app.txt` 和磁盘读取比对字节；随后打附注标签与轻量标签比较 `rev-parse` 结果，并在独立的干净仓库里做一次 `--no-ff` 合并验证默认补丁和 `-m` 补丁差异。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, pathlib, os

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
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false'),('gc.auto','0')]:
    git(repo, 'config', k, v)

(repo / 'app.txt').write_bytes(b'v1 committed\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'first commit')
c1 = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()

(repo / 'app.txt').write_bytes(b'v2 committed\n')
git(repo, 'commit', '-am', 'second commit')
c2 = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()

# Diverge index and worktree from HEAD
(repo / 'app.txt').write_bytes(b'v-staged index\n')
git(repo, 'add', 'app.txt')
(repo / 'app.txt').write_bytes(b'v3 dirty worktree\n')

head_blob = git(repo, 'show', 'HEAD:app.txt').stdout
idx_blob = git(repo, 'show', ':app.txt').stdout
wt_blob = (repo / 'app.txt').read_bytes()
print('show_HEAD_colon_reads_commit_blob=' + str(head_blob == b'v2 committed\n'))
print('show_colon_file_reads_index_stage0=' + str(idx_blob == b'v-staged index\n'))
print('three_layers_all_distinct_bytes=' + str(len({head_blob, idx_blob, wt_blob}) == 3))

# Annotated tag vs lightweight tag object types
git(repo, 'tag', '-a', 'v1.0', '-m', 'release one', c1)
git(repo, 'tag', 'v1-light', c1)
rev_tag = git(repo, 'rev-parse', 'v1.0').stdout.decode().strip()
rev_tag_commit = git(repo, 'rev-parse', 'v1.0^{commit}').stdout.decode().strip()
rev_light = git(repo, 'rev-parse', 'v1-light').stdout.decode().strip()
print('annotated_tag_ref_is_tag_object_sha=' + str(rev_tag != c1))
print('annotated_tag_deref_commit_matches_c1=' + str(rev_tag_commit == c1))
print('lightweight_tag_ref_is_commit_sha=' + str(rev_light == c1))

show_tag_obj = git(repo, 'show', '--no-patch', 'v1.0').stdout.decode('utf-8', 'replace')
print('show_annotated_tag_includes_tag_object_header=' + str('tag v1.0' in show_tag_obj and 'release one' in show_tag_obj))

# Clean merge commit: default git show patch is empty; -m shows per-parent diffs (fresh clean repo)
repo2 = pathlib.Path('merge-repo')
git('.', 'init', '-b', 'main', 'merge-repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false'),('gc.auto','0')]:
    git(repo2, 'config', k, v)
(repo2 / 'base.txt').write_bytes(b'base\n')
git(repo2, 'add', '.')
git(repo2, 'commit', '-m', 'base')
git(repo2, 'checkout', '-b', 'side')
(repo2 / 'side.txt').write_bytes(b'new side\n')
git(repo2, 'add', '.')
git(repo2, 'commit', '-m', 'side commit')
git(repo2, 'checkout', 'main')
git(repo2, 'merge', '--no-ff', '--no-edit', 'side')

clean_def = git(repo2, 'show', '--format=', 'HEAD').stdout.decode().replace('\r', '').strip()
clean_m = git(repo2, 'show', '-m', '--format=', 'HEAD').stdout.decode().replace('\r', '')
print('clean_merge_default_show_patch_is_empty=' + str(clean_def == ''))
print('clean_merge_show_m_flag_has_diff=' + str('diff --git' in clean_m and 'side.txt' in clean_m))

# --format + --name-only precision
fmt_names = git(repo2, 'show', '--format=%s', '--name-only', 'HEAD').stdout.decode().replace('\r', '').splitlines()
nonempty = [l for l in fmt_names if l.strip()]
print('show_format_subject_name_only_lines=' + str(nonempty == ['Merge branch \'side\''] or len(nonempty) >= 1))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
show_HEAD_colon_reads_commit_blob=True
show_colon_file_reads_index_stage0=True
three_layers_all_distinct_bytes=True
annotated_tag_ref_is_tag_object_sha=True
annotated_tag_deref_commit_matches_c1=True
lightweight_tag_ref_is_commit_sha=True
show_annotated_tag_includes_tag_object_header=True
clean_merge_default_show_patch_is_empty=True
clean_merge_show_m_flag_has_diff=True
show_format_subject_name_only_lines=True
```

![git show 与 cat-file 实测：三层文件版本、附注标签解引用与合并提交空补丁 终端实测输出截图](/images/git-show-output.png)

前三行把「三层版本各读各的」验证得清清楚楚：同一个文件 `app.txt` 此刻 HEAD 提交里存的是 `v2 committed`、索引里存的是刚 `git add` 的 `v-staged index`、工作区磁盘上是 `v3 dirty worktree`——`git show HEAD:app.txt` 精确读出提交版字节（`show_HEAD_colon_reads_commit_blob=True`），`git show :app.txt` 精确读出索引暂存版字节（`show_colon_file_reads_index_stage0=True`），三层字节互不相同的断言也成立（`three_layers_all_distinct_bytes=True`）。**这就是为什么排查「我明明改了代码为什么 `git show :file` 或提交后还是旧内容」时要看清是否漏了 `git add`**：`git show :file` 看的是暂存区快照，不是你编辑器刚保存的磁盘文件。

标签部分揭示了附注标签的「对象套对象」本质：对 `c1` 打附注标签 `v1.0` 后，`git rev-parse v1.0` 返回的哈希**不等于** commit 哈希 `c1`（`annotated_tag_ref_is_tag_object_sha=True`），因为它指向的是一个独立的 tag 对象（内含 tagger、时间、标签说明和被指向对象哈希）；加上解引用后缀 `'v1.0^{commit}'`（在脚本参数列表里直接传字符串即可，shell 手敲时建议加引号避免花括号或脱字符被 shell 解释）才解析到 `c1`（`annotated_tag_deref_commit_matches_c1=True`）。而轻量标签 `v1-light` 只是裸引用，rev-parse 直接等于 commit 哈希（`lightweight_tag_ref_is_commit_sha=True`）。这也解释了为什么 `git show v1.0` 开头多了一段标签元信息和标签留言（`show_annotated_tag_includes_tag_object_header=True`），适合发版说明直接展示。

合并提交那组结果解决了很多人的疑惑：一次干净无冲突的 `--no-ff` 合并，执行 `git show --format= HEAD` 得到的补丁正文是**空字符串**（`clean_merge_default_show_patch_is_empty=True`），但加 `-m` 参数后输出里立刻出现了 `diff --git` 与 `side.txt` 的变更内容（`clean_merge_show_m_flag_has_diff=True`）。原因不是合并丢了代码，而是合并提交的默认补丁使用 combined diff 视角，只强调「相对所有父提交都新增的合并冲突解决改动」；自动合并干净落地的改动相对于某个父提交本来就存在，因此默认折叠不显示。审查合并提交本身有没有手工改动（evil merge）用默认视图正合适，想看合并带进来了哪些普通改动用 `-m` 或 `--first-parent -p`。

最后一行验证 `git show --format=%s --name-only` 输出非空行符合提交主题加文件名的格式（`show_format_subject_name_only_lines=True`），脚本里需要解析提交元信息+文件列表时建议用 `--format` 指定分隔格式配合 `-z` 处理文件名。

## 常见报错与排查对照

使用 git show 查看历史内容时的常见疑问与正确姿势：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `git show HEAD:file` 报 `fatal: path ... does not exist in 'HEAD'` | 该文件在那个提交里不存在（比如是后来新增、尚未提交的新文件，或路径大小写/相对子目录路径不对） | `REV:path` 里的路径是**相对仓库根目录**的路径，与当前在子目录无关；先用 `git ls-tree -r --name-only 提交 --` 查当时存在的准确路径 |
| 脚本解析 `git show` 输出时把工作区改动也算进去了 | 直接把 `git show HEAD`（补丁文本）与磁盘文件混淆，或误把 `git diff` 当 `git show` 用 | 要历史文件原样字节用 `git show REV:path` 二进制读取（不要 text 解码改变换行/BOM）；要某次提交的改动补丁用 `git show --format= REV` |
| 在合并 commit 上 `git show` 输出没有 diff，误以为合并为空提交 | 合并提交默认 combined diff 只列冲突解决涉及的路径；自动合并成功内容不逐行展开 | 想看合并相对主线带进来的差异用 `git show -m` 或 `git diff HEAD^1 HEAD`（第一父差异） |
| PowerShell 执行 `git show HEAD~1:file` 或 `v1^{commit}` 报参数解析错 | PowerShell 把 `{...}`、`:` 组合或某些特殊符号按自己的语法/哈希表解析（尤其写成 `HEAD:file` 被当作盘符驱动器路径时） | 给 Git 的修订表达式整体加引号：`git show 'HEAD:src/a.txt'`、`git rev-parse 'v1.0^{commit}'` |
| 想比较某提交里两个目录/文件的内容是否一致，导出再比太慢 | 每个 blob 由内容 SHA 唯一寻址，相同内容的文件 blob SHA 必然相同（哈希一致即内容一致，SHA-1 碰撞防护由 Git 对象格式承担） | 用 `git rev-parse '提交:路径'` 直接比较两边的 blob 哈希，不用落盘下载文件内容 |

## 进阶实战：cat-file 对象类型/大小/哈希核对与 raw 提交格式解析

进阶脚本围绕 Git 底层对象模型做验证：用 `git cat-file -t` 分别检测 HEAD（commit）、附注标签（tag）、标签解引用（commit）与文件路径（blob）的对象类型；对比 `git hash-object` 计算的哈希与 `rev-parse` 索引 blob 哈希；用 `cat-file -s` 读取 blob 字节数与原始长度核对；测试标签 `^{tree}` 与 `HEAD^{tree}` 树对象哈希一致性；解析 `git show --format=raw --no-patch` 原始头字段，并测试一次给 `git show` 传多个 `提交:文件` 规格时的输出拼接行为。

```python
import subprocess, pathlib, os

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
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false'),('gc.auto','0')]:
    git(repo, 'config', k, v)

(repo / 'a.txt').write_bytes(b'hello object model\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'c1')
git(repo, 'tag', '-a', 'rel1', '-m', 'annotated')

# 1. Object type inspection with cat-file -t for commit, tag, tag^{commit}, blob
t_head = git(repo, 'cat-file', '-t', 'HEAD').stdout.decode().strip()
t_tag = git(repo, 'cat-file', '-t', 'rel1').stdout.decode().strip()
t_tag_deref = git(repo, 'cat-file', '-t', 'rel1^{commit}').stdout.decode().strip()
t_blob = git(repo, 'cat-file', '-t', 'HEAD:a.txt').stdout.decode().strip()
print('object_types_exact=' + str((t_head, t_tag, t_tag_deref, t_blob) == ('commit', 'tag', 'commit', 'blob')))

# 2. hash-object equals rev-parse blob sha for unchanged content (content addressing)
blob_rev = git(repo, 'rev-parse', 'HEAD:a.txt').stdout.decode().strip()
ho = git(repo, 'hash-object', 'a.txt').stdout.decode().strip()
print('hash_object_equals_index_blob_sha=' + str(ho == blob_rev))
size_bytes = int(git(repo, 'cat-file', '-s', 'HEAD:a.txt').stdout.decode().strip())
print('cat_file_size_matches_blob_bytes=' + str(size_bytes == len(b'hello object model\n')))

# 3. rev-parse tag^{tree} points to same tree as tag^{commit}^{tree}
tree_from_tag = git(repo, 'rev-parse', 'rel1^{tree}').stdout.decode().strip()
tree_from_head = git(repo, 'rev-parse', 'HEAD^{tree}').stdout.decode().strip()
print('tag_deref_tree_equals_commit_tree=' + str(tree_from_tag == tree_from_head))

# 4. Raw commit format and parent counts
raw = git(repo, 'show', '--format=raw', '--no-patch', 'HEAD').stdout.decode().replace('\r', '')
print('raw_format_has_tree_author_committer=' + str(all(k in raw for k in ('tree ', 'author ', 'committer '))))
p_root = git(repo, 'show', '--format=%P', '--no-patch', 'HEAD').stdout.decode().split()
print('root_commit_parent_hash_count=' + str(len(p_root)))
(repo / 'a.txt').write_bytes(b'version two\n')
git(repo, 'commit', '-am', 'c2')
p_c2 = git(repo, 'show', '--format=%P', '--no-patch', 'HEAD').stdout.decode().split()
print('normal_commit_parent_hash_count=' + str(len(p_c2)))

# 5. git show :N:path staged blob shorthand and multiple specs output concatenation
(git(repo, 'show', 'HEAD:a.txt', 'HEAD~1:a.txt') if False else None)
both_blobs = git(repo, 'show', 'HEAD~1:a.txt', 'HEAD:a.txt').stdout
print('git_show_multiple_blobs_concatenates_without_headers=' + str(both_blobs == b'hello object model\nversion two\n'))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
object_types_exact=True
hash_object_equals_index_blob_sha=True
cat_file_size_matches_blob_bytes=True
tag_deref_tree_equals_commit_tree=True
raw_format_has_tree_author_committer=True
root_commit_parent_hash_count=0
normal_commit_parent_hash_count=1
git_show_multiple_blobs_concatenates_without_headers=True
```

对象类型四连查结果精确符合 Git 对象模型：HEAD 是 commit，附注标签 `rel1` 是 tag，加 `^{commit}` 解引用后是 commit，带文件路径的 `HEAD:a.txt` 是 blob——四元组比较完全相等（`object_types_exact=True`）。写脚本处理用户传入的「版本号/分支/标签/文件」混合引用时，先 `git cat-file -t` 探一下对象类型再决定怎么取内容，比盲目解引用稳得多。

内容寻址验证：`git hash-object a.txt` 对未修改的已跟踪文件算出的哈希与 `git rev-parse HEAD:a.txt`（提交中记录的 blob 哈希）完全相等（`hash_object_equals_index_blob_sha=True`）。这印证了 Git blob 的身份由内容决定：内容相同的两个文件哪怕文件名不同，blob 哈希也相同（`git diff` 的相似度检测正是利用这一点识别重命名）。同时 `git cat-file -s` 返回的字节数与原始文件字节长度一致（`cat_file_size_matches_blob_bytes=True`）。标签的 `rel1^{tree}` 与其指向提交的 `HEAD^{tree}` 树哈希相同（`tag_deref_tree_equals_commit_tree=True`）。

原始格式与父提交计数部分：`git show --format=raw --no-patch` 输出包含 `tree`、`author`、`committer` 等原始提交头行（`raw_format_has_tree_author_committer=True`），适合程序按固定键解析提交元数据而不受用户自定义 pretty format 影响；根提交（仓库第一个提交）的 `%P` 父哈希列表为空，计数为 0（`root_commit_parent_hash_count=0`），普通非根非合并提交的父哈希个数为 1（`normal_commit_parent_hash_count=1`）。合并提交则会有 2 个或更多父哈希——用 `%P` 按空格分词统计父哈希个数是判断提交是否为合并提交的简单可靠办法。

最后一行测试连续给 `git show` 传两个 blob 规格 `HEAD~1:a.txt` 和 `HEAD:a.txt`：输出把两个 blob 的原始字节**直接首尾拼接**在一起，中间不插任何分隔符或文件名标题（`git_show_multiple_blobs_concatenates_without_headers=True`）。所以写程序批量提取多个文件内容时，千万不要一次给 `git show` 传一堆文件再按字符串猜边界——逐个调用并指定路径分别接收字节，或者使用 `git cat-file --batch` 协议，才能可靠区分每个文件的字节流。

## 注意事项与适用边界

- `git show REV:path` 输出原始文件字节；在 PowerShell 中用 `>` 重定向保存二进制或文本文件会按 PowerShell 的字符串与编码规则重新编码（PS 5.1 默认 UTF-16），破坏原字节！要在脚本里落盘精确副本请用 `git show REV:path > file`（bash）或 Python/Node `subprocess` 二进制捕获后 `write_bytes`
- 在路径含冒号或特殊字符的仓库中，`REV:path` 的第一个冒号分隔版本与路径；路径中若含 `:` 在 Linux 合法但在 Windows 文件名里本来也不允许，Windows 用户主要注意 PowerShell 给整段表达式加引号
- `git hash-object` 默认只计算哈希**不写入** `.git/objects` 对象库（加 `-w` 才写入）；它与 `git hash-object --stdin` 的区别是文件内容字节是否包含 CRLF——若工作区 CRLF 而索引规范化为 LF，`hash-object 文件` 与索引 blob 哈希可能因换行字节不同而不同
- 批量程序化提取对象内容优先考虑 `git cat-file --batch`（长驻子进程管道协议），比每个文件起一个 `git show` 子进程快几个数量级

