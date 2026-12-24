---
title: git submodule 核心机制与三大坑实测：gitlink 指针、file 协议拦截与 pull 不更新
slug: git-submodule
summary: 实测 submodule 提交指针锁定、本地 file 协议拦截、pull 不更新与打包丢文件。
category: git-github
tools:
- git
toolVersion: git 2.45.2 (Windows) / Python 3.13.10
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- git
- git-workflow
- troubleshooting
---

`git submodule` 是一个口碑两极分化的 Git 功能：用对了它能让主仓库精确钉死依赖库版本，用错了天天有人抱怨「我明明 clone 了仓库为什么子目录是空的」「我 `git pull` 了代码为什么子模块还是旧版」「打包发版怎么漏了子模块代码」。

这些抱怨几乎都源于没理解 submodule 的本质：**主仓库根本不保存子模块的文件内容，只在索引里存一个特殊模式的提交号（gitlink）**。这篇在本机临时目录建两个真实仓库实测 submodule 的存储模式、`git clone` 默认行为、本地 `file` 协议安全拦截，以及「`git pull` 不更新子模块」和「`git archive` 不含子模块文件」两个发版大坑。

## 操作与核心参数

克隆带子模块的项目与初始化标准命令（本地路径测试时 Git 安全策略需要显式允许 `protocol.file.allow`）：

```bash
# 克隆时一步到位拉取并初始化所有子模块（推荐日常克隆加 --recurse-submodules）
git clone --recurse-submodules https://example.com/main-repo.git

# 已经普通 clone 了（发现子目录是空的），再补初始化：
git submodule update --init --recursive

# 本地路径子模块在非交互/测试脚本里若遇 transport 'file' not allowed：
git -c protocol.file.allow=always submodule update --init
```

| 机制 / 命令 | 实测现象与原因 | 正确认知与做法 |
|---|---|---|
| 主仓库里子模块的存储模式 | `git ls-files -s vendor/sub` 首列模式为 `160000`（gitlink 特殊文件模式），只存一个子模块 commit SHA | 主仓库 commit 钉的是子模块**某一个具体提交快照**，不是分支名或「最新代码」 |
| `.gitmodules` 文件 | 记录 `path = vendor/sub` 与 `url = ...` 的纯文本文件，进版本库 | 它只告诉新克隆者子模块在哪里拉；具体检哪个 commit 由 gitlink SHA 决定 |
| 普通 `git clone` 后子模块目录 | 目录存在但**为空**，`git submodule status` 输出以 `-` 开头表示未初始化 | 新克隆子模块项目必须执行 `git submodule update --init`（或克隆时加 `--recurse-submodules`） |
| 本地路径 `protocol.file` 传输安全限制 | 现代 Git 默认 `protocol.file.allow=user`：用户直接在命令行指定的 clone 允许，而 `submodule update` 后台非交互拉取本地 file 地址会被拒绝（`transport 'file' not allowed`） | 本机可信测试/脚本中加 `-c protocol.file.allow=always`；网上陌生人仓库里的 `.gitmodules` 指向可疑本地路径时不要无脑 allow |
| `submodule update --init` 后子模块 HEAD | 处于 **detached HEAD**（游离头指针，检出了具体 commit SHA 而不是本地分支名）状态 | 想进子模块改代码要先 `cd vendor/sub && git switch -c fix-branch` 建分支再改再提交，回到主仓库再提交一次更新后的 gitlink |
| `git pull` 主仓库（进阶） | 只更新主仓库里的 gitlink 指针引用，**不会自动同步子模块工作目录文件**（仍停旧版） | `git pull` 后记得跑 `git submodule update`；或配置 `git config submodule.recurse true` / 用 `git pull --recurse-submodules` |

## 本机实测：gitlink 160000 模式、空子目录、file 协议拦截与钉住 v1 不拉 v2

