---
title: Git 分支管理实测：branch -d 与 -D、重命名、upstream 跟踪与 --contains
slug: git-branch-manage
summary: 实测分支创建列表、-d 拒删未合并分支、-m 重命名当前分支、--contains 与上游跟踪设置。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-15'
publishedAt: '2026-12-15'
tags:
- git
- git-workflow
- cli
- dev-env
---

`git branch` 看起来只是建分支和删分支的工具，真到整理仓库分支时却常常拿不准：为什么删某个分支提示「not fully merged」而删另一个就顺利删掉？加了 `-D` 强删会发生什么？改分支名后当前 HEAD 会不会跟着变？分支上游 upstream 除了在 `push -u` 时设置，本地已有分支能不能事后补上？

这篇在隔离 Git 配置的临时仓库和本地裸远端仓库里，把这些分支操作的安全边界与底层引用变化全部实测一遍。

## 操作与核心参数

分支管理与上游跟踪常用命令：

```bash
# 机器可读的分支名列表（脚本解析比解析带颜色/星号前缀的 git branch 输出稳得多）
git branch --format='%(refname:short)'
git branch -vv                      # 显示分支哈希、提交摘要和 [upstream] 跟踪信息

# 创建与切换现代写法（git switch 仅切分支，不像 checkout 身兼数职）
git switch -c feature/login
git switch main

# 安全删除（仅已合并进当前分支/上游的分支可删，否则拒绝）与强制删除（丢弃未合并分支指针）
git branch -d old-branch
git branch -D old-branch

# 重命名（-m 即可重命名当前分支或非当前分支；当前分支重命名会自动更新 HEAD 指向）
git branch -m old-name new-name

# 查询包含/不包含某提交的本地分支，以及已合并/未合并进某目标分支的分支
git branch --contains <commit-sha>
git branch --no-contains <commit-sha>
git branch --merged main
git branch --no-merged main

# 上游跟踪：推送时设置，或对已存在本地分支事后设置 / 解除
git push -u origin main
git branch --set-upstream-to=origin/main local-branch
git branch --unset-upstream local-branch

# 分支名称合法性预检（返回码 0 合法，非零非法）
git check-ref-format --branch 'feature/good-name'
```

| 命令 / 选项 | 行为规则 | 本机实测结论 |
|---|---|---|
| `git branch --format=...` | 按指定引用格式输出分支短名，不带当前分支星号与颜色控制符 | 固定输出排序后的分支名列表，脚本 split 即可直接比较，比解析默认输出稳定 |
| `git branch -d` 安全删除 | 只允许删除已合并的分支（且不能删当前所在分支）；未合并分支拒绝删除并返回非零退出码 | 未合并分支 -d 返回非零且分支仍存在；已合并分支 -d 退出码 0 正常删除 |
| `git branch -D` 强制删除 | 跳过合并状态检查直接删除分支指针（分支独有提交随后变成不可达对象，只能靠 reflog 限期找回） | 对未合并分支 -D 退出码 0 且分支列表中立即消失 |
| `git branch -m 旧名 新名` | 重命名分支引用；对当前分支重命名会同步改写 HEAD 符号引用 | 重命名非当前分支后旧名消失新名出现；重命名当前分支后 HEAD 短名同步变成新名 |
| `--set-upstream-to` / `--unset-upstream` | 在 `.git/config` 中写入或删除 `branch.<name>.remote` 与 `merge` 配置，设置上游不要求当前分支已推送同名分支 | 把本地分支 upstream 设为已有的 `origin/main` 后 `@{upstream}` 解析为 `origin/main`；unset 后 `@{upstream}` 解析失败返回非零 |

## 基础实测：建多分支、制造未合并提交、跟踪配置与重命名现场

脚本在全新临时目录下用独立的 `GIT_CONFIG_GLOBAL` 沙盒与禁用系统配置的方式初始化仓库（固定测试提交身份、关闭自动 gc 维护），提交两个主分支提交后创建停在旧提交的分支、包含未合并提交的分支、已合并分支；再创建本地 `bare` 远端仓库通过 `git push -u` 建立真实跟踪关系，全程用真实 `git branch`、`rev-parse` 和退出码验证结果。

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
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false'),('gc.auto','0'),('maintenance.auto','false')]:
    git(repo, 'config', k, v)

