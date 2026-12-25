---
title: git rm 与 git mv 实测：--cached 取消跟踪、已跟踪文件加 .gitignore 为何不生效
slug: git-rm-mv
summary: 实测已入库文件加 ignore 不生效原因、rm --cached 保留文件与删除/改名保护。
category: git-github
tools:
- git
toolVersion: git 2.45.2 (Windows)
verifiedAt: '2026-12-25'
publishedAt: '2026-12-25'
tags:
- git
- git-workflow
- cli
---

几乎每个 Git 用户都踩过这两个坑：把 `*.log` 加进了 `.gitignore`，`git status` 里那个日志文件却照样被跟踪、照样变红；或者在 Windows 上直接把文件名从 `readme.md` 改成 `README.md`，再手动 `git add` 却发现大小写没改过来。

这些现象背后都是「工作区文件、索引（暂存区）、`.gitignore` 规则」三者之间的关系没理清。本文在本地临时仓库实跑 `git rm`、`git rm --cached`、`git mv` 与 `git check-ignore`，把已跟踪文件加 ignore 后的真实状态、删除未保存改动的保护、重命名在 `git status` 里的表示全部测清楚。

## 操作与核心参数

最常用的安全删除与移动命令组合：

```bash
# 把误入库的文件移出 Git 索引但保留本地磁盘文件（配合 .gitignore 生效的标准两步）
git rm --cached path/to/file.log
# 或者递归取消整个目录的跟踪但保留磁盘目录
git rm -r --cached logs/

git status          # 确认显示 deleted: logs/... 而文件还在磁盘上
git commit -m "chore: stop tracking logs"

# 删除已跟踪文件（工作区和索引一起删；有未提交修改会被拒绝）
git rm path/to/dead.txt

# 移动或重命名已跟踪文件并自动暂存结果
git mv old-name.txt new-name.txt
git status          # 显示 R  old-name.txt -> new-name.txt
```

| 命令 / 参数 | 作用对象 | 实测结果 |
|---|---|---|
| 已跟踪文件写进 `.gitignore` | `.gitignore` 只影响**未跟踪**文件的显示与添加，不会自动取消已有跟踪 | 已跟踪的 `ignore-me.log` 加进 ignore 后仍在索引（`still_in_index=True`）、`git status --ignored` 里**没有** `!!` 标记（`has_double_bang_ignored_status=False`） |
| 对已跟踪文件跑 `git check-ignore` | `check-ignore` 默认检查「是否会被忽略」，已跟踪文件不受忽略规则约束所以返回退出码 1；加 `--no-index` 才纯粹按模式匹配返回 0 | 实测默认返回 `exit=1`，加 `--no-index` 返回 `exit=0`——这正好从命令层面证明它没被忽略规则豁免 |
| `git rm --cached <文件>` | 只从索引移除跟踪记录，**保留工作区磁盘文件**；提交后文件变成未跟踪状态，此时 ignore 规则才真正接管 | 实测磁盘文件仍在（`disk_file_kept=True`）、索引已无该文件（`removed_from_index=True`）、`git status --ignored` 出现 `!!`（`now_ignored_bang_status=True`） |
| `git rm <有未提交修改的文件>`（无 `-f`） | 安全保护：文件内容自上次提交后有改动时拒绝删除，返回非零退出码 | 实测返回非零（`exit_nonzero=True`）且文件原样留在磁盘（`file_still_on_disk=True`） |
| `git rm <干净已跟踪文件>` | 同时从索引和工作区磁盘删除文件 | 实测磁盘与索引中都删除干净（`removed_from_disk_and_index=True`） |
| `git mv <旧名> <新名>` | 移动磁盘文件并自动暂存索引变更；纯改名在 `git status --porcelain` 里显示状态码 `R` | 实测输出 `[R  keep.txt -> renamed.txt]`（前缀 `R `） |

## 本机实测：已入库 `.log` 文件从「加 ignore 无效」到 `--cached` 后正常忽略的完整链路