基础脚本在沙盒中建子仓库 `sub-src`（先提交 `version.txt` 为 `v1-content` 打 tag `v1.0`，后续再推进到 `v2-content` 打 `v2.0`），主仓库添加子模块钉住 v1 后，测试普通 `clone` 后子目录状态、`submodule update --init` 不带 `-c protocol.file.allow=always` 的真实结果，以及带允许参数初始化后子模块里拿到的版本是 `v1` 还是最新的 `v2`。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`python demo.py`），你可以直接复制保存后运行复现：

```python
import os
import shutil
import subprocess
from pathlib import Path

GIT = shutil.which('git')
assert GIT

LAB = Path.cwd() / 'submod-lab'
HOOKS = LAB / 'hooks'
HOOKS.mkdir(parents=True)

ENV = {
    **os.environ,
    'GIT_CONFIG_NOSYSTEM': '1',
    'GIT_CONFIG_GLOBAL': str(LAB / 'gitconfig'),
    'GIT_TERMINAL_PROMPT': '0',
    'GIT_PAGER': 'cat',
    'GIT_AUTHOR_NAME': 'Lab', 'GIT_AUTHOR_EMAIL': 'lab@example.test',
    'GIT_COMMITTER_NAME': 'Lab', 'GIT_COMMITTER_EMAIL': 'lab@example.test',
}


def git(args, cwd=LAB, allow=1, check=True):
    cmd = [GIT] + (['-c', 'protocol.file.allow=always'] if allow else []) + list(args)
    r = subprocess.run(cmd, cwd=str(cwd), env=ENV, capture_output=True, timeout=40)
    out = (r.stdout + r.stderr).decode('utf-8', errors='replace').replace('\r\n', '\n')
    if check and r.returncode != 0:
        raise AssertionError(f'git {args} rc={r.returncode}:\n{out}')
    return r.returncode, out.strip()


def setup_repo(path):
    path.mkdir(parents=True, exist_ok=True)
    git(['init', '-q', '-b', 'main'], cwd=path, allow=0)
    git(['config', 'user.name', 'Lab'], cwd=path, allow=0)
    git(['config', 'user.email', 'lab@example.test'], cwd=path, allow=0)
    git(['config', 'commit.gpgsign', 'false'], cwd=path, allow=0)
    git(['config', 'core.hooksPath', str(HOOKS)], cwd=path, allow=0)


# Build submodule source repo with v1 and v2 commits and tags
sub_src = LAB / 'sub-src'
setup_repo(sub_src)
(sub_src / 'version.txt').write_text('v1-content\n', encoding='utf-8')
(sub_src / 'lib.js').write_text('export const v = 1;\n', encoding='utf-8')
git(['add', '.'], cwd=sub_src, allow=0)
git(['commit', '-q', '-m', 'v1 release'], cwd=sub_src, allow=0)
git(['tag', 'v1.0'], cwd=sub_src, allow=0)
sha_v1 = git(['rev-parse', 'HEAD'], cwd=sub_src, allow=0)[1]

# Create main repo and add submodule at current (v1) commit
main_repo = LAB / 'main-repo'
setup_repo(main_repo)
(main_repo / 'app.js').write_text('import "./vendor/sub/lib.js";\n', encoding='utf-8')
git(['add', '.'], cwd=main_repo, allow=0)
git(['commit', '-q', '-m', 'main init'], cwd=main_repo, allow=0)

# Test default file transport policy on non-interactive submodule update later; add submodule now
rc_add, out_add = git(['submodule', 'add', '-q', str(sub_src), 'vendor/sub'], cwd=main_repo, allow=1, check=False)
assert rc_add == 0, out_add
git(['commit', '-q', '-m', 'add submodule at v1'], cwd=main_repo, allow=0)

# Inspect gitlink mode 160000 and .gitmodules
ls_files_line = git(['ls-files', '-s', 'vendor/sub'], cwd=main_repo, allow=0)[1]
mode = ls_files_line.split()[0]
gitmodules_text = (main_repo / '.gitmodules').read_text(encoding='utf-8')
sub_sha_in_main = git(['rev-parse', 'HEAD:vendor/sub'], cwd=main_repo, allow=0)[1]

# Advance sub-src to v2 AFTER main pinned v1
(sub_src / 'version.txt').write_text('v2-content\n', encoding='utf-8')
(sub_src / 'lib.js').write_text('export const v = 2;\n', encoding='utf-8')
git(['commit', '-qam', 'v2 release'], cwd=sub_src, allow=0)
git(['tag', 'v2.0'], cwd=sub_src, allow=0)
sha_v2 = git(['rev-parse', 'HEAD'], cwd=sub_src, allow=0)[1]
assert sha_v1 != sha_v2 and sub_sha_in_main == sha_v1

# Fresh clone main WITHOUT allow flag for submodule update first to observe real Git file transport policy
fresh = LAB / 'fresh-clone'
git(['clone', '-q', str(main_repo), str(fresh)], cwd=LAB, allow=1)
empty_sub_on_plain_clone = list((fresh / 'vendor' / 'sub').iterdir()) == []
_, st_status_before = git(['submodule', 'status'], cwd=fresh, allow=0)
prefix_dash = st_status_before.startswith('-')

# Try submodule update WITHOUT protocol.file.allow -> expect refusal on modern Git (security fix)
rc_noallow, out_noallow = git(['submodule', 'update', '--init'], cwd=fresh, allow=0, check=False)
blocked_default = (rc_noallow != 0 and 'file' in out_noallow)

# With explicit protocol.file.allow=always -> succeeds
rc_allow, _ = git(['submodule', 'update', '--init'], cwd=fresh, allow=1, check=True)
v1_pulled_not_v2 = (fresh / 'vendor' / 'sub' / 'version.txt').read_text(encoding='utf-8').strip() == 'v1-content'
_, symref_rc_out = git(['symbolic-ref', '-q', 'HEAD'], cwd=fresh / 'vendor' / 'sub', allow=0, check=False)
submodule_detached = symref_rc_out == ''

assert mode == '160000' and sub_sha_in_main == sha_v1
assert empty_sub_on_plain_clone and prefix_dash
assert v1_pulled_not_v2

print(f'gitlink_mode={mode} (main repo stores only one commit SHA, not sub files)')
print(f'plain_clone_subdir_empty={empty_sub_on_plain_clone} submodule_status_starts_with_minus={prefix_dash}')
print(f'default_file_transport_blocked_without_flag: exit={rc_noallow} has_transport_refusal_msg={blocked_default}')
print(f'submodule_update_init_with_allow: exit={rc_allow} got_pinned_v1_not_latest_v2={v1_pulled_not_v2} detached_head={submodule_detached}')
print(f'submodule_status_sha_matches_gitlink={sha_v1 in st_status_before}')
print('ALL_ASSERTIONS_PASSED')
```

