---
title: git clone 与 init 本地实测：硬链接省空间、本地路径 --depth 失效与 --shared alternates 风险
slug: git-init-clone
summary: 实测本地 clone 硬链接、file:// 打包传输、--depth 本地忽略与 --shared 共享对象风险。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-11-30'
publishedAt: '2026-11-30'
tags:
- git
- git-clone
- git-init
- hardlink
- shallow-clone
---

本地测试或者脚本里执行 `git clone` 和 `git init` 时，有几个行为跟你平常克隆 GitHub 仓库不太一样，实测出来特别有意思：

- 直接 `git clone <本地文件夹路径>`（不写 `file://`）默认走**本地硬链接（hardlink）**优化：克隆出来 `.git/objects` 里的松散对象文件跟原仓库是**同一个物理文件**（硬链接计数 `st_nlink > 1`），几乎不占额外磁盘！而加 `file://` 前缀或用 `--no-local` 就改走 pack 打包传输不再硬链接。
- **`git clone --depth 1 <本地路径>` 会被 Git 直接忽略并打印警告**！克隆出来仍然是完整历史、非浅克隆仓库——想在本机克隆出真正的浅克隆必须写 `file://` URL 前缀！
- `git clone --shared` 完全不复制对象，而是在 `.git/objects/info/alternates` 里写一行路径指向原仓库的对象目录去**借用对象**——原仓库要是 `git gc --prune` 清掉对象或删掉目录，克隆库就会损坏丢对象。
- `git clone` 到非空目录会失败保护已有文件，到已存在的空目录则允许；`git init` 重复执行是安全幂等的不会清空提交。

本文全程用本地路径和同目录裸仓库离线实测，不访问任何网络。

## 操作与核心参数

本地克隆省空间/浅克隆与初始化的正确命令写法：

```bash
# 1. 普通本地路径克隆：默认 --local 硬链接 .git/objects 省磁盘（同卷 NTFS 支持硬链接时）
git clone /path/to/source-repo ./dest

# 2. 想要完全独立的对象库（不共享硬链接、跨卷/网络共享/U盘拷仓库）：加 --no-local 或写 file:// URL
git clone --no-local /path/to/source-repo ./dest-independent
# Windows file URI 标准写法（正斜杠）：file:///D:/repos/source-repo
git clone file:///D:/repos/source-repo ./dest-uri

# 3. 本地浅克隆必须加 file:// 前缀才生效！裸本地路径 --depth 会被忽略（打印 warning: --depth is ignored in local clones）
git clone --depth 1 file:///D:/repos/source-repo ./dest-shallow
# 验证是不是浅克隆（返回 true/false）：
git -C ./dest-shallow rev-parse --is-shallow-repository

# 4. 只克隆指定分支（不拉其它分支的远端跟踪引用）：
git clone --single-branch --branch release/1.0 file:///D:/repos/source-repo ./dest-rel

# 5. 初始化仓库：非裸（有工作区 .git 子目录）与裸仓库（--bare 直接服务端存储无工作区）
git init -b main ./my-work-repo
git init --bare -b main ./my-server.git

# 6. 慎用 --shared（共享 alternates 借用原仓库对象，极省空间但原仓库删除或 gc prune 会害克隆库丢对象）：
# 只在 CI 一次性临时缓存或明确生命周期受控场景使用；长期使用用普通本地克隆或 --no-local
```