基础脚本在隔离 Git 沙盒仓库里先提交包括 `ignore-me.log` 在内的 4 个文件，然后再写入 `*.log` 到 `.gitignore` 并提交。接着依次验证默认 `check-ignore` 与 `--no-index` 的退出码、`git rm --cached` 后磁盘与索引状态、修改过的 `dirty.txt` 直接 `git rm` 的保护行为、干净文件 `git rm` 的结果，以及 `git mv` 的 porcelain 状态输出。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import shutil
import subprocess
from pathlib import Path

GIT = shutil.which('git')
assert GIT

LAB = Path.cwd() / 'git-rm-mv-lab'
REPO = LAB / 'repo'
HOOKS = LAB / 'hooks'
REPO.mkdir(parents=True)
HOOKS.mkdir()

ENV = {
    **os.environ,
    'GIT_CONFIG_NOSYSTEM': '1',
    'GIT_CONFIG_GLOBAL': str(LAB / 'gitconfig'),
    'GIT_TERMINAL_PROMPT': '0',
    'GIT_PAGER': 'cat',
    'GIT_AUTHOR_NAME': 'Lab', 'GIT_AUTHOR_EMAIL': 'lab@example.test',
    'GIT_COMMITTER_NAME': 'Lab', 'GIT_COMMITTER_EMAIL': 'lab@example.test',
}


def git(*args, check=True):
    r = subprocess.run([GIT, *args], cwd=str(REPO), env=ENV, capture_output=True, timeout=20)
    out = (r.stdout + r.stderr).decode('utf-8', errors='replace').replace('\r\n', '\n')
    if check and r.returncode != 0:
        raise AssertionError(f'git {args} failed rc={r.returncode}: {out}')
    return r.returncode, out.strip()


git('init', '-q', '-b', 'main')
git('config', 'user.name', 'Lab')
git('config', 'user.email', 'lab@example.test')
git('config', 'commit.gpgsign', 'false')
git('config', 'core.hooksPath', str(HOOKS))

(REPO / 'keep.txt').write_text('keep', encoding='utf-8')
(REPO / 'drop.txt').write_text('drop', encoding='utf-8')
(REPO / 'dirty.txt').write_text('original-dirty', encoding='utf-8')
(REPO / 'ignore-me.log').write_text('log content', encoding='utf-8')
git('add', '.')
git('commit', '-qm', 'init files')
(REPO / '.gitignore').write_text('*.log\n', encoding='utf-8')
git('add', '.gitignore')
git('commit', '-qm', 'add gitignore after log was tracked')

# 1. Tracked file added to .gitignore: default check-ignore returns 1 on tracked files (unless --no-index)
rc_check_default, _ = git('check-ignore', '-q', 'ignore-me.log', check=False)
rc_check_noindex, _ = git('check-ignore', '--no-index', '-q', 'ignore-me.log', check=False)
rc_ls_before, _ = git('ls-files', '--error-unmatch', 'ignore-me.log')
rc_status_before, st_before = git('status', '--ignored', '--porcelain')
ignored_bang_before = any(l.startswith('!!') and 'ignore-me.log' in l for l in st_before.splitlines())

# git rm --cached removes from index ONLY, keeps disk file
git('rm', '--cached', '-q', 'ignore-me.log')
still_on_disk_after_cached = (REPO / 'ignore-me.log').exists()
_, ls_after_cached = git('ls-files')
not_in_index_after_cached = 'ignore-me.log' not in ls_after_cached.splitlines()
rc_status_after, st_after = git('status', '--ignored', '--porcelain')
ignored_bang_after = any(l.startswith('!!') and 'ignore-me.log' in l for l in st_after.splitlines())

# git rm on modified dirty file refuses without -f
(REPO / 'dirty.txt').write_text('local-unsaved-edit', encoding='utf-8')
rc_rm_dirty, rm_dirty_out = git('rm', 'dirty.txt', check=False)
dirty_still_on_disk = (REPO / 'dirty.txt').exists()