(repo / 'f.txt').write_text('c1\n', encoding='utf-8')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'c1')
c1 = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()

(repo / 'f.txt').write_text('c2\n', encoding='utf-8')
git(repo, 'commit', '-am', 'c2')
c2 = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()

# Branches for contains/list checks
git(repo, 'branch', 'at-c1', c1)
git(repo, 'branch', 'merged-branch')  # points at main tip -> merged

def branch_names(*extra):
    return sorted(git(repo, 'branch', '--format=%(refname:short)', *extra).stdout.decode().splitlines())

print('branch_machine_format_exact_list=' + str(branch_names() == ['at-c1', 'main', 'merged-branch']))

# Unmerged branch: commit on feature/a then try -d from main
git(repo, 'checkout', '-b', 'feature/a')
(repo / 'feat.txt').write_text('feature work\n', encoding='utf-8')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'feat work')
git(repo, 'checkout', 'main')

r_d = git(repo, 'branch', '-d', 'feature/a', check=False)
print('delete_unmerged_with_d_rejected=' + str(r_d.returncode != 0))
print('branch_still_exists_after_failed_d=' + str('feature/a' in branch_names()))
r_D = git(repo, 'branch', '-D', 'feature/a', check=False)
print('force_delete_unmerged_D_succeeds=' + str(r_D.returncode == 0 and 'feature/a' not in branch_names()))

# Deleting merged branch with -d succeeds
r_m = git(repo, 'branch', '-d', 'merged-branch', check=False)
print('merged_branch_delete_with_d_succeeds=' + str(r_m.returncode == 0 and 'merged-branch' not in branch_names()))

# --contains c1 vs --no-contains c1
has_c1 = set(git(repo, 'branch', '--format=%(refname:short)', '--contains', c1).stdout.decode().splitlines())
no_c1 = set(git(repo, 'branch', '--format=%(refname:short)', '--no-contains', c1).stdout.decode().splitlines())
print('contains_c1_includes_main_and_at_c1=' + str('main' in has_c1 and 'at-c1' in has_c1))
print('no_contains_c1_disjoint_from_contains=' + str(has_c1.isdisjoint(no_c1)))

# Rename branch (non-current and current)
git(repo, 'branch', 'old-name', 'at-c1')
git(repo, 'branch', '-m', 'old-name', 'new-name')
print('branch_rename_noncurrent_ok=' + str('new-name' in branch_names() and 'old-name' not in branch_names()))
git(repo, 'checkout', 'new-name')
git(repo, 'branch', '-m', 'renamed-current')
print('branch_rename_current_updates_HEAD=' + str(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.decode().strip() == 'renamed-current'))
git(repo, 'checkout', 'main')

# Deleting current branch guard (branch currently named renamed-current after rename)
git(repo, 'checkout', 'renamed-current')
r_cur = git(repo, 'branch', '-d', 'renamed-current', check=False)
print('delete_current_branch_rejected=' + str(r_cur.returncode != 0))
git(repo, 'checkout', 'main')

# Upstream tracking with local bare remote
git('.', 'init', '--bare', '-b', 'main', 'remote.git')
git(repo, 'remote', 'add', 'origin', str(pathlib.Path('remote.git').resolve()))
push = git(repo, 'push', '-u', 'origin', 'main')
upstream_main = git(repo, 'rev-parse', '--abbrev-ref', 'main@{upstream}').stdout.decode().strip()
print('push_u_sets_main_upstream=' + str(upstream_main == 'origin/main'))

git(repo, 'branch', 'local-only')
r_su = git(repo, 'branch', '--set-upstream-to=origin/main', 'local-only', check=False)
up_local = git(repo, 'rev-parse', '--abbrev-ref', 'local-only@{upstream}').stdout.decode().strip() if r_su.returncode == 0 else ''
print('set_upstream_to_existing_branch_ok=' + str(r_su.returncode == 0 and up_local == 'origin/main'))
git(repo, 'branch', '--unset-upstream', 'local-only')
r_after_unset = git(repo, 'rev-parse', '--abbrev-ref', 'local-only@{upstream}', check=False)
print('unset_upstream_removes_tracking_config=' + str(r_after_unset.returncode != 0))