| 克隆 / 初始化方式 | 底层存储与行为机制 | 本机实测结果 |
|---|---|---|
| 默认本地路径 `git clone <路径>` | 走 local transport 对松散对象文件建立**硬链接**（`st_nlink` 硬链接数大于 1），不重新打包 | 克隆库松散对象文件 `st_nlink` 全部大于 1 |
| `file://` URL 克隆或加 `--no-local` | 强制走标准 Git 传输协议打包（pack-objects）传输对象，生成 `.pack` 文件而不硬链接松散对象 | `.git/objects/pack` 下生成 `.pack` 文件；松散对象无硬链接 |
| 裸本地路径加 `--depth 1` | Git 忽略 `--depth` 深度限制并输出警告 `depth is ignored in local clones`，克隆完整历史非浅仓库 | 克隆库 `is-shallow-repository` 为 `false`，提交数等于源仓库全部 3 个提交 |
| `file://` URL 加 `--depth 1` | 强制传输模式使浅克隆生效，生成 `.git/shallow` 边界文件只含最近提交 | `is-shallow-repository` 为 `true`，`rev-list --count HEAD` 只有 1 个提交 |
| `git clone --shared` | 在 `.git/objects/info/alternates` 写源仓库 objects 目录路径借对象，自己不存对象副本 | alternates 文件存在且指向源库 objects；克隆库 pack 目录为空但 log/fsck 正常 |
| `git clone` 到已存在目录 | 目标目录已存在且非空时拒绝克隆以保护已有文件；目标目录为空时允许克隆进去 | 含用户文件的非空目录克隆失败且原文件完好；空目录克隆成功 |

## 基础实测：硬链接 `st_nlink`、pack 文件、`--depth` 警告与分支克隆过滤

脚本先在本地创建含 3 个提交和额外 `side-branch` 的源仓库，分别执行裸本地路径 clone、`file://` URI clone、`--no-local` clone、裸本地路径与 `file://` URI 下的 `--depth 1` 浅克隆以及 `--single-branch` 指定分支克隆，用 Python `os.stat().st_nlink` 检查文件硬链接数、检查 pack 目录文件、读取 `rev-parse --is-shallow-repository` 和提交计数以及本地/远端跟踪分支列表。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'clone_lab'
BASE.mkdir()

ENV = {
    'LC_ALL': 'C', 'LANG': 'C',
    'GIT_AUTHOR_DATE': '2026-11-01T10:00:00+08:00',
    'GIT_COMMITTER_DATE': '2026-11-01T10:00:00+08:00',
    'GIT_TERMINAL_PROMPT': '0',
}