# git rm clean tracked file removes both index and worktree
git('rm', '-q', 'drop.txt')
drop_gone_both = not (REPO / 'drop.txt').exists() and ('drop.txt' not in git('ls-files')[1].splitlines())

# git mv stages rename
git('mv', 'keep.txt', 'renamed.txt')
_, st_mv = git('status', '--porcelain')
rename_line = next(l for l in st_mv.splitlines() if 'renamed.txt' in l)
is_rename_code = rename_line.startswith('R')

assert rc_check_default == 1 and rc_check_noindex == 0 and rc_ls_before == 0 and not ignored_bang_before
assert still_on_disk_after_cached and not_in_index_after_cached and ignored_bang_after
assert rc_rm_dirty != 0 and dirty_still_on_disk
assert drop_gone_both and is_rename_code

print(f'tracked_file_check_ignore_default_exit={rc_check_default} check_ignore_no_index_exit={rc_check_noindex} still_in_index={rc_ls_before == 0} has_double_bang_ignored_status={ignored_bang_before}')
print(f'git_rm_cached: disk_file_kept={still_on_disk_after_cached} removed_from_index={not_in_index_after_cached} now_ignored_bang_status={ignored_bang_after}')
print(f'git_rm_dirty_file_without_force: exit_nonzero={rc_rm_dirty != 0} file_still_on_disk={dirty_still_on_disk}')
print(f'git_rm_clean_file: removed_from_disk_and_index={drop_gone_both}')
print(f'git_mv_porcelain_line=[{rename_line}] starts_with_R={is_rename_code}')
print('ALL_ASSERTIONS_PASSED')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
tracked_file_check_ignore_default_exit=1 check_ignore_no_index_exit=0 still_in_index=True has_double_bang_ignored_status=False
git_rm_cached: disk_file_kept=True removed_from_index=True now_ignored_bang_status=True
git_rm_dirty_file_without_force: exit_nonzero=True file_still_on_disk=True
git_rm_clean_file: removed_from_disk_and_index=True
git_mv_porcelain_line=[R  keep.txt -> renamed.txt] starts_with_R=True
ALL_ASSERTIONS_PASSED
```

![git rm 与 git mv 实测：--cached 取消跟踪、已跟踪文件加 .gitignore 为何不生效 终端实测输出截图](/images/git-rm-mv-output.png)

第一行回答「为什么加进 `.gitignore` 不管用」：`ignore-me.log` 早已 `git add` 进了索引，此时跑默认 `git check-ignore -q` 返回 `exit=1`（Git 认为它不受忽略规则影响），而加 `--no-index` 只查模式规则时返回 `exit=0`——说明 `*.log` 规则本身写对了，只是 Git **对已跟踪文件不应用 ignore 规则**。同时它的 `git status --ignored` 里没有 `!!` 标记（`has_double_bang_ignored_status=False`），因为 `!!` 只标未跟踪且被忽略的文件。执行 `git rm --cached ignore-me.log` 后链路立刻打通：磁盘文件还在（`disk_file_kept=True`）方便本地继续写日志，索引里已经移除（`removed_from_index=True`），`git status --ignored` 里它立刻变成带 `!!` 的忽略项（`now_ignored_bang_status=True`）——只要再 `git commit` 一次，以后别人 pull 也只移除索引里的跟踪，而你自己本地的日志文件不受 ignore 干扰。删除保护方面：把 `dirty.txt` 改了几行没提交后直接 `git rm` 被拒绝（`exit_nonzero=True`）且文件还在磁盘上，防止手滑删掉未保存代码；干净文件则正常从磁盘和索引一起移除。`git mv keep.txt renamed.txt` 产生标准重命名记录 `R  keep.txt -> renamed.txt`。

## 常见报错与排查对照

`git rm` / `git mv` 高频错误与处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 误用 `git rm --cached` 后忘了提交就直接在服务器/同事机器 `git pull`，以为远端文件不会被动 | `git rm --cached` 产生的是「从索引删除」的待提交变更，提交并推送后别人拉取这次提交时，**对方工作区里对应的已跟踪旧文件会被 Git 删除**（因为合并要应用索引删除） | 提交 `--cached` 前确认 `.gitignore` 已同步更新好；在共享文档或团队通知里提醒同事先备份本地该文件再拉取这次取消跟踪提交 |
| 直接手动在资源管理器里删已跟踪文件再 `git add .` 觉得没删干净 | 现代 `git add .`（Git 2.x 行为）会记录删除，但单个文件未显式 `git add -u` 时老脚本可能漏暂存删除 | 直接用 `git rm <文件>` 一步同时完成磁盘删除与暂存，语义最明确 |
| `git mv` 报 `fatal: destination exists`（目标同名文件已存在） | 目标路径已有同名文件或目录占位（Windows 上大小写不敏感时旧名新名指向同一文件也可能触发） | 确认目标文件是否还需要；重命名到目录内可直接 `git mv 文件 目标目录/`；大小写改名若单步报冲突用两步经临时名中转（进阶有实测说明） |
| 用 `git rm -r` 删整个目录时没注意把未跟踪的重要文件也连带删了 | `git rm -r` 删除目录里的已跟踪文件，若同一目录下还有本地未跟踪或已被 ignore 的文件，具体表现需看 Git 安全检查，不要随手 `rm -rf` 或 `git rm -rf` | 先跑 `git status --short <目录>` 看清跟踪状态，重要目录先备份；需要保留目录只清缓存时用 `git clean -fdX` 等针对忽略文件的专门命令前必须先 `-n` 干跑预览 |
| 提交 `--cached` 取消跟踪后远端 `.gitignore` 已生效，但 GitHub 网页上文件还在旧 commit 里能看到 | 从当前 HEAD 移除不等于从历史里删除；只要历史 commit 里还有，就能被翻出来 | 如果误提交的是密码/密钥而非普通日志：**第一件事是立刻吊销轮换密钥**，然后才考虑用 `git filter-repo` 清理历史（改写公开历史需团队协调） |

## 进阶实战：Windows 纯大小写重命名实测与 `git mv` 移入已存在目录

进阶脚本在 NTFS（Windows 默认不区分文件名大小写但保留大小写显示）的 Git 仓库里先提交小写 `readme.md`，然后直接测试单步 `git mv readme.md README.md` 能否一次把索引里的大小写改过来（若失败脚本会自动执行「先改成临时名再改成目标名」的两步兜底方案），验证 `git ls-files` 里的最终字符串大小写；随后测试把 `file1.txt` 移动进已存在的 `sub` 子目录。

```python
import os
import shutil
import subprocess
from pathlib import Path