在干净临时目录中执行 `python demo.py` 的真实输出如下（本次执行退出码为 0）：

```text
gitlink_mode=160000 (main repo stores only one commit SHA, not sub files)
plain_clone_subdir_empty=True submodule_status_starts_with_minus=True
default_file_transport_blocked_without_flag: exit=1 has_transport_refusal_msg=True
submodule_update_init_with_allow: exit=0 got_pinned_v1_not_latest_v2=True detached_head=True
submodule_status_sha_matches_gitlink=True
ALL_ASSERTIONS_PASSED
```

![git submodule 核心机制与三大坑实测：gitlink 指针、file 协议拦截与 pull 不更新 终端实测输出截图](/images/git-submodule-output.png)

几组结果把 submodule 的核心机制讲得透透的：
- `ls-files -s` 查出来的模式是 `gitlink_mode=160000`——主仓库 Git 树里子模块这一条目**只记录一个 commit SHA**（`git rev-parse HEAD:vendor/sub` 查到的 SHA 精确等于 `sub-src` 的 `sha_v1`）。
- 普通 `clone` 主仓库下来后，子模块目录确实是空的（`plain_clone_subdir_empty=True`），`git submodule status` 输出以 `-` 开头（`submodule_status_starts_with_minus=True`），这个 `-` 前缀就是「未初始化」标志。
- 直接执行不带额外配置的 `git submodule update --init` 去拉本地路径子模块时，实测返回 `exit=1` 且报错信息含 `file` 传输拒绝（`has_transport_refusal_msg=True`）——这正是 Git 为防恶意仓库通过 `file://` 子模块路径读取本机其他文件（CVE-2022-39253 等漏洞修复）加入的默认安全策略，很多人在本机路径写脚本时被它卡住却不知道原因！加上 `-c protocol.file.allow=always` 后初始化成功（`exit=0`）。
- 最关键的版本锁定验证：虽然子仓库上游后来已经推进到了 `v2-content`，但 `submodule update --init` 拉出来的是主仓库 gitlink 钉住的 `v1-content`（`got_pinned_v1_not_latest_v2=True`），并且子模块处于 detached HEAD 游离提交状态（`detached_head=True`）。这既是缺点也是优点：主仓库版本可复现、不会被子库随手一个 push 意外升级炸掉构建，但升级子库版本必须主动更新 gitlink 并提交主仓库。