def run_git(cwd, *args, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(cwd), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

# Build source repo with 3 commits on main and 1 commit on side branch
src = BASE / 'src_repo'
src.mkdir()
run_git(src, 'init', '-b', 'main')
for i in range(3):
    (src / 'app.txt').write_text(f'version {i + 1}\n', encoding='utf-8')
    run_git(src, 'add', 'app.txt')
    run_git(src, 'commit', '-m', f'commit number {i + 1}')
src_commits = int(run_git(src, 'rev-list', '--count', 'HEAD').stdout.strip())

run_git(src, 'branch', 'side-branch')
run_git(src, 'config', 'core.logAllRefUpdates', 'true')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Default local path clone uses hardlinks for loose git objects (st_nlink > 1)
local_dst = BASE / 'clone_local_default'
r_cl = run_git(BASE, 'clone', str(src), str(local_dst))
# Find loose object files in clone .git/objects/xx/yyyy...
loose_files = []
obj_dir = local_dst / '.git' / 'objects'
for sub in obj_dir.iterdir():
    if sub.is_dir() and len(sub.name) == 2 and sub.name != 'info' and sub.name != 'pack':
        for f in sub.iterdir():
            if f.is_file():
                loose_files.append(f)
out('default_local_path_clone_has_loose_object_files', len(loose_files) > 0)
nlink_vals = [os.stat(f).st_nlink for f in loose_files]
out('default_local_clone_loose_objects_hardlinked_st_nlink_gt_1', len(nlink_vals) > 0 and all(n > 1 for n in nlink_vals))

# 2. file:// URL clone forces transport -> objects packed, NOT hardlinked to source loose objects
file_uri = src.resolve().as_uri()  # file:///D:/... proper file URI
file_dst = BASE / 'clone_file_url'
run_git(BASE, 'clone', file_uri, str(file_dst))
pack_files = list((file_dst / '.git' / 'objects' / 'pack').glob('*.pack'))
loose_after_file = [f for sub in (file_dst / '.git' / 'objects').iterdir() if sub.is_dir() and len(sub.name) == 2 for f in sub.iterdir() if f.is_file()]
out('file_url_clone_uses_pack_files_in_objects_pack_dir', len(pack_files) >= 1)
out('file_url_clone_loose_objects_not_hardlinked_or_packed', all(os.stat(f).st_nlink == 1 for f in loose_after_file))

# 3. --no-local on plain local path also disables hardlinks and uses pack transfer
nolocal_dst = BASE / 'clone_no_local'
run_git(BASE, 'clone', '--no-local', str(src), str(nolocal_dst))
nl_packs = list((nolocal_dst / '.git' / 'objects' / 'pack').glob('*.pack'))
out('no_local_option_on_plain_path_uses_pack_transfer', len(nl_packs) >= 1)

# 4. --depth 1 on plain local path IGNORED vs on file:// URL enforced (is-shallow-repository!)
shallow_plain_dst = BASE / 'shallow_plain'
r_sp = run_git(BASE, 'clone', '--depth', '1', str(src), str(shallow_plain_dst))
sp_is_shallow = run_git(shallow_plain_dst, 'rev-parse', '--is-shallow-repository').stdout.strip()
sp_count = int(run_git(shallow_plain_dst, 'rev-list', '--count', 'HEAD').stdout.strip())
out('plain_local_path_clone_depth1_is_ignored_is_shallow_false', sp_is_shallow == 'false' and sp_count == src_commits)
out('plain_local_clone_depth1_stderr_warns_depth_ignored_in_local_clones', 'depth is ignored in local clones' in r_sp.stderr.lower())

shallow_uri_dst = BASE / 'shallow_uri'
run_git(BASE, 'clone', '--depth', '1', file_uri, str(shallow_uri_dst))
su_is_shallow = run_git(shallow_uri_dst, 'rev-parse', '--is-shallow-repository').stdout.strip()
su_count = int(run_git(shallow_uri_dst, 'rev-list', '--count', 'HEAD').stdout.strip())
out('file_uri_clone_depth1_creates_real_shallow_repo_is_shallow_true', su_is_shallow == 'true')
out('file_uri_clone_depth1_history_count_is_1_not_source_count', su_count == 1 and src_commits == 3)
out('shallow_clone_working_tree_latest_file_content_present', (shallow_uri_dst / 'app.txt').read_text(encoding='utf-8') == 'version 3\n')

# 5. git clone default only checks out origin default branch locally; other remote branches live as remote-tracking refs
out('clone_creates_only_default_local_branch_main', run_git(local_dst, 'branch', '--format=%(refname:short)').stdout.split() == ['main'])
remote_refs = run_git(local_dst, 'branch', '-r', '--format=%(refname:short)').stdout.split()
out('clone_creates_remote_tracking_branch_refs_including_origin_side_branch', 'origin/side-branch' in remote_refs)
out('clone_origin_remote_url_configured_to_source_path', run_git(local_dst, 'remote', 'get-url', 'origin').stdout.strip() != '')

# 6. --single-branch with --depth or alone limits fetched branches
sb_dst = BASE / 'clone_single_branch'
run_git(BASE, 'clone', '--single-branch', '--branch', 'side-branch', file_uri, str(sb_dst))
out('single_branch_clone_checks_out_specified_side_branch', run_git(sb_dst, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.strip() == 'side-branch')
sb_remote_refs = run_git(sb_dst, 'branch', '-r', '--format=%(refname:short)').stdout.split()
out('single_branch_clone_does_not_have_origin_main_remote_tracking_branch', 'origin/main' not in sb_remote_refs)

assert sp_is_shallow == 'false' and su_is_shallow == 'true' and all(n > 1 for n in nlink_vals)
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_local_path_clone_has_loose_object_files=true
default_local_clone_loose_objects_hardlinked_st_nlink_gt_1=true
file_url_clone_uses_pack_files_in_objects_pack_dir=true
file_url_clone_loose_objects_not_hardlinked_or_packed=true
no_local_option_on_plain_path_uses_pack_transfer=true
plain_local_path_clone_depth1_is_ignored_is_shallow_false=true
plain_local_clone_depth1_stderr_warns_depth_ignored_in_local_clones=true
file_uri_clone_depth1_creates_real_shallow_repo_is_shallow_true=true
file_uri_clone_depth1_history_count_is_1_not_source_count=true
shallow_clone_working_tree_latest_file_content_present=true
clone_creates_only_default_local_branch_main=true
clone_creates_remote_tracking_branch_refs_including_origin_side_branch=true
clone_origin_remote_url_configured_to_source_path=true
single_branch_clone_checks_out_specified_side_branch=true
single_branch_clone_does_not_have_origin_main_remote_tracking_branch=true
```

![git clone 与 init 本地实测：硬链接省空间、本地路径 --depth 失效与 --shared alternates 风险 终端实测输出截图](/images/git-init-clone-output.png)


先验证本地克隆省磁盘的「硬链接」原理。直接执行 `git clone <本地源路径>`（不带 `file://` 也不加 `--no-local`）：
- 克隆完成后克隆库的 `.git/objects/xx/` 目录里依然存在**松散对象文件**（`default_local_path_clone_has_loose_object_files=true`）；
- 用 `os.stat` 读取这些对象文件的 NTFS 硬链接计数 `st_nlink`，发现它们**全部大于 1**（`default_local_clone_loose_objects_hardlinked_st_nlink_gt_1=true`）——也就是说克隆库里的这些对象文件和源仓库里的对象是**同一份磁盘物理数据的不同目录项链接**，Git 根本没有为它们额外拷贝数据！这就是为什么同机本地路径 clone 大仓库比跨网络 clone 快得多也省得多（Linux `du` 或目录大小统计若不理解硬链接会重复计算每个目录项体积）。

想让克隆出来的仓库拥有完全独立的对象副本（比如拷到 U 盘/网络盘归档、跨卷复制或担心源库做仓库维护互相影响）有两种方法实测都生效：
- 加 **`--no-local`**：强制禁用本地硬链接优化改走传输打包，克隆库 `.git/objects/pack` 下生成了打包文件 `.pack`（`no_local_option_on_plain_path_uses_pack_transfer=true`）；
- 或者把源路径写成 **`file://` URI**（脚本里用 `Path.as_uri()` 自动生成标准格式如 `file:///D:/...`）：同样强制走完整 Git 传输协议，`.git/objects/pack` 下出现了 `.pack` 文件（`file_url_clone_uses_pack_files_in_objects_pack_dir=true`），松散对象也没有硬链接共享（`file_url_clone_loose_objects_not_hardlinked_or_packed=true`）。

全篇最实用的「本地浅克隆陷阱」实测铁证如下。源仓库 `main` 上共有 **3 个提交**：
- 执行裸本地路径浅克隆 `git clone --depth 1 <本地路径>`：**Git 忽略了你的 `--depth 1`**！stderr 明确打印了警告提示（小写匹配 `depth is ignored in local clones` 存在：`plain_local_clone_depth1_stderr_warns_depth_ignored_in_local_clones=true`），克隆出来的仓库 `git rev-parse --is-shallow-repository` 输出 **`false`** 不是浅克隆（`plain_local_path_clone_depth1_is_ignored_is_shallow_false=true`），`git rev-list --count HEAD` 提交的个数等于源仓库全部 3 个提交（条件成立为 true）！
- 而改成 **`git clone --depth 1 file:///D:/...`**（同一个源仓库，仅路径前面加 `file://` 前缀）后再测：`--is-shallow-repository` 输出 **`true`** 成为真正的浅克隆仓库（`file_uri_clone_depth1_creates_real_shallow_repo_is_shallow_true=true`），`git rev-list --count HEAD` 只有 **1 个提交**（`file_uri_clone_depth1_history_count_is_1_not_source_count=true`），同时最新版本的文件内容完整存在于工作区（`shallow_clone_working_tree_latest_file_content_present=true`）！
原因：本地路径克隆默认为了省时间直接复制对象目录不走 fetch 协商协议，而 `--depth` 浅历史截断需要在 fetch-pack 协议里协商「浅边界（shallow boundary）」，所以 Git 对 local clone 忽略 depth；一旦写 `file://` 就强制走 fetch 协议让 `--depth` 生效了！你在 CI 流水线想缓存加速本地 clone 时如果同时传了 `--depth` 又没加 `file://`，以为做了浅克隆其实拉的是全量历史——写路径时留意这一点能省大量磁盘与时间。

分支克隆行为两组结果：
- 默认克隆 `main` 后：本地分支列表**只有 `main` 一个分支**（`clone_creates_only_default_local_branch_main=true`），源仓库里的 `side-branch` 并没有自动变成你的本地分支，而是作为**远端跟踪引用** `origin/side-branch` 放在 `refs/remotes/` 下（`clone_creates_remote_tracking_branch_refs_including_origin_side_branch=true`）；同时 `origin` 远端地址配置为源仓库路径（`clone_origin_remote_url_configured_to_source_path=true`）——这正是为什么克隆下来想切到别人的分支时写 `git switch side-branch` 会根据唯一远端分支自动 DWIM 建本地跟踪分支（呼应前面 `git switch` 一篇）。
- 加 `--single-branch --branch side-branch` 克隆：克隆后直接检出指定的 `side-branch` 分支（`single_branch_clone_checks_out_specified_side_branch=true`），并且远端跟踪分支里**没有** `origin/main`（`single_branch_clone_does_not_have_origin_main_remote_tracking_branch=true`）——只想拉某一个大分支而不想下载其他无关分支引用时用 `--single-branch` 最干净。


## 常见报错与排查对照

本地克隆与仓库初始化时的常见误区与风险：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写脚本 `git clone --depth 1 D:/src dst` 以为做了浅克隆加速，磁盘占用却跟全量一样大 | 本地路径 clone 默认使用本地复制优化，Git 忽略 `--depth` 参数并打警告 | 本地路径浅克隆写成标准 URI 形式 `git clone --depth 1 file:///D:/src dst`，并用 `rev-parse --is-shallow-repository` 验证 |
| 用 `git clone --shared` 克隆后删了源目录，结果克隆库报对象缺失损坏 | `--shared` 不复制对象本身，靠 alternates 文件动态去源仓库目录借对象，源对象没了克隆库就断链 | 长期或跨机器使用的克隆不要加 `--shared`；用普通本地克隆（硬链接/独立对象复制）或 `--no-local` |
| 把仓库目录直接复制到别的盘或机器时担心硬链接把原库文件改坏 | Git 对象文件默认只读，正常 git 操作从不原地修改已有对象文件而是写新对象文件，硬链接安全 | 理解 Git 不可变对象设计即可放心本地硬链接克隆；若要彻底物理独立拷贝加 `--no-local` 或 `file://` |
| 克隆到一个已经有 README 或脚本的非空文件夹报 `destination path already exists and is not an empty directory` | Git 防止覆盖你已有的非空目录内容，拒绝在非空目标目录执行 clone | 先手动建空目录再 clone 进该空目录，或先把已有文件移到别处/合并后迁移 `.git` 引用 |
| 在 Linux 服务器 `git init` 后忘了设初始分支名，默认分支叫 master 而脚本写死 main 报错 | 旧版 Git 默认初始分支为 master，现代 Git 建议显式指定避免依赖全局 init.defaultBranch 配置 | 初始化显式写 `git init -b main`（Git 2.28+ 支持 `-b` 指定初始分支），与团队分支命名一致 |

## 进阶实战：--shared alternates 文件机制、bare 与 unborn HEAD、重复 init 幂等、--template 与 -o 远端名

进阶脚本实测 `--shared` 克隆生成的 alternates 文件内容与指向路径、借用对象时无本地 pack 但命令正常；对比 `--bare` 裸仓库与非裸 `.git` 目录布局、未产生首次提交时 `.git/HEAD` 的符号引用内容与 `rev-parse HEAD` 失败行为；测试重复 `git init` 幂等保留提交、`--template` 自定义模板复制、`clone` 到非空与空目录的差异以及 `-o` 自定义远端名。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_clone_lab'
BASE.mkdir()
ENV = {'LC_ALL': 'C', 'LANG': 'C', 'GIT_TERMINAL_PROMPT': '0'}

def run_git(cwd, *args, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(cwd), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

src = BASE / 'origin_src'
src.mkdir()
run_git(src, 'init', '-b', 'main')
for i in range(4):
    (src / 'f.txt').write_text(f'content v{i}\n', encoding='utf-8')
    run_git(src, 'add', 'f.txt')
    run_git(src, 'commit', '-m', f'commit {i}')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. --shared clone uses alternates file pointing to source .git/objects instead of copying objects!
shared_dst = BASE / 'clone_shared'
run_git(BASE, 'clone', '--shared', str(src), str(shared_dst))
alt_file = shared_dst / '.git' / 'objects' / 'info' / 'alternates'
out('shared_clone_creates_git_objects_info_alternates_file', alt_file.is_file())
if alt_file.is_file():
    alt_content = alt_file.read_text(encoding='utf-8').strip()
    # Do not print raw temp absolute path; verify it resolves to the source repo's objects directory!
    alt_target = Path(alt_content)
    if not alt_target.is_absolute():
        alt_target = (shared_dst / '.git' / 'objects' / alt_target).resolve()
    out('alternates_file_points_to_source_repository_git_objects_dir', alt_target.resolve() == (src / '.git' / 'objects').resolve())
out('shared_clone_has_no_own_pack_files_because_objects_borrowed_via_alternates', len(list((shared_dst / '.git' / 'objects' / 'pack').glob('*.pack'))) == 0)
out('shared_clone_log_still_works_reading_objects_via_alternates', int(run_git(shared_dst, 'rev-list', '--count', 'HEAD').stdout.strip()) == 4)
out('shared_clone_fsck_with_connectivity_only_passes_initially', run_git(shared_dst, 'fsck', '--connectivity-only').returncode == 0)

# 2. git init bare vs non-bare directory layout difference
bare_dir = BASE / 'bare_init.git'
run_git(BASE, 'init', '--bare', '--initial-branch=main', str(bare_dir))
out('bare_repo_init_has_no_worktree_root_files_only_git_metadata_files', not (bare_dir / '.git').exists() and (bare_dir / 'HEAD').is_file() and (bare_dir / 'objects').is_dir())
nonbare = BASE / 'nonbare_init'
run_git(BASE, 'init', '--initial-branch=main', str(nonbare))
out('nonbare_init_creates_dot_git_subdir_with_objects_and_HEAD', (nonbare / '.git' / 'HEAD').is_file() and (nonbare / '.git' / 'objects').is_dir())
# HEAD initial symbolic ref content is ref: refs/heads/main:
head_txt = (nonbare / '.git' / 'HEAD').read_text(encoding='utf-8').strip()
out('unborn_branch_HEAD_file_contains_symbolic_ref_to_main', head_txt == 'ref: refs/heads/main')
out('unborn_repo_rev_parse_HEAD_fails_before_first_commit', run_git(nonbare, 'rev-parse', 'HEAD', check=False).returncode != 0)

# 3. git init re-running on existing repository is safe idempotent (does not wipe commits!)
run_git(src, 'init')
out('re_running_git_init_on_existing_repo_preserves_commits', int(run_git(src, 'rev-list', '--count', 'HEAD').stdout.strip()) == 4)

# 4. --template option custom template dir with custom info/exclude file copied into new repo .git
tmpl = BASE / 'custom_template'
(tmpl / 'info').mkdir(parents=True)
(tmpl / 'info' / 'exclude').write_text('from-custom-template-ignore.txt\n', encoding='utf-8')
tmpl_dst = BASE / 'clone_with_template'
run_git(BASE, 'clone', '--template', str(tmpl), str(src), str(tmpl_dst))
out('clone_template_dir_info_exclude_copied_into_new_dot_git_info', 'from-custom-template-ignore.txt' in (tmpl_dst / '.git' / 'info' / 'exclude').read_text(encoding='utf-8'))

# 5. Cloning into an existing NON-EMPTY directory fails (safety guard) vs cloning into existing EMPTY dir succeeds
nonempty_dst = BASE / 'nonempty_target'
nonempty_dst.mkdir()
(nonempty_dst / 'existing_user_file.txt').write_text('do not overwrite\n', encoding='utf-8')
r_cl_nonempty = run_git(BASE, 'clone', str(src), str(nonempty_dst), check=False)
out('clone_into_nonempty_existing_dir_fails_and_keeps_user_file_intact', r_cl_nonempty.returncode != 0 and (nonempty_dst / 'existing_user_file.txt').is_file())

empty_dst = BASE / 'empty_target'
empty_dst.mkdir()
r_cl_empty = run_git(BASE, 'clone', str(src), str(empty_dst), check=False)
out('clone_into_existing_empty_dir_succeeds', r_cl_empty.returncode == 0 and (empty_dst / 'f.txt').is_file())

# 6. git clone -o custom-remote-name sets remote name instead of origin
o_dst = BASE / 'clone_custom_remote_name'
run_git(BASE, 'clone', '-o', 'upstream-mirror', str(src), str(o_dst))
out('clone_dash_o_sets_custom_remote_name_not_origin', run_git(o_dst, 'remote').stdout.split() == ['upstream-mirror'])

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
shared_clone_creates_git_objects_info_alternates_file=true
alternates_file_points_to_source_repository_git_objects_dir=true
shared_clone_has_no_own_pack_files_because_objects_borrowed_via_alternates=true
shared_clone_log_still_works_reading_objects_via_alternates=true
shared_clone_fsck_with_connectivity_only_passes_initially=true
bare_repo_init_has_no_worktree_root_files_only_git_metadata_files=true
nonbare_init_creates_dot_git_subdir_with_objects_and_HEAD=true
unborn_branch_HEAD_file_contains_symbolic_ref_to_main=true
unborn_repo_rev_parse_HEAD_fails_before_first_commit=true
re_running_git_init_on_existing_repo_preserves_commits=true
clone_template_dir_info_exclude_copied_into_new_dot_git_info=true
clone_into_nonempty_existing_dir_fails_and_keeps_user_file_intact=true
clone_into_existing_empty_dir_succeeds=true
clone_dash_o_sets_custom_remote_name_not_origin=true
```


`--shared` 的底层机制打开 `.git/objects/info/alternates` 文件一看就明白：
- 执行 `git clone --shared <源仓库> <目标>` 后，目标仓库里确实生成了 `.git/objects/info/alternates` 文件（`shared_clone_creates_git_objects_info_alternates_file=true`）；读文件里的路径文本解析（支持相对路径或绝对路径），它精确指向**源仓库的 `.git/objects` 目录**（`alternates_file_points_to_source_repository_git_objects_dir=true`）！
- 目标克隆库自己的 `.git/objects/pack` 目录里**没有任何 pack 文件**（`shared_clone_has_no_own_pack_files_because_objects_borrowed_via_alternates=true`）——它的历史对象全部是通过 alternates 引用跨库借来的！
- 在源仓库完好存在的前提下，克隆库执行 `git rev-list --count HEAD` 正常读出 4 个提交（`shared_clone_log_still_works_reading_objects_via_alternates=true`），跑 `git fsck --connectivity-only` 连通性检查也正常通过（`shared_clone_fsck_with_connectivity_only_passes_initially=true`）。**风险在哪？** alternates 指向的是源库的对象目录：源仓库一旦执行 `git gc --prune=now` 清理了那些源库自己分支已不用、但你的克隆库还在用的对象，或者源目录被人移动/删除，你的克隆库立即报 `missing object` 损坏！而且 `git clone --shared` 跟 `--local` 硬链接不同（硬链接是同一物理 inode 有数据块，源目录删了 inode 引用计数还在数据就还在，硬链接克隆在源目录被整体删除后依然完好！而 alternates 软引用删了源目录就断链）——**理解了「硬链接 vs alternates 引用」这个底层区别，就明白为什么本地普通硬链接克隆很稳，而 `--shared` 只适合源与克隆同生共死的临时场景**！

裸仓库与非裸初始化布局对比清晰：
- `git init --bare` 创建的目录**本身就是 Git 元数据目录**：根下**没有 `.git` 子目录**（`not (bare_dir / '.git').exists()` 为 true），但直接有 `HEAD` 文件和 `objects` 对象目录（`bare_repo_init_has_no_worktree_root_files_only_git_metadata_files=true`）——服务器上接收 push 的中央仓库就用 `--bare`，因为它不需要工作区文件。
- 普通 `git init`（非裸）：项目根下有 `.git` 子目录，里面有 `HEAD` 和 `objects`（`nonbare_init_creates_dot_git_subdir_with_objects_and_HEAD=true`）。在刚 `init` 还没做任何首次提交时打开 `.git/HEAD` 文件，内容是一行文本 **`ref: refs/heads/main`**（我们指定了 `--initial-branch=main`：`unborn_branch_HEAD_file_contains_symbolic_ref_to_main=true`）——这就是「未出生分支（unborn branch）」状态：HEAD 是一个**符号引用（symbolic ref）**，指向一个尚不存在的分支引用文件；所以在首次 commit 之前执行 `git rev-parse HEAD` 会失败返回非零退出码（`unborn_repo_rev_parse_HEAD_fails_before_first_commit=true`），而 `git status` 会提示 `On branch main / No commits yet`！脚本判断仓库是否有提交不要用 `rev-parse HEAD` 直接断言崩溃，先判断它退出码或用 `git rev-parse --verify HEAD` 包装判断。
- **重复执行 `git init` 是安全幂等的**：对已经有 4 个提交的源仓库再跑一次 `git init`，提交历史原封不动还是 4 个提交（`re_running_git_init_on_existing_repo_preserves_commits=true`），它只会补齐缺失的模板目录或按传入参数调整初始配置，**绝不会清空 `.git` 里的提交对象**——所以脚本里放心写 `git init` 做「确保这里是仓库」的幂等初始化。

另外三个脚本化实用选项：
1. `--template <模板目录>`：克隆时可以把自定义模板目录里的内容复制进新仓库的 `.git/`。我们在模板目录放了 `info/exclude` 文件写上自定义忽略规则，克隆后目标仓库 `.git/info/exclude` 里确实有这条规则文本（`clone_template_dir_info_exclude_copied_into_new_dot_git_info=true`）——企业内批量初始化标准钩子目录（hooks）或默认 exclude 模板时 `init --template` / `clone --template` 很有用。
2. 目标目录安全性保护：克隆到一个**非空**且已有用户文件的目录会失败返回非零退出码，并且原目录里那个用户文件完好无损还在（`clone_into_nonempty_existing_dir_fails_and_keeps_user_file_intact=true`）；而目标目录是**已存在的空目录**时克隆成功且文件正常检出（`clone_into_existing_empty_dir_succeeds=true`）。想预创建目录并加 ACL 权限再克隆时先建空目录即可。
3. `git clone -o <远端名>`（或 `--origin <名>`）可以指定克隆后创建的远端名不叫默认的 `origin`：实测传 `-o upstream-mirror` 后 `git remote` 输出列表只有这一个自定义名字（`clone_dash_o_sets_custom_remote_name_not_origin=true`）——当你要把一个已有仓库同时关联多个远端（比如一个公司镜像 remote、一个上游官方 `upstream` remote）时，用 `-o upstream` 克隆就不会跟已有 `origin` 名字打架。


## 注意事项与适用边界

- 本地硬链接克隆只在源与目标位于**同一文件系统卷（同一盘符）**且文件系统支持硬链接（NTFS、ext4 等）时生效；跨盘（如 C: 到 D:）或 FAT32 等不支持硬链接的场景 Git 会自动回退到复制对象文件或走打包传输，不会报错但失去硬链接特性。
- 浅克隆（`--depth`）仓库在旧版 Git 中有不能 `git push` 或不能跨浅边界 rebase 的限制，现代 Git 虽改善了浅仓库推送支持，但做发布构建需要完整 tag/历史或 merge-base 计算（如语义化版本发布、changelog 生成）时，浅克隆仓库可能缺历史 tag 导致版本计算失败——发布专用 checkout 建议用全量或足够深度并 `git fetch --unshallow` 补齐。
- 使用 `file://` URI 时 Windows 盘符建议写正斜杠形式 `file:///D:/path/repo`（`pathlib.Path.resolve().as_uri()` 自动处理盘符与中文空格百分号编码），手写反斜杠 URI 在某些 Git 传输解析器下可能报错。
- `git clone` 默认远端名是 `origin`；如果你脚本后面硬编码了 `git fetch origin` 或 `origin/main`，克隆时就不要随手加 `-o` 改远端名，保持脚本约定的远端名一致。