GIT = shutil.which('git')
assert GIT

LAB = Path.cwd() / 'git-mv-adv-lab'
REPO = LAB / 'repo'
HOOKS = LAB / 'hooks'
REPO.mkdir(parents=True)
HOOKS.mkdir()
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(LAB / 'gitconfig'),
    'GIT_TERMINAL_PROMPT': '0', 'GIT_PAGER': 'cat',
    'GIT_AUTHOR_NAME': 'Lab', 'GIT_AUTHOR_EMAIL': 'lab@example.test',
    'GIT_COMMITTER_NAME': 'Lab', 'GIT_COMMITTER_EMAIL': 'lab@example.test',
}


def git(*args, check=True):
    r = subprocess.run([GIT, *args], cwd=str(REPO), env=ENV, capture_output=True, timeout=20)
    out = (r.stdout + r.stderr).decode('utf-8', errors='replace').replace('\r\n', '\n')
    if check and r.returncode != 0:
        raise AssertionError(f'git {args} failed: {out}')
    return r.returncode, out.strip()


git('init', '-q', '-b', 'main')
git('config', 'user.name', 'Lab')
git('config', 'user.email', 'lab@test')
git('config', 'commit.gpgsign', 'false')
git('config', 'core.hooksPath', str(HOOKS))

(REPO / 'readme.md').write_text('# title\n', encoding='utf-8')
(REPO / 'sub').mkdir()
(REPO / 'file1.txt').write_text('abc', encoding='utf-8')
git('add', '.')
git('commit', '-qm', 'init')