# -vv line shows tracking info for main
vv = git(repo, 'branch', '-vv').stdout.decode()
main_line = next((l for l in vv.splitlines() if 'main' in l and '[origin/main]' in l), '')
print('branch_vv_shows_upstream_bracket_info=' + str(bool(main_line)))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
branch_machine_format_exact_list=True
delete_unmerged_with_d_rejected=True
branch_still_exists_after_failed_d=True
force_delete_unmerged_D_succeeds=True
merged_branch_delete_with_d_succeeds=True
contains_c1_includes_main_and_at_c1=True
no_contains_c1_disjoint_from_contains=True
branch_rename_noncurrent_ok=True
branch_rename_current_updates_HEAD=True
delete_current_branch_rejected=True
push_u_sets_main_upstream=True
set_upstream_to_existing_branch_ok=True
unset_upstream_removes_tracking_config=True
branch_vv_shows_upstream_bracket_info=True
```

![Git 分支管理实测：branch -d 与 -D、重命名、upstream 跟踪与 --contains 终端实测输出截图](/images/git-branch-manage-output.png)

第一行确认脚本解析分支列表推荐用 `--format='%(refname:short)'`，输出的分支名列表与预期精确一致（`branch_machine_format_exact_list=True`），不会被颜色转义码或当前分支星号干扰。

删除分支的安全护栏在实测中表现分明：带一个独有提交、未合并回 main 的 `feature/a` 分支，执行 `git branch -d` 退出码非零拒绝删除（`delete_unmerged_with_d_rejected=True`），分支依然留在列表里（`branch_still_exists_after_failed_d=True`）；随后改用 `git branch -D` 强制删除立即成功、分支消失（`force_delete_unmerged_D_succeeds=True`）。而指向 main 已有提交的已合并分支，用普通 `-d` 就能干净删除（`merged_branch_delete_with_d_succeeds=True`）。

查询某提交被哪些分支包含也很直观：包含提交 `c1` 的分支列表里有 `main` 和停在 `c1` 的 `at-c1`（`contains_c1_includes_main_and_at_c1=True`），而 `--contains` 和 `--no-contains` 两组结果集合完全不相交（`no_contains_c1_disjoint_from_contains=True`）。

重命名方面，把非当前分支 `old-name` 改名 `new-name` 后旧名消失新名生效（`branch_rename_noncurrent_ok=True`）；更实用的是对**当前检出的分支**执行 `git branch -m renamed-current`（不带旧名、直接给新名即重命名当前分支），HEAD 的分支短名立即同步更新为 `renamed-current`（`branch_rename_current_updates_HEAD=True`），不需要先切换走再改名。同时 Git 也会保护当前分支不被误删：站在 `renamed-current` 上对它执行 `branch -d` 返回非零拒绝（`delete_current_branch_rejected=True`）。

上游跟踪部分：`git push -u origin main` 推送后 `main@{upstream}` 解析为 `origin/main`（`push_u_sets_main_upstream=True`）；本地一个从没推送过的分支 `local-only`，也可以用 `git branch --set-upstream-to=origin/main local-only` 事后绑定到远端跟踪分支，`local-only@{upstream}` 立刻能解析成 `origin/main`（`set_upstream_to_existing_branch_ok=True`）；解除上游后 `@{upstream}` 解析返回非零（`unset_upstream_removes_tracking_config=True`），`git branch -vv` 里对应分支也显示了 `[origin/main]` 方括号上游标注（`branch_vv_shows_upstream_bracket_info=True`）。

## 常见报错与排查对照

整理本地分支遇到报错时的原因与处理方案：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `error: branch 'xxx' not found` 或删分支提示未找到，但 git branch 里明明有 | 分支名拼写大小写不一致、分支已被删除，或处于分离 HEAD 状态查错了分支列表 | 用 `git branch --format='%(refname:short)'` 和 `git branch -a` 核对精确分支名与远程跟踪分支名 |
| `error: Cannot delete branch 'xxx' used by worktree at ...` | 该分支正被另一个 linked `git worktree` 工作目录检出占用，Git 不允许删除正在被工作区引用的分支 | 先用 `git worktree list` 找到占用的工作区，在那边切到别的分支或 `git worktree remove` 移除多余工作区后再删分支 |
| `branch -d` 报 `not fully merged` 拒绝删除 | 分支有未合并进当前 HEAD 的提交（也可能上游是远端跟踪分支而未合并进本地当前分支，视 Git 判断而定） | 先确认分支上的工作是否已经通过 merge、cherry-pick 或 squash 进了主线；确认不再需要保留该分支提交再用 `-D` |
| `fatal: the remote end hung up` 或 `set-upstream-to` 找不到 `origin/xxx` | 本地还没有抓取过该远端跟踪引用，远端分支名打错或刚在远端新建本地还没 fetch | 先 `git fetch origin` 更新远端跟踪分支列表，再执行 `--set-upstream-to=origin/分支名` |
| 重命名分支后执行 `git pull` 报没有跟踪信息 | 重命名只改了本地分支引用与 HEAD，`branch.<新名>.remote/merge` 旧上游配置可能被改名带过去或远端还没有新分支名 | 用 `git push -u origin 新分支名` 推送新分支并建立上游（本地重命名不会自动重命名远端分支） |

## 进阶实战：--merged 分类、git switch --detach 分离头指针与分支名合法性校验

进阶脚本构造已合并未合并分支对照集验证 `--merged` 与 `--no-merged` 过滤结果；测试现代切换命令 `git switch -c` 建并切换、`git switch --detach` 进入分离 HEAD 状态（检查 `rev-parse --abbrev-ref HEAD` 返回 `HEAD` 且 `git symbolic-ref HEAD` 失败）以及切回正常分支恢复符号引用；再用 `git check-ref-format --branch` 对 3 组合法名称和 5 组常见非法名称做批量合法性测试，最后验证分支描述元数据的配置读写。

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

(repo / 'f.txt').write_text('base\n', encoding='utf-8')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'base')

# Create merged and unmerged branches for --merged / --no-merged classification
git(repo, 'branch', 'merged-a')
git(repo, 'checkout', '-b', 'unmerged-b')
(repo / 'extra.txt').write_text('b work\n', encoding='utf-8')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'b work')
git(repo, 'checkout', 'main')

merged_set = set(git(repo, 'branch', '--format=%(refname:short)', '--merged', 'main').stdout.decode().splitlines())
unmerged_set = set(git(repo, 'branch', '--format=%(refname:short)', '--no-merged', 'main').stdout.decode().splitlines())
print('merged_flag_lists_merged_a_and_main=' + str('merged-a' in merged_set and 'main' in merged_set and 'unmerged-b' not in merged_set))
print('no_merged_flag_lists_only_unmerged_b=' + str(unmerged_set == {'unmerged-b'}))

# switch -c create-and-switch; switch --detach detached HEAD
git(repo, 'switch', '-c', 'feature/new-flow')
print('switch_dash_c_updates_current_branch=' + str(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.decode().strip() == 'feature/new-flow'))
git(repo, 'switch', '--detach', 'main')
detached_abbrev = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.decode().strip()
sym_r = git(repo, 'symbolic-ref', 'HEAD', check=False)
print('switch_detach_gives_HEAD_abbrev_and_null_symbolic_ref=' + str(detached_abbrev == 'HEAD' and sym_r.returncode != 0))
git(repo, 'switch', 'main')
print('switch_back_restores_branch_symbolic_ref=' + str(git(repo, 'symbolic-ref', '--short', 'HEAD').stdout.decode().strip() == 'main'))

# Branch name validation via git check-ref-format --branch
valid_names = ['feature/login', 'fix-123', 'user/name.v2']
invalid_names = ['bad name with space', 'bad..double-dot', 'trailingslash/', 'dir/.lock-bad.lock', 'bad~tilde']
valid_ok = sum(1 for n in valid_names if git(repo, 'check-ref-format', '--branch', n, check=False).returncode == 0)
invalid_rej = sum(1 for n in invalid_names if git(repo, 'check-ref-format', '--branch', n, check=False).returncode != 0)
print(f'valid_branch_names_accepted={valid_ok}')
print(f'invalid_branch_names_rejected={invalid_rej}')
assert valid_ok == len(valid_names) and invalid_rej == len(invalid_names)

# Config branch.<name>.description metadata stored per branch
git(repo, 'config', 'branch.main.description', 'Main integration branch')
desc = git(repo, 'config', '--get', 'branch.main.description').stdout.decode().strip()
print('branch_description_config_roundtrip=' + str(desc == 'Main integration branch'))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
merged_flag_lists_merged_a_and_main=True
no_merged_flag_lists_only_unmerged_b=True
switch_dash_c_updates_current_branch=True
switch_detach_gives_HEAD_abbrev_and_null_symbolic_ref=True
switch_back_restores_branch_symbolic_ref=True
valid_branch_names_accepted=3
invalid_branch_names_rejected=5
branch_description_config_roundtrip=True
```