## 常见报错与排查对照

团队协作使用 submodule 的高频踩坑表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 子模块改了代码提交后，别人拉主仓库看不到新功能 | 你只在子模块目录里 commit/push 了，忘了回到**主仓库** `git add vendor/sub && git commit` 提交更新后的 gitlink 指针 | 子模块改完代码的标准两步提交：先在子仓库 commit & push，再在父仓库 `git add <子模块路径>` 提交指针变化 |
| 子模块目录里改了文件后直接 detach 状态 `git checkout` 切走导致提交丢失 | 在 detached HEAD 下做的新 commit 没有任何本地分支引用指向它，一旦 HEAD 移走就变成悬空对象日后被 gc 清理 | 进子模块改代码第一件事先建分支（`git switch -c feature-xxx`）；提交推送都在子模块分支上进行 |
| 克隆主仓库时加 `--depth 1` 浅克隆导致子模块 checkout 失败（找不到旧 gitlink commit） | 浅克隆只拉了分支最新几个 commit，而父仓库钉的子模块 gitlink 指向更早的历史提交不在浅克隆里 | 对子模块用 `git submodule update --init --depth 1`（只拉所需 commit 的尝试）或在要求可复现构建的 CI 中不要对带子模块仓库浅克隆，或设置 `submodule.fetchJobs` 调优拉取 |
| CI 里 `git submodule update` 反复失败要交互输用户名密码 | CI 非交互环境无凭据缓存，私有子模块 HTTPS 认证失败 | CI 用 SSH deploy key 或预配置好 `GIT_ASKPASS` / CI Job Token 凭据；保持 `.gitmodules` 的 `url` 协议（HTTPS vs SSH）与 CI 环境可用凭据一致 |
| 想彻底去掉 submodule 改成普通目录，直接 `rm -rf` 子目录后 `git status` 显示奇怪删除/修改状态 | gitlink 索引项与 `.gitmodules` 与 `.git/modules/` 目录三处都有残留 | 规范移除步骤：`git submodule deinit -f <路径>` → `git rm -f <路径>`（会同时清理索引 gitlink 与 `.gitmodules` 对应项）→ 提交 → 再清理 `.git/modules/<路径>` 目录（或直接 commit 后子目录如需保留为普通文件先从 git 移出再复制回来） |

## 进阶实战：父库 pull 后子目录仍停旧版实证与 `git archive` 导出丢子模块代码

进阶脚本完整复现团队协作两个真实事故：先把主库推进到「子模块指向 v2」的新提交，在早先克隆的 `old-clone` 里只执行普通 `git pull`（拉取主库最新代码），看子模块 `version.txt` 是否自动变成 v2，再执行 `git submodule update` 对比变化；第二项在包含子模块的主仓库执行 `git archive --format=tar HEAD` 导出发布包并用 Python `tarfile` 列出归档内全部成员，检查主仓库自身文件与子模块文件是否都在包里。

