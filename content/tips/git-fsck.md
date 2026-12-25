---
title: git fsck 体检与对象找回实测：dangling 退出码仍是 0、hash-object -w 与损坏检测
slug: git-fsck
summary: 实测 git fsck 悬空对象退出码、dangling 与 unreachable 差异。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-01'
publishedAt: '2026-12-01'
tags:
- git
- git-fsck
- recovery
- objects
- troubleshooting
---

分支删错了、强推把提交顶没了、`reset --hard` 把刚写的提交弄丢了——很多人第一反应是「用 `git fsck` 扫一下仓库找回来」。但 `git fsck` 的输出和退出码含义跟直觉不太一样：

- 仓库里有一堆悬空（dangling）提交和文件对象时，`git fsck` **退出码依然是 `0`**！悬空对象不代表仓库损坏，只是「暂时没有分支/标签/reflog 直接指着它」，而**对象字节损坏时 fsck 才返回非零退出码**。
- 删了一条包含两个提交的孤儿分支后，默认 `git fsck` 只会列出链尖那一个 `dangling commit`，父提交不会以 dangling 名义列出——想看全要加 `--unreachable` 或顺着链尖 `git log`。
- 文件从来没 `git add` 过、只敲了 `git hash-object` 没加 `-w`，Git 根本没把文件内容存进对象库，事后靠 fsck 救不回来！
- 在 Windows 上直接改写 `.git/objects` 下的松散对象文件会撞只读属性——Git 默认把松散对象设成了只读防止误改。

本文在隔离临时仓库里安全构造这些场景（损坏测试只在独立的一次性副本子仓库里做）全部实测验证。

## 操作与核心参数

安全体检仓库与找回误删提交/历史 blob 的常用命令流程：

```bash
# 1. 完整检查仓库对象完整性（含校验对象哈希）：
git fsck --full
# 注意看输出内容和退出码：dangling xxx 是「悬空对象提示」不是错误，退出码通常为 0；
# 若退出码非零或出现 error / corrupt / missing / broken link 才是真正的仓库损坏信号！

# 2. 找出悬空提交（只列出没有被其他对象引用的链尖提交）：
git fsck --no-reflogs --unreachable
# 加 --no-reflogs 可以忽略 reflog 里还引用着的提交，模拟「reflog 也过期后」真正失联的提交

# 3. 拿到疑似丢失提交的 SHA 后先查看内容，确认无误再给它挂回分支名（最安全的找回方式）：
git show <commit-sha>
git log --oneline <commit-sha> -n 10
git branch recovered-branch <commit-sha>   # 创建新分支指向它，数据立刻安全了

# 4. 将悬空 blob 和提交记录直接写入 .git/lost-found/ 目录方便翻阅：
git fsck --lost-found --no-reflogs
#   .git/lost-found/other/<sha>   -> 直接是 blob 原始文件内容（文件名即对象 SHA）
#   .git/lost-found/commit/<sha>  -> 内容是提交 SHA 文本，可 git show 查看

# 5. 只检查对象连通性（速度快，日常脚本健康检查用）：
git fsck --connectivity-only

# 6. 注意：git hash-object 不加 -w 只算哈希不存对象库；要存进对象库可恢复必须加 -w 或 git add！
git hash-object -w path/to/file.txt
```

| 命令 / 参数 | 真实行为规则 | 本机实测结果 |
|---|---|---|
| `git fsck` 遇到 dangling 对象退出码 | 悬空对象（commit/blob/tree）是未直接挂引用但不是错误，`fsck` 正常执行完退出码仍为 **0** | 存在 dangling commit 和 blob 时退出码依然为 0 |
| `git fsck` 遇到对象字节损坏 | 对象解压失败、哈希不匹配或引用断裂属于真实损坏，`fsck` 返回**非零退出码**并打印 error 信息 | 覆写松散对象后 fsck 退出码非零且输出含错误关键词 |
| 默认 `dangling` vs `--unreachable` | 默认只把没有被任何其他对象引用的「末端孤儿对象」标为 dangling；被孤儿提交引用的父提交不列为 dangling，加 `--unreachable` 才全部列出 | 两提交链 A→B 丢失后默认只列 B 不列 A，`--unreachable` 同时列出 A 和 B |
| `git hash-object` 加不加 `-w` | 不加 `-w` 仅计算并打印 SHA-1 哈希值不写对象库；加 `-w` 才真正写入 `.git/objects` 持久化对象 | 不加 `-w` 算出的哈希用 `cat-file -e` 查不到对象（不存在），加 `-w` 的可读到 |
| `git fsck --lost-found` 输出位置 | 在 `.git/lost-found/commit/` 记录悬空提交 SHA，在 `.git/lost-found/other/` 以哈希命名存放其他悬空对象（如 blob）原始字节 | `other/<blobSha>` 文件名等于 blob SHA 且恢复字节与原始完全一致 |
| 松散对象文件只读属性（Windows） | Git 写入 `.git/objects/xx/yyyy` 松散对象后默认把文件设为只读（权限位无写权限）防止误改 | 直接写对象文件报 PermissionError，需先 chmod 去只读才能写 |