`--merged` 与 `--no-merged` 分类非常整齐：合并状态判断以指定目标分支（这里是 main）为参照，`merged-a` 和 `main` 被列在 `--merged` 里而未合并的 `unmerged-b` 不在其中（`merged_flag_lists_merged_a_and_main=True`），`--no-merged main` 结果集精确等于只含 `unmerged-b` 的集合（`no_merged_flag_lists_only_unmerged_b=True`）。清理一批陈年本地分支前，先跑 `git branch --merged main` 看清单，比盲删稳得多。

`git switch` 三种模式语义干净：带 `-c` 一步创建并切到新分支，`HEAD` 分支名立即变为 `feature/new-flow`（`switch_dash_c_updates_current_branch=True`）；执行 `git switch --detach main` 后进入**分离头指针（detached HEAD）**状态——`git rev-parse --abbrev-ref HEAD` 返回字面字符串 `HEAD`，同时 `git symbolic-ref HEAD` 以非零退出码失败（`switch_detach_gives_HEAD_abbrev_and_null_symbolic_ref=True`），因为 HEAD 不再指向任何 `refs/heads/...` 符号分支名而是直接指向提交哈希。再执行 `git switch main` 切回分支，符号引用恢复（`switch_back_restores_branch_symbolic_ref=True`）。提醒一下：在 detached HEAD 上提交的 commit 不属于任何分支，一旦切走又没有分支或标签指着它，之后就会依赖 reflog 才能找回。