```python
import io
import os
import shutil
import subprocess
import tarfile
from pathlib import Path

GIT = shutil.which('git')
assert GIT

LAB = Path.cwd() / 'submod-adv-lab'
HOOKS = LAB / 'hooks'
HOOKS.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(LAB / 'gitconfig'),
    'GIT_TERMINAL_PROMPT': '0', 'GIT_PAGER': 'cat',
    'GIT_AUTHOR_NAME': 'Lab', 'GIT_AUTHOR_EMAIL': 'lab@example.test',
    'GIT_COMMITTER_NAME': 'Lab', 'GIT_COMMITTER_EMAIL': 'lab@example.test',
}


def git(args, cwd=LAB, allow=1, check=True):
    cmd = [GIT] + (['-c', 'protocol.file.allow=always'] if allow else []) + list(args)
    r = subprocess.run(cmd, cwd=str(cwd), env=ENV, capture_output=True, timeout=40)
    out = (r.stdout + r.stderr).decode('utf-8', errors='replace').replace('\r\n', '\n')
    if check and r.returncode != 0:
        raise AssertionError(f'git {args} failed rc={r.returncode}:\n{out}')
    return r.returncode, out.strip()


def setup(path):
    path.mkdir(parents=True, exist_ok=True)
    git(['init', '-q', '-b', 'main'], cwd=path, allow=0)
    git(['config', 'user.name', 'Lab'], cwd=path, allow=0)
    git(['config', 'user.email', 'lab@test'], cwd=path, allow=0)
    git(['config', 'commit.gpgsign', 'false'], cwd=path, allow=0)
    git(['config', 'core.hooksPath', str(HOOKS)], cwd=path, allow=0)


sub = LAB / 'sub-src'
setup(sub)
(sub / 'version.txt').write_text('sub-v1\n', encoding='utf-8')
git(['add', '.'], cwd=sub, allow=0)
git(['commit', '-qm', 's1'], cwd=sub, allow=0)

main_repo = LAB / 'main-repo'
setup(main_repo)
(main_repo / 'app.js').write_text('console.log(1);\n', encoding='utf-8')
git(['add', '.'], cwd=main_repo, allow=0)
git(['commit', '-qm', 'm1'], cwd=main_repo, allow=0)
git(['submodule', 'add', '-q', str(sub), 'vendor/sub'], cwd=main_repo, allow=1)
git(['commit', '-qm', 'pin sub v1'], cwd=main_repo, allow=0)

# Clone old-copy now (stays at sub v1)
old_clone = LAB / 'old-clone'
git(['clone', '-q', str(main_repo), str(old_clone)], cwd=LAB, allow=1)
git(['submodule', 'update', '--init', '-q'], cwd=old_clone, allow=1)

# Bump submodule to v2 and commit new gitlink in main_repo
(sub / 'version.txt').write_text('sub-v2\n', encoding='utf-8')
git(['commit', '-qam', 's2'], cwd=sub, allow=0)
# update main_repo's submodule working tree to latest origin/main
sub_in_main = main_repo / 'vendor' / 'sub'
git(['fetch', '-q', 'origin'], cwd=sub_in_main, allow=0)
git(['merge', '-q', '--ff-only', 'origin/main'], cwd=sub_in_main, allow=0)
_, st_dirty = git(['status', '--porcelain'], cwd=main_repo, allow=0)
gitlink_modified_in_status = ('vendor/sub' in st_dirty)
git(['commit', '-qam', 'bump sub to v2'], cwd=main_repo, allow=0)

# Plain git pull on old_clone does NOT touch submodule working tree by default!
git(['pull', '-q', 'origin', 'main'], cwd=old_clone, allow=0)
val_after_plain_pull = (old_clone / 'vendor' / 'sub' / 'version.txt').read_text(encoding='utf-8').strip()
rc_pull_sub, _ = git(['submodule', 'update', '-q'], cwd=old_clone, allow=1)
val_after_sub_update = (old_clone / 'vendor' / 'sub' / 'version.txt').read_text(encoding='utf-8').strip()

# git archive HEAD does NOT include submodule file contents!
rc_arc, _ = subprocess.run([GIT, 'archive', '--format=tar', 'HEAD'], cwd=str(main_repo), env=ENV, capture_output=True).returncode, None
tar_bytes = subprocess.run([GIT, 'archive', '--format=tar', 'HEAD'], cwd=str(main_repo), env=ENV, capture_output=True).stdout
tf = tarfile.open(fileobj=io.BytesIO(tar_bytes))
member_names = tf.getnames()
app_in_archive = any(n.endswith('app.js') for n in member_names)
sub_file_in_archive = any('version.txt' in n for n in member_names)

assert gitlink_modified_in_status
assert val_after_plain_pull == 'sub-v1' and val_after_sub_update == 'sub-v2'
assert app_in_archive and not sub_file_in_archive

print(f'bump_submodule_gitlink: git_status_shows_modified_path={gitlink_modified_in_status}')
print(f'plain_git_pull_effect: sub_file_after_pull=[{val_after_plain_pull}] (still old! pull updates gitlink pointer only)')
print(f'after_submodule_update: sub_file=[{val_after_sub_update}] (synced to recorded v2 gitlink)')
print(f'git_archive_HEAD: main_file_app_js_in_tar={app_in_archive} submodule_files_in_tar={sub_file_in_archive} (archive omits submodule contents!)')
print('ALL_ASSERTIONS_PASSED')
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
bump_submodule_gitlink: git_status_shows_modified_path=True
plain_git_pull_effect: sub_file_after_pull=[sub-v1] (still old! pull updates gitlink pointer only)
after_submodule_update: sub_file=[sub-v2] (synced to recorded v2 gitlink)
git_archive_HEAD: main_file_app_js_in_tar=True submodule_files_in_tar=False (archive omits submodule contents!)
ALL_ASSERTIONS_PASSED
```