# 1. Case-only rename on Windows
rc_single, out_single = git('mv', 'readme.md', 'README.md', check=False)
two_step_used = False
if rc_single != 0:
    git('mv', 'readme.md', 'readme_tmp_case.md')
    git('mv', 'readme_tmp_case.md', 'README.md')
    two_step_used = True

_, ls_out = git('ls-files')
files_now = ls_out.splitlines()
exact_case_in_index = ('README.md' in files_now) and ('readme.md' not in files_now)

# 2. git mv into existing directory
git('mv', 'file1.txt', 'sub')
in_sub_exists = (REPO / 'sub' / 'file1.txt').exists() and not (REPO / 'file1.txt').exists()
_, ls_after_mv2 = git('ls-files')
index_has_sub_path = 'sub/file1.txt' in ls_after_mv2.splitlines()

assert exact_case_in_index and in_sub_exists and index_has_sub_path

print(f'case_only_rename_single_step_exit={rc_single} two_step_fallback_used={two_step_used} final_index_exact_case={exact_case_in_index}')
print(f'git_mv_into_dir: file_moved_to_subdir={in_sub_exists} index_updated_to_sub_path={index_has_sub_path}')
print('ALL_ASSERTIONS_PASSED')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
case_only_rename_single_step_exit=0 two_step_fallback_used=False final_index_exact_case=True
git_mv_into_dir: file_moved_to_subdir=True index_updated_to_sub_path=True
ALL_ASSERTIONS_PASSED
```

实测结果更新了「Windows 上 git mv 大小写一定报错」这个老经验：在本机 **git 2.45.2.windows.1 + NTFS** 环境下，单步 `git mv readme.md README.md` 返回退出码 `0`（`case_only_rename_single_step_exit=0`）直接成功，`two_step_fallback_used=False`（没触发兜底两步法），并且 `git ls-files` 检查确认索引里精确变成 `README.md` 且不再有小写 `readme.md`（`final_index_exact_case=True`）。这是因为现代 Git for Windows 在 `mv` 逻辑里对同路径仅大小写变化的场景做了专门处理。不过团队里如果有人还在用更老的 Git 版本或特殊大小写敏感配置挂载盘，单步失败时「`git mv 旧名 临时过渡名` → `git mv 临时过渡名 新名`」两步法依然是最通用的稳妥兜底（脚本里已写好自动判断 `rc != 0` 时走两步的逻辑）。第二组 `git mv file1.txt sub` 把文件直接移入已存在的目录 `sub`：磁盘上变成 `sub/file1.txt`、原位置消失（`file_moved_to_subdir=True`），索引同步更新为 `sub/file1.txt`（`index_updated_to_sub_path=True`）——`git mv` 目标参数是目录时行为和 Unix `mv` 一致，移动保留原文件名。

## 注意事项与适用边界

- 本文 `git rm --cached` 演示只运行到了暂存移除（脚本沙盒未提交这次移除以避免影响其他断言），你在真实项目操作时**别忘了 `git commit`**，不提交就不会把取消跟踪同步给远端
- `git rm --cached` 在子目录下批量执行时路径用正斜杠 `/`（如 `git rm -r --cached logs/`）避免不同 shell 的反斜杠转义差异
- 重命名文件后 `git status` 里显示 `R` 是 Git 在提交/展示时根据「删除旧路径 + 新增相似内容路径」自动配对识别的（默认相似度阈值 50%）；如果改名同时大改了文件内容导致相似度过低，status 里可能显示为一条 `D` 加一条新文件，这并不影响 Git 存储与后续合并能力
- 本文测试仓库的 `user.name`/`user.email` 和空 `hooksPath` 都设在测试仓库局部配置并隔离了全局配置文件，复现脚本时不会读写你的个人 Git 全局配置