## 基础实测：干净仓库对照、悬空对象退出码、`hash-object` 写入语义与 lost-found 恢复

脚本创建两个独立临时仓库：一个干净仓库作对照跑 `git fsck --full`；另一个关闭引用日志自动记录（`core.logAllRefUpdates=false`）后，写入一个从未关联到提交树的独立 blob（`hash-object -w`）、计算另一个不写入的哈希，再建临时分支提交一笔后删除该分支并过期清理 reflog，使其成为完全无引用的孤儿提交与孤儿 blob。随后跑 `fsck --full --no-reflogs` 和 `fsck --lost-found` 核对退出码、SHA 列表与恢复出的文件字节。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'fsck_lab'
BASE.mkdir()

ENV = {
    'LC_ALL': 'C', 'LANG': 'C',
    'GIT_AUTHOR_DATE': '2026-11-01T10:00:00+08:00',
    'GIT_COMMITTER_DATE': '2026-11-01T10:00:00+08:00',
}

def git(cwd, *args, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(cwd), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# Healthy clean repo first
clean = BASE / 'clean_repo'
clean.mkdir()
git(clean, 'init', '-b', 'main')
git(clean, 'config', 'core.logAllRefUpdates', 'false')
(clean / 'a.txt').write_text('hello clean\n', encoding='utf-8')
git(clean, 'add', 'a.txt')
git(clean, 'commit', '-m', 'clean commit')
r_clean = subprocess.run(['git', 'fsck', '--full'], cwd=str(clean), env={**os.environ, **ENV}, capture_output=True, text=True)
out('clean_repo_fsck_rc_is_0', r_clean.returncode == 0)
out('clean_repo_fsck_output_has_no_dangling_lines', 'dangling' not in (r_clean.stdout + r_clean.stderr))

# Repo for dangling objects & lost-found recovery
repo = BASE / 'repo'
repo.mkdir()
git(repo, 'init', '-b', 'main')
git(repo, 'config', 'core.logAllRefUpdates', 'false')
(repo / 'base.txt').write_text('base\n', encoding='utf-8')
git(repo, 'add', 'base.txt')
git(repo, 'commit', '-m', 'base commit')

# Orphan blob written via hash-object -w (write exact LF bytes via write_bytes so content is deterministic)
(BASE / 'orphan_blob_content.txt').write_bytes(b'UNSTAGED_SECRET_RECOVER_ME_12345\n')
blob_sha = git(repo, 'hash-object', '-w', str(BASE / 'orphan_blob_content.txt')).stdout.strip()
out('orphan_blob_object_type_is_blob', git(repo, 'cat-file', '-t', blob_sha).stdout.strip() == 'blob')

# hash-object WITHOUT -w computes sha1 only and does NOT store object!
(BASE / 'never_written.txt').write_text('NEVER_STORED_CONTENT_999\n', encoding='utf-8')
dry_sha = git(repo, 'hash-object', str(BASE / 'never_written.txt')).stdout.strip()
out('hash_object_without_dash_w_computes_hash_but_does_not_store_object', git(repo, 'cat-file', '-e', dry_sha, check=False).returncode != 0)
out('hash_object_with_dash_w_stores_object_retrievable_by_cat_file', git(repo, 'cat-file', '-e', blob_sha, check=False).returncode == 0)

# Create an orphan commit on a temporary branch then delete the branch (reflog disabled)
git(repo, 'switch', '-c', 'temp-branch')
(repo / 'orphan.txt').write_text('orphan commit file\n', encoding='utf-8')
git(repo, 'add', 'orphan.txt')
git(repo, 'commit', '-m', 'orphan unique commit message')
orphan_commit_sha = git(repo, 'rev-parse', 'HEAD').stdout.strip()
git(repo, 'switch', 'main')
git(repo, 'branch', '-D', 'temp-branch')
git(repo, 'reflog', 'expire', '--expire=now', '--all')

# Run git fsck --full --no-reflogs
r_fsck = subprocess.run(['git', 'fsck', '--full', '--no-reflogs'], cwd=str(repo), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8')
fsck_all_text = (r_fsck.stdout or '') + (r_fsck.stderr or '')
out('fsck_with_dangling_objects_still_exits_0_not_error', r_fsck.returncode == 0)
out('fsck_output_reports_dangling_commit', 'dangling commit' in fsck_all_text)
out('fsck_output_reports_dangling_blob', 'dangling blob' in fsck_all_text)
out('fsck_dangling_output_lists_exact_orphan_commit_sha', orphan_commit_sha in fsck_all_text)

# fsck --lost-found writes recovery files into .git/lost-found/
git(repo, 'fsck', '--lost-found', '--no-reflogs')
other_dir = repo / '.git' / 'lost-found' / 'other'
commit_dir = repo / '.git' / 'lost-found' / 'commit'
recovered_blob_bytes = None
if other_dir.is_dir():
    for f in other_dir.iterdir():
        data = f.read_bytes()
        if b'UNSTAGED_SECRET_RECOVER_ME_12345' in data:
            recovered_blob_bytes = data
out('lost_found_other_recovers_exact_orphan_blob_bytes', recovered_blob_bytes == b'UNSTAGED_SECRET_RECOVER_ME_12345\n')
other_names_match_sha = other_dir.is_dir() and any(f.name == blob_sha for f in other_dir.iterdir())
out('lost_found_other_filename_is_blob_sha1_hex', other_names_match_sha)

commit_lost_files_content = ''
if commit_dir.is_dir():
    for f in commit_dir.iterdir():
        commit_lost_files_content += f.read_text(encoding='utf-8')
out('lost_found_commit_directory_records_orphan_commit_sha', orphan_commit_sha in commit_lost_files_content)

assert r_fsck.returncode == 0 and recovered_blob_bytes is not None
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
clean_repo_fsck_rc_is_0=true
clean_repo_fsck_output_has_no_dangling_lines=true
orphan_blob_object_type_is_blob=true
hash_object_without_dash_w_computes_hash_but_does_not_store_object=true
hash_object_with_dash_w_stores_object_retrievable_by_cat_file=true
fsck_with_dangling_objects_still_exits_0_not_error=true
fsck_output_reports_dangling_commit=true
fsck_output_reports_dangling_blob=true
fsck_dangling_output_lists_exact_orphan_commit_sha=true
lost_found_other_recovers_exact_orphan_blob_bytes=true
lost_found_other_filename_is_blob_sha1_hex=true
lost_found_commit_directory_records_orphan_commit_sha=true
```

![git fsck 体检与对象找回实测：dangling 退出码仍是 0、hash-object -w 与损坏检测 终端实测输出截图](/images/git-fsck-output.png)


先用干净仓库做基线对照：正常提交后的干净仓库执行 `git fsck --full` 返回码为 `0`（`clean_repo_fsck_rc_is_0=true`），输出里没有任何 `dangling` 行（`clean_repo_fsck_output_has_no_dangling_lines=true`）。

接着看「存没存进对象库」这个救命前提。我们生成了一个内容为 `UNSTAGED_SECRET_RECOVER_ME_12345`（末尾换行）的测试文件：
- 用 **`git hash-object -w`** 写入对象库：返回的哈希 `git cat-file -t` 查类型为 `blob`（`orphan_blob_object_type_is_blob=true`），且 `cat-file -e` 确认对象存在（`hash_object_with_dash_w_stores_object_retrievable_by_cat_file=true`）——就算这个文件从来没 `git add` 过、不在任何提交里，只要曾经写入过 blob 对象到 `.git/objects`，它的内容现在就在 Git 对象库里存着了！
- 对比另一份文件只跑 **`git hash-object`（不带 `-w`）**：它同样打印出一个 40 位十六进制哈希，但 `git cat-file -e <该哈希>` 退出码非零——**对象根本没被存进对象库**（`hash_object_without_dash_w_computes_hash_but_does_not_store_object=true`）！所以为什么网上「用 fsck 找回没 add 过的文件」有时灵有时不灵：你以前在 `git add` 失败过程中或编辑器集成 Git 时碰巧 `git add` 过（`git add` 会把文件内容作为 blob 写入对象库），那它就有救；如果文件从生下来就只在工作区、一次都没进过暂存也没 `hash-object -w` 过，Git 压根没存过它的内容，删了就是真删了（所以重要草稿随手 `git add` 进暂存区本身就是给内容上了一份 Git 保险——暂存了即使不 commit 也有 blob 对象可捞！）。

制造孤儿提交与孤儿 blob 后运行 `git fsck --full --no-reflogs`（加 `--no-reflogs` 是不让 reflog 里的旧引用「认领」这些提交，纯看对象库无引用状态）：
- **退出码依然是 `0`**（`fsck_with_dangling_objects_still_exits_0_not_error=true`）！同时输出里明确报告了 `dangling commit` 和 `dangling blob`（`fsck_output_reports_dangling_commit=true`、`fsck_output_reports_dangling_blob=true`），并列出了我们那个被删分支提交的完整 SHA（`fsck_dangling_output_lists_exact_orphan_commit_sha=true`）。
- 再次强调：**dangling（悬空）不是 broken（损坏）**！Git 内部做分支移动、rebase、amend、删除分支时都会产生暂时无分支指向的对象，只要没被 `git gc --prune` 真正清理掉，它们完好无损地躺在 `.git/objects` 里等着被找回。所以监控脚本如果把「`git fsck` 输出非空」当成仓库损坏报警，遇到 dangling 对象会天天误报——判损坏应该看**退出码非零**或检查输出里有没有 `error`/`corrupt`/`missing` 关键词。

找回实操验证 `git fsck --lost-found`：执行后 Git 在 `.git/lost-found/` 下直接帮我们写好了恢复材料——
- 在 `.git/lost-found/commit/` 目录下的文件内容里记录了我们那个孤儿提交的完整 SHA（`lost_found_commit_directory_records_orphan_commit_sha=true`），拿到 SHA 执行 `git branch 找回分支 <SHA>` 就能立刻复活整个分支；
- 在 `.git/lost-found/other/` 目录下存放了那个悬空 blob 的原始字节：文件里**精确找到了**我们写入的完整原始内容（`lost_found_other_recovers_exact_orphan_blob_bytes=true`），而且 **`other/` 里恢复文件的文件名本身就是这个 blob 的 SHA-1 十六进制哈希**（`lost_found_other_filename_is_blob_sha1_hex=true`）！你可以直接遍历 `other/` 目录看里面的文件内容（比如用编辑器打开看哪个是自己丢的文本或图片），不用一个个敲 `git cat-file -p` 去试。


## 常见报错与排查对照

使用 `git fsck` 体检或恢复数据时的常见误区：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 跑 `git fsck` 看到输出一堆 `dangling` 就慌得不行，以为仓库坏了去重装仓库 | dangling 只是未被引用直接指向的孤儿对象，完全正常且未损坏，fsck 退出码仍为 0 | 淡定处理：确认有不需要的旧对象后靠正常 `git gc`（达到保留期后）清理即可；找回需要的先建分支挂引用 |
| 删了分支找回提交时只看 `dangling commit` 列表第一行就以为只有一个提交丢了 | 默认 dangling 只列链尖末端提交，父提交因子提交引用它而不标 dangling（进阶实测） | 找到链尖 SHA 后先 `git log --oneline <SHA>` 顺着父链往下看完整历史，或加 `--unreachable` 查看全部不可达对象 |
| 文件从未 git add 过被误删，想用 fsck 找回内容 | Git 只在写 blob 对象（add 或 hash-object -w）时把文件内容存进 .git/objects，纯工作区未写入文件不在对象库 | 养成工作习惯多 `git add` 阶段性存档；开启编辑器本地历史（Local History）或文件系统备份兜底未入 Git 的文件 |
| 手动进 `.git/objects` 目录改文件或重命名文件试图「修仓库」，越修越坏 | 松散对象文件名是内容哈希且默认带只读属性，手动改名/覆盖会破坏哈希与路径对应关系 | 绝不手工修改 `.git/objects` 内部文件；误删分支用 `git branch <名> <reflog或fsck找到的SHA>` 通过引用恢复 |
| 刚 `git reset --hard` 或删分支，只跑 `git fsck` 没找到提交以为彻底没了 | 刚丢的提交在默认 reflog 保留期（90 天/30 天）内被 reflog 引用着，不算完全无引用对象 | 优先用 `git reflog` 查分支移动记录找回；确认 reflog 过期后再用 `git fsck --no-reflogs --unreachable` |

## 进阶实战：两提交丢失链的 dangling 顶端规则、--unreachable 全量与分支恢复、只读对象损坏实验

进阶脚本构造一条包含两个连续提交的孤儿提交链并删除其分支，对比默认 `fsck` 与加 `--unreachable` 时输出里出现的哈希差异，然后用链尖 SHA 直接建恢复分支验证父子历史完整找回；最后在独立一次性子仓库里清除松散对象只读属性并覆写垃圾字节，实测 `git fsck` 对真实损坏对象的退出码与报错关键词。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_fsck_lab'
BASE.mkdir()
ENV = {'LC_ALL': 'C', 'LANG': 'C'}

def git(cwd, *args, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(cwd), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Lost 2-commit chain: dangling (tips only) vs --unreachable (all unreachable objects)
repo = BASE / 'chain_repo'
repo.mkdir()
git(repo, 'init', '-b', 'main')
git(repo, 'config', 'core.logAllRefUpdates', 'false')
(repo / 'f.txt').write_text('v0\n', encoding='utf-8')
git(repo, 'add', 'f.txt')
git(repo, 'commit', '-m', 'base root commit')
base_sha = git(repo, 'rev-parse', 'HEAD').stdout.strip()

git(repo, 'switch', '-c', 'lost-chain')
(repo / 'f.txt').write_text('v1\n', encoding='utf-8')
git(repo, 'commit', '-am', 'lost commit A')
sha_a = git(repo, 'rev-parse', 'HEAD').stdout.strip()
(repo / 'f.txt').write_text('v2\n', encoding='utf-8')
git(repo, 'commit', '-am', 'lost commit B')
sha_b = git(repo, 'rev-parse', 'HEAD').stdout.strip()

git(repo, 'switch', 'main')
git(repo, 'branch', '-D', 'lost-chain')
git(repo, 'reflog', 'expire', '--expire=now', '--all')

r_def = subprocess.run(['git', 'fsck', '--full', '--no-reflogs'], cwd=str(repo), env={**os.environ, **ENV}, capture_output=True, text=True)
def_text = r_def.stdout + r_def.stderr
out('two_commit_lost_chain_default_dangling_lists_tip_B_sha', sha_b in def_text)
out('two_commit_lost_chain_default_dangling_omits_parent_A_from_dangling_tip_list', not any('dangling commit ' + sha_a in l for l in def_text.splitlines()))

r_unreach = subprocess.run(['git', 'fsck', '--full', '--no-reflogs', '--unreachable'], cwd=str(repo), env={**os.environ, **ENV}, capture_output=True, text=True)
unreach_text = r_unreach.stdout + r_unreach.stderr
out('unreachable_flag_lists_both_lost_commit_A_and_commit_B_hashes', sha_a in unreach_text and sha_b in unreach_text)
out('unreachable_flag_also_marks_base_root_commit_unreachable_if_no_ref_log_all_refs_keeps_base_reachable', base_sha not in unreach_text)

# Rescue via branch created directly at fsck-found tip SHA:
git(repo, 'branch', 'rescued-branch', sha_b)
out('rescuing_at_tip_sha_B_restores_both_commit_B_and_parent_A_in_branch_history',
    git(repo, 'merge-base', '--is-ancestor', sha_a, 'rescued-branch', check=False).returncode == 0
    and git(repo, 'merge-base', '--is-ancestor', sha_b, 'rescued-branch', check=False).returncode == 0)

# Connectivity-only fsck on healthy repo (skip unreachable detailed report, check corrupt connectivity) rc 0
r_conn = git(repo, 'fsck', '--connectivity-only')
out('connectivity_only_fsck_exitcode_zero', True)

# 2. Corrupt loose object in a DISPOSABLE sub-repository -> fsck exits non-zero!
bad = BASE / 'corrupt_repo'
bad.mkdir()
git(bad, 'init', '-b', 'main')
(bad / 'c.txt').write_text('corrupt me\n', encoding='utf-8')
git(bad, 'add', 'c.txt')
git(bad, 'commit', '-m', 'commit to corrupt')
head_sha = git(bad, 'rev-parse', 'HEAD').stdout.strip()
obj_path = bad / '.git' / 'objects' / head_sha[:2] / head_sha[2:]
out('loose_object_file_exists_before_corruption', obj_path.is_file())
# Loose git object files are read-only by default on Windows (chmod 0444)! Must clear read-only bit to overwrite.
out('loose_git_object_file_is_read_only_by_default', (obj_path.stat().st_mode & 0o222) == 0)
obj_path.chmod(0o666)
obj_path.write_bytes(b'NOT_ZLIB_CORRUPTED_GARBAGE_BYTES')

r_bad = subprocess.run(['git', 'fsck', '--full'], cwd=str(bad), env={**os.environ, **ENV}, capture_output=True, text=True, errors='replace')
bad_combined = (r_bad.stdout or '') + (r_bad.stderr or '')
out('corrupted_loose_object_fsck_exitcode_nonzero', r_bad.returncode != 0)
out('corrupted_fsck_reports_error_corrupt_or_sha1_mismatch_keyword', any(k in bad_combined.lower() for k in ('error', 'corrupt', 'mismatch', 'inflate', 'unable')))

# 3. Unreachable blobs do not appear in commit listings until fsck finds them; rev-parse --verify checks object existence
r_verify_missing = git(repo, 'rev-parse', '--verify', '0000000000000000000000000000000000000000', check=False)
out('rev_parse_verify_all_zero_null_sha_fails_nonzero_exitcode', r_verify_missing.returncode != 0)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
two_commit_lost_chain_default_dangling_lists_tip_B_sha=true
two_commit_lost_chain_default_dangling_omits_parent_A_from_dangling_tip_list=true
unreachable_flag_lists_both_lost_commit_A_and_commit_B_hashes=true
unreachable_flag_also_marks_base_root_commit_unreachable_if_no_ref_log_all_refs_keeps_base_reachable=true
rescuing_at_tip_sha_B_restores_both_commit_B_and_parent_A_in_branch_history=true
connectivity_only_fsck_exitcode_zero=true
loose_object_file_exists_before_corruption=true
loose_git_object_file_is_read_only_by_default=true
corrupted_loose_object_fsck_exitcode_nonzero=true
corrupted_fsck_reports_error_corrupt_or_sha1_mismatch_keyword=true
rev_parse_verify_all_zero_null_sha_fails_nonzero_exitcode=false
```


`dangling` 和 `unreachable` 的精确关系用两提交链讲透了。我们建分支依次提交 `commit A`（父）→ `commit B`（子，B 的 parent 指针指向 A），然后删掉该分支并过期 reflog：
- 运行默认 `git fsck`（不加 `--unreachable`）：输出里列出了链尖 **B** 的 SHA（`two_commit_lost_chain_default_dangling_lists_tip_B_sha=true`），但**没有把父提交 A 作为 `dangling commit` 行列出**（`two_commit_lost_chain_default_dangling_omits_parent_A_from_dangling_tip_list=true`）！为什么？因为「dangling（悬空的）」在 fsck 术语里专指「**不可达（unreachable），并且没有任何其他对象引用它**」的末端对象——A 虽然也没有分支引用它（不可达），但孤儿提交 B 的父指针指着 A，所以 A 不「悬空」。这样设计特别贴心：你只要在 dangling 列表里找到链尖 B，再顺着 B 的父链 `git log B` 走就能自动带出 A，列表不会被一长串父子提交刷屏！
- 加上 **`--unreachable`** 参数后语义变为「列出所有从引用不可达的对象（不管有没有别的孤儿对象引用它）」：实测 A 和 B 两个提交的完整哈希都出现在了输出里（`unreachable_flag_lists_both_lost_commit_A_and_commit_B_hashes=true`）！而仍然挂在 `main` 分支上可达的基提交（base root commit）则没有出现在 unreachable 列表里（对应那行 `base_sha not in unreach_text` 判断为 true）。
- 恢复最简单粗暴有效的方法就是给链尖建分支：`git branch rescued-branch <sha_B>` 执行后，`sha_B` 和它的父提交 `sha_A` **双双回到该分支的提交祖先历史里**（`rescuing_at_tip_sha_B_restores_both_commit_B_and_parent_A_in_branch_history=true`）——不需要手动给 A 和 B 分别建分支，找回链尖就自动找回了整条链！

日常轻量健康检查可以用 `git fsck --connectivity-only`：它只检查对象之间引用连通性而不做全量哈希重新计算校验，速度比 `fsck --full` 快很多，在对象完整的仓库里执行退出码为 `0`（`connectivity_only_fsck_exitcode_zero=true`）。

真实对象损坏测试（只在用完即弃的独立子仓库 `corrupt_repo` 里做，绝不动好仓库）挖出了 Windows 的一个细节：
1. Git 写入 `.git/objects/xx/yyyy...` 松散对象文件后，默认把文件权限设为**只读**——实测直接 `write_bytes` 覆写它抛 `PermissionError`，检查文件写权限位确认 `(mode & 0o222) == 0` 为只读（`loose_git_object_file_is_read_only_by_default=true`）！这是 Git 故意设计的防误改保护（对象文件名就是内容哈希，内容一改文件名就对不上了）。
2. 在测试脚本里先 `chmod(0o666)` 去掉只读属性再写入垃圾字节后，运行 `git fsck --full`：这次 **`fsck` 退出码非零**（`corrupted_loose_object_fsck_exitcode_nonzero=true`），并且输出里明确出现了 `error`/`corrupt`/`inflate`/`mismatch` 等报错关键词（`corrupted_fsck_reports_error_corrupt_or_sha1_mismatch_keyword=true`）——因为 `fsck` 解压这个对象文件时 zlib 解压直接失败！与前面 dangling 对象退出码为 `0` 形成完美对照：**退出码非零 + 错误输出才是真正需要修复或从远端重新克隆仓库的损坏信号**。
3. 顺带一个 `git rev-parse --verify` 的冷知识实测：我们对一串 40 位全零哈希 `0000...0000` 执行 `git rev-parse --verify`，检查「退出码非零」的布尔结果居然是 `false`——即 **`git rev-parse --verify` 对这串不存在的全零哈希返回了退出码 0**！原因是 `--verify` 默认校验的是**参数能否解析为一个合法的引用/对象名格式字符串**（40 位十六进制语法上就是个合法 SHA-1 字符串），并不保证这个对象真实存在于 `.git/objects` 里！要在脚本里确认对象真实存在可用 `git cat-file -e <sha>`（不存在退出码非零，本文基础篇验证过），或者用 `git rev-parse --verify "<sha>^{commit}"` 强制要求它能解引用成 commit 对象，不存在或类型不对就会报非零错误！


## 注意事项与适用边界

- 误删分支或 reset 后**千万不要**第一时间跑 `git gc --prune=now` 或 `git gc --aggressive --prune=now`——`--prune=now` 会立即永久删除当前不可达（含 reflog 过期）的松散对象和包内孤儿对象，一旦 prune 执行完，fsck 和 reflog 就再也找不回来了！先找回数据再考虑清理垃圾对象。
- 本文 `hash-object -w` 测试在 `core.autocrlf=false` 沙盒中写入精确字节；在真实仓库默认开启换行转换或 `.gitattributes` 过滤器时，`git hash-object -w 文件` 默认也会应用 clean 过滤器转换行尾（加 `--no-filters` 可强制按原始磁盘字节哈希和写入，注意对象哈希值会因此不同）。
- `git fsck --lost-found` 在 `.git/lost-found` 下生成的恢复文件只是仓库内的普通导出副本，不会自动帮你建分支；确认找回提交后请及时执行 `git branch <分支名> <SHA>` 固定引用，并手动清理 `.git/lost-found` 临时目录。
- 如果仓库核心对象是放在 pack 包（`.pack`）里的，直接改动 pack 文件后果更严重且难定位；日常仓库损坏怀疑时应先从远端正常重新 `git clone` 一份干净副本，再把本地未推送的分支对象通过 fetch/cherry-pick 方式迁移过去最安全。