分支命名规范测试里 3 组合法名称（含斜杠层级名、带连字符名、带点的版本样式名）全部被 `check-ref-format --branch` 接受（`valid_branch_names_accepted=3`），而 5 组典型非法名称全部被拒绝（`invalid_branch_names_rejected=5`）——包括：含空格的名字、`..` 连续点、以斜杠结尾、路径段以 `.lock` 结尾（`.lock` 与 Git 锁文件后缀冲突）、含波浪号 `~`（`~` 在 Git 修订语法里是祖先遍历运算符，会与引用解析冲突）。写工具自动生成 `feature/...` 分支名时先调 `git check-ref-format --branch` 预检，可以把非法分支名拦在创建之前。

最后一条验证 Git 给每个分支预留的元数据配置位 `branch.<name>.description` 读写正常（`branch_description_config_roundtrip=True`）。一些工具（包括部分托管平台的 PR 描述初始化或团队脚本）会读取这个字段当分支用途说明，团队在脚本里写入用途描述不会污染提交历史。

## 注意事项与适用边界

- `git branch -D` 只是删除引用指针，不会立即物理擦除提交对象（提交先成为不可达对象并受 reflog 引用保护一段时间）；但它让普通 `git log` 和分支列表找不到这些工作，强删前确认提交已推送或已合并
- 在 CI 脚本里用 `git branch -d` 注意当前所在分支：GitHub Actions 检出 PR 时默认常处于 detached HEAD（不占分支名），在分支检出的本地环境删当前分支会被拒
- 重命名已推送过的本地分支不会改动远端同名分支；推新名后旧远端分支仍在服务器上，确认无人使用后通过 `git push origin --delete 旧名` 清理远端
- `git branch --contains <sha>` 默认只查本地分支；想连远端跟踪分支一起查加 `-r`，本地与远端都查加 `-a`