第一组结果清楚展示了「pull 主库 ≠ 同步子模块文件」：主仓库推进 gitlink 到 v2 时，主仓库 `git status --porcelain` 把 `vendor/sub` 显示为已修改路径（`git_status_shows_modified_path=True`），因为 gitlink SHA 变了。旧克隆拉取主库最新提交后（`git pull` 本身退出码 0 成功），子模块工作目录里的 `version.txt` 读出来**依然是旧版**（`sub_file_after_pull=[sub-v1]`）！只有再显式执行 `git submodule update`（同步到 gitlink 指针记录）后，文件才更新为 `sub_file=[sub-v2]`。所以如果 CI 构建脚本里只写了 `git pull origin main` 没有配 `--recurse-submodules` 或后续 `submodule update`，构建出来的产物用的就是旧子模块代码——这是很多「本地明明改了线上没生效」灵异事件的根源。第二组发版事故同样用 tar 成员列表证明：执行 `git archive HEAD` 打出的 tar 包里，主仓库自己的 `app.js` 在归档里（`main_file_app_js_in_tar=True`），而子模块目录下的 `version.txt` **根本不在 tar 归档中**（`submodule_files_in_tar=False`）——`git archive` 遇到 gitlink 只输出一个空目录占位！用 `git archive` 打发布包且项目含 submodule 时，必须自己先把子模块目录一起打包（或改用 `git clone --recursive` 后排除 `.git` 打包）。

## 注意事项与适用边界

- 本文本地路径测试显式使用了 `-c protocol.file.allow=always` 是因为测试源仓库位于本机临时目录；**不要为了省事把这个配置写到 `--global` 全局配置里**，否则遇到恶意仓库的 `.gitmodules` 指向你本机敏感目录时会被静默读取——只在明确信任来源的单条命令上加 `-c` 参数
- `git pull --recurse-submodules` 会把子模块按其跟踪配置（`.gitmodules` 的 `branch` 配置或远端分支）拉取并合并，可能与主仓库钉死的 gitlink 版本不一致造成子模块「超前」显示 modified；追求主仓库钉版一致性时普通 `git pull` 后接 `git submodule update` 最精确
- 如果项目依赖结构复杂、成员频繁忘记同步子模块，或者只需要固定版本的第三方库代码而不要求独立推送子库，考虑改用包管理器（npm/pip/uv 私有 registry）、`git subtree` 或 monorepo 合并管理
- 删除 submodule 目录前确认里面没有未推送的本地 commit（`git -C vendor/sub log origin/main..HEAD` 检查有无未推送提交），`git rm -f` 不会替你备份子模块里未推送的提交对象

