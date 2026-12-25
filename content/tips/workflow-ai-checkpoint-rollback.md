---
title: AI 代理改代码前的安全快照与回滚实测：保留 .env 等原有未跟踪文件、复原部分暂存状态与双 patch 恢复
slug: workflow-ai-checkpoint-rollback
summary: AI 改动前做无侵入快照，回滚只删新增文件并精确复原暂存区与 .env 字节。
category: workflow
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-10-28'
publishedAt: '2026-10-28'
tags:
- git
- ai工作流
- 回滚
- 检查点
- python
---

让 AI 代理在工作区改代码前，可以用「记录 HEAD SHA + 双 patch（工作区合并 diff 与暂存 diff）+ 原有未跟踪文件字节备份」做无侵入检查点，回滚时先只删快照后新增的未跟踪文件，再 `git reset --hard` 加双 `git apply` 精确恢复，绝不粗暴 `git clean -fd` 误删用户的 `.env`。

很多开发者让 AI 自动改代码，备份方式无非两种极端：要么嫌麻烦不备份，AI 改乱了就手动对着终端历史一点点改回去；要么图省事直接 `git add -A && git commit` 或 `git stash push -u`，前者污染提交历史、把用户还没想好怎么提交的半成品强行打包，后者直接清空工作区和 stash 栈语义，恢复时遇到冲突更是头大。最危险的是拍脑袋用 `git reset --hard HEAD~1 && git clean -fd` 当「一键还原」——`git clean -fd` 会把仓库里所有未跟踪文件无差别删掉，用户本地放的 `.env` 密钥配置、没来得及提交的草稿笔记、下载的数据文件瞬间灰飞烟灭。

一个真正安全的 AI 检查点应该满足四个硬指标：打快照时**对当前工作区、索引和 HEAD 零修改**；回滚后 HEAD 提交指针回到快照点；**索引和工作区状态逐字节复原**（连「部分暂存 `MM`」这种状态也要还原，不能一股脑全变成已暂存 `M `）；**快照前就存在的未跟踪文件一个不丢、内容被 AI 改了也能恢复**，只清理快照之后新增的未跟踪文件。本文用纯 Git 命令在 Python 里实现了这套检查点并在临时仓库里做了几十次破坏性实测。

## 操作与核心参数

下面这份完整脚本实现 `make_snapshot` 与 `rollback_to_snapshot`：快照在仓库外部目录保存 `meta.json`（HEAD、未跟踪文件相对路径清单、目录清单）、`combined.patch`（`git diff HEAD`）、`staged.patch`（`git diff --cached HEAD`）和未跟踪文件原始字节副本；回滚按「清理新增未跟踪文件与新增空目录 → reset 到快照 HEAD → combined patch 应用到工作区、staged patch 用 `--cached` 应用到索引 → 恢复原未跟踪文件字节」的顺序执行。

```python
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path


def run_git(repo, env, args, input_bytes=None):
    r = subprocess.run(['git', *args], cwd=str(repo), env=env,
                       input=input_bytes, capture_output=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.decode('utf-8', 'replace'))
    return r.stdout


def untracked_paths(repo, env):
    raw = run_git(repo, env, ['ls-files', '--others', '--exclude-standard', '-z']).decode('utf-8')
    return [p for p in raw.split('\0') if p]


def make_snapshot(repo, backup_dir, env):
    repo, backup_dir = Path(repo), Path(backup_dir)
    (backup_dir / 'untracked').mkdir(parents=True)
    u_list = untracked_paths(repo, env)
    for rel in u_list:
        src = repo / rel
        if src.is_file():
            dst = backup_dir / 'untracked' / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
    meta = {
        'head': run_git(repo, env, ['rev-parse', 'HEAD']).decode('ascii').strip(),
        'untracked': u_list,
    }
    (backup_dir / 'meta.json').write_text(json.dumps(meta, ensure_ascii=False), encoding='utf-8')
    (backup_dir / 'combined.patch').write_bytes(run_git(repo, env, ['diff', '--binary', 'HEAD']))
    (backup_dir / 'staged.patch').write_bytes(run_git(repo, env, ['diff', '--cached', '--binary', 'HEAD']))


def rollback_to_snapshot(repo, backup_dir, env):
    repo, backup_dir = Path(repo), Path(backup_dir)
    meta = json.loads((backup_dir / 'meta.json').read_text(encoding='utf-8'))
    u0 = set(meta['untracked'])
    for rel in untracked_paths(repo, env):
        if rel not in u0:
            p = repo / rel
            if p.is_file() or p.is_symlink():
                p.unlink()
    run_git(repo, env, ['reset', '--hard', meta['head']])
    combined = (backup_dir / 'combined.patch').read_bytes()
    staged = (backup_dir / 'staged.patch').read_bytes()
    if combined:
        run_git(repo, env, ['apply', '--binary', '-'], input_bytes=combined)
    if staged:
        run_git(repo, env, ['apply', '--cached', '--binary', '-'], input_bytes=staged)
    for rel in u0:
        src = backup_dir / 'untracked' / rel
        if src.is_file():
            dst = repo / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)


def main():
    with tempfile.TemporaryDirectory(dir='D:/tmp') as td:
        base = Path(td)
        repo = base / 'repo'
        repo.mkdir()
        env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(base / 'g.ini')}
        (base / 'g.ini').write_bytes(b'')
        run_git(repo, env, ['init', '-q'])
        run_git(repo, env, ['config', 'core.autocrlf', 'false'])
        (repo / 'a.py').write_bytes(b'a=1\n')
        (repo / '.env').write_bytes(b'TOKEN=secret-original\n')
        run_git(repo, env, ['add', 'a.py'])
        run_git(repo, env, ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'init'])

        (repo / 'a.py').write_bytes(b'a=2\n')
        run_git(repo, env, ['add', 'a.py'])
        (repo / 'a.py').write_bytes(b'a=2\nb=3\n')
        st_before = run_git(repo, env, ['status', '--porcelain', '-z'])
        bdir = base / 'checkpoint1'
        make_snapshot(repo, bdir, env)

        (repo / 'a.py').write_bytes(b'a=999\n')
        (repo / 'ai_scratch.txt').write_bytes(b'garbage\n')
        (repo / '.env').write_bytes(b'TOKEN=stolen\n')
        run_git(repo, env, ['add', 'a.py'])
        run_git(repo, env, ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'ai bad'])

        rollback_to_snapshot(repo, bdir, env)
        assert run_git(repo, env, ['status', '--porcelain', '-z']) == st_before
        assert (repo / '.env').read_bytes() == b'TOKEN=secret-original\n'
        assert not (repo / 'ai_scratch.txt').exists()
    print('AI checkpoint snapshot and byte-exact rollback checks passed')


main()
```

| 为什么这样设计（实测依据） | 作用 | 为什么这样设计（实测依据） |
|---|---|---|
| 快照 `git rev-parse HEAD` | 记录快照时刻的提交哈希 | AI 工作期间可能自己 `git commit` 产生新提交；回滚用哈希而不是分支名，能精确把分支指针拉回记录点 |
| 双 patch：`git diff --binary HEAD` 与 `git diff --cached --binary HEAD` | 前者保存「工作区相对 HEAD」的全部 tracked 差异，后者单独保存「索引（暂存区）相对 HEAD」的差异 | 若只存 `git diff HEAD` 再 `apply --index`，原本部分暂存（`MM`）的文件会被整体暂存成 `M `；双 patch 分开恢复工作区与索引实测 `MM` 状态逐字节还原 |
| `git ls-files --others --exclude-standard -z` 收集未跟踪文件 | 列出所有未被 Git 跟踪且未被 `.gitignore` 忽略的文件（`-z` 避免空格/中文路径引号转义） | 不含 `.gitignore` 忽略的文件，因此不会把 `node_modules`、虚拟环境或忽略日志当未跟踪文件打包或误删 |
| 未跟踪文件字节用 `shutil.copyfile` 备份到仓库外部目录 | 把快照时原有未跟踪文件（如 `.env`）逐字节复制到备份目录 | tracked 文件可由 git 恢复，未跟踪文件不受 git 保护；实测 AI 把 `.env` 内容改掉后，只靠 reset 恢复不了，必须从备份字节覆写回去 |
| 回滚先删 `当前未跟踪 - 快照未跟踪` 集合差集文件 | 只删除快照之后才新出现的未跟踪文件（`u1 - u0`），绝不动 `u0` | 替代危险的 `git clean -fd`：AI 新建的草稿/临时文件被清掉，用户原有的 `.env` 或笔记原样保留 |
| 回滚顺序：`reset --hard` → `apply combined`（仅工作区） → `apply --cached staged`（仅索引） → 覆写未跟踪备份 | 先清掉 AI 的提交与 tracked 变更回到干净基线，再分别铺回工作区和暂存区状态，最后恢复未跟踪文件字节 | `apply --cached` 只改索引不动工作区，因此不会覆盖刚铺好的未暂存修改；空 patch 跳过子进程调用，整个流程幂等可重复执行 |

## 实战场景：让 AI 在「用户脏工作区」里干活而不是要求用户先清空一切——Agent 每轮自动检查点与逐轮回退

现实中让 AI 帮忙改代码时，开发者的工作区经常本来就不是干净的：你刚改了半个函数还没想好怎么拆提交（索引里暂存了一部分、工作区还有一部分），根目录放着一个本地调试用的 `.env` 文件（被 `.gitignore` 忽略或者干脆还没跟踪），还有一份没跟踪的测试草稿。很多 AI 编程工具第一步就要求「请先 commit 或 stash 所有改动再开始」，体验很打断心流；而不管你工作区状态直接让 AI 放手改的，一旦 AI 走偏你只能干瞪眼。

本文这套检查点机制让你可以在**保留用户全部现场**的前提下记录精确还原点。本机基础实测里专门构造了一个刁钻起点：`a.py` 处于 `MM` 状态（一部分改动已 `git add` 进索引，另一部分改动留在工作区未暂存），另有一个已 `git add` 但未提交的新文件 `staged_new.py`（`A ` 状态），外加未跟踪的 `.env` 和 `.gitignore` 忽略的 `keep.log`。快照函数只跑只读的 `rev-parse`、`ls-files` 和 `diff` 命令——实测 `snapshot_does_not_mutate_worktree_index_or_head_bool` 确认打快照前后 `git status --porcelain -z` 与 HEAD 逐字节不变。

随后脚本模拟了 AI「彻底搞砸」的全过程：把工作区和索引里的文件改得面目全非、新建多层目录 `brand_new_dir/sub/` 和散落的新未跟踪文件、把用户的 `.env` 密钥内容覆盖成别的值、生成忽略日志 `ai.log`，最后还**自己在仓库里执行了 `git commit` 产生了新提交**。回滚时，`git reset --hard <head_sha>` 一步撤销 AI 的新提交并把 tracked 文件拉回基线；随后两个 patch 各走各的通道：合并 patch 只应用到工作区（不加 `--cached` 也不加 `--index`），暂存 patch 加 `--cached` 只应用到索引——这样 `MM` 的部分暂存状态和 `A ` 的暂存新文件状态**连同 `git status` 里的 XY 两列标记**全部精确复原（实测 `rollback_restores_exact_git_status_including_partial_stage_bool=true`）。

未跟踪文件的处理同样经过逐项验证：快照时存在的 `.env` 不仅没被删，连 AI 覆盖进去的错误内容都被备份副本精确覆写回了原始字节（`rollback_preserves_and_restores_preexisting_untracked_env_bytes_bool=true`）；而 AI 新建的未跟踪文件和清空后剩下的空目录被精确清除，原有目录保留。整个回滚函数**幂等**——对同一个快照连续执行两次回滚，第二次依然成功且状态与第一次完全一致（`second_rollback_is_idempotent_bool=true`）。

把它嵌进 Agent 循环的方式很自然：在 Agent 每一轮「计划执行一组工具修改」之前调用一次 `make_snapshot`（比如存到 `~/.cache/my-agent/checkpoints/<session_id>/<turn>`，**目录放在目标 Git 仓库外面**——本机进阶实测专门验证了如果把备份目录建在仓库里面，它自己会变成未跟踪文件出现在 `git status` 里污染现场！），当用户不满意这一轮结果或测试失败触发自动回退时调用对应的检查点回滚。多轮叠加的快照之间完全独立，可以先退回第 2 轮状态再退回第 1 轮状态（`two_stacked_checkpoints_s2_then_s1_restore_expected_states_bool=true`）。

还有两个诚实的使用边界要在团队文档里写清楚。第一，**被 `.gitignore` 忽略的文件不在快照与清理范围内**：本机实测 AI 期间产生的 `ai.log` 在回滚后仍然保留，快照前的 `keep.log` 字节也没动（`rollback_leaves_gitignored_files_untouched_bool=true`）。这是故意为之的安全取舍——否则每次回滚都可能扫到庞大的依赖目录或构建缓存；但如果你的项目把某些重要文件写进了 `.gitignore`（比如默认 ignore 的本地配置），需要自行把它们加入显式保护清单。第二，快照恢复的是「文件树 + 索引 + 分支指向的提交」，**不会替你回滚 AI 在工作区之外造成的副作用**（比如 AI 跑了数据库迁移、启动了后台进程、往 `node_modules` 里装了全局包或 push 到了远端分支）。对于运行测试这类副作用，应该让 Agent 在沙箱/容器里跑，检查点只负责本地文件系统这一层。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path


def run_git(repo, args, input_bytes=None, base_env=None):
    env = dict(base_env) if base_env is not None else dict(os.environ)
    env['GIT_PAGER'] = 'cat'
    env['LC_ALL'] = 'C'
    r = subprocess.run(['git', *args], cwd=str(repo), input=input_bytes, capture_output=True, env=env)
    if r.returncode != 0:
        raise RuntimeError('git failed: ' + ' '.join(args) + ' :: ' + r.stderr.decode('utf-8', 'replace'))
    return r.stdout


def untracked_paths(repo, env):
    raw = run_git(repo, ['ls-files', '--others', '--exclude-standard', '-z'], base_env=env).decode('utf-8')
    return [p for p in raw.split('\0') if p]


def existing_dirs(repo):
    dirs = set()
    for dp, dns, _ in os.walk(repo):
        dns[:] = [d for d in dns if d != '.git']
        rel = Path(dp).relative_to(repo).as_posix()
        if rel != '.':
            dirs.add(rel)
    return dirs


def make_snapshot(repo, backup_dir, env):
    repo = Path(repo)
    backup_dir = Path(backup_dir)
    if backup_dir.exists():
        shutil.rmtree(backup_dir)
    (backup_dir / 'untracked').mkdir(parents=True)
    u_list = untracked_paths(repo, env)
    for rel in u_list:
        src = repo / rel
        if src.is_file():
            dst = backup_dir / 'untracked' / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
    meta = {
        'head': run_git(repo, ['rev-parse', 'HEAD'], base_env=env).decode('ascii').strip(),
        'untracked': u_list,
        'dirs': sorted(existing_dirs(repo)),
    }
    (backup_dir / 'meta.json').write_text(json.dumps(meta, ensure_ascii=False), encoding='utf-8')
    (backup_dir / 'combined.patch').write_bytes(run_git(repo, ['diff', '--binary', 'HEAD'], base_env=env))
    (backup_dir / 'staged.patch').write_bytes(run_git(repo, ['diff', '--cached', '--binary', 'HEAD'], base_env=env))


def rollback_to_snapshot(repo, backup_dir, env):
    repo = Path(repo)
    backup_dir = Path(backup_dir)
    meta = json.loads((backup_dir / 'meta.json').read_text(encoding='utf-8'))
    u0 = set(meta['untracked'])
    dirs0 = set(meta['dirs'])

    for rel in untracked_paths(repo, env):
        if rel not in u0:
            p = repo / rel
            if p.is_symlink() or p.is_file():
                p.unlink()
            elif p.is_dir():
                shutil.rmtree(p)
    for dp, dns, _ in os.walk(repo, topdown=False):
        dns[:] = [d for d in dns if d != '.git']
        rel = Path(dp).relative_to(repo).as_posix()
        if rel != '.' and rel not in dirs0 and (repo / rel).is_dir() and not any((repo / rel).iterdir()):
            os.rmdir(repo / rel)

    run_git(repo, ['reset', '--hard', meta['head']], base_env=env)
    combined = (backup_dir / 'combined.patch').read_bytes()
    staged = (backup_dir / 'staged.patch').read_bytes()
    if combined:
        run_git(repo, ['apply', '--binary', '-'], input_bytes=combined, base_env=env)
    if staged:
        run_git(repo, ['apply', '--cached', '--binary', '-'], input_bytes=staged, base_env=env)
    for rel in u0:
        src = backup_dir / 'untracked' / rel
        dst = repo / rel
        if src.is_file():
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)


def init_repo():
    td = tempfile.TemporaryDirectory(dir='D:/tmp')
    base = Path(td.name)
    repo = base / 'repo'
    repo.mkdir()
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(base / 'global.ini'), 'GIT_PAGER': 'cat', 'LC_ALL': 'C'}
    (base / 'global.ini').write_bytes(b'')
    run_git(repo, ['init', '-q'], base_env=env)
    run_git(repo, ['config', 'core.autocrlf', 'false'], base_env=env)
    (repo / 'src').mkdir()
    (repo / 'keep_dir').mkdir()
    (repo / 'a.py').write_bytes(b'a=1\na2\n')
    (repo / 'src' / 'b.py').write_bytes(b'b=1\n')
    (repo / '.gitignore').write_bytes(b'*.log\n')
    (repo / '.env').write_bytes(b'SECRET=orig\n')
    (repo / 'keep.log').write_bytes(b'keep-log-bytes\n')
    run_git(repo, ['add', 'a.py', 'src/b.py', '.gitignore'], base_env=env)
    run_git(repo, ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'init'], base_env=env)
    return td, repo, env


def ai_chaos(repo, env):
    (repo / 'a.py').write_bytes(b'a=999\nbroken\n')
    run_git(repo, ['add', 'a.py'], base_env=env)
    (repo / 'src' / 'b.py').write_bytes(b'b=999\n')
    (repo / 'new_untracked.txt').write_bytes(b'new scratch\n')
    (repo / 'brand_new_dir').mkdir(exist_ok=True)
    (repo / 'brand_new_dir' / 'deep.py').write_bytes(b'x=1\n')
    (repo / 'brand_new_dir' / 'sub').mkdir(exist_ok=True)
    (repo / '.env').write_bytes(b'SECRET=hacked\n')
    (repo / 'ai.log').write_bytes(b'ai log\n')
    run_git(repo, ['add', 'src/b.py'], base_env=env)
    run_git(repo, ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'ai commit'], base_env=env)
    (repo / 'post_commit.txt').write_bytes(b'after commit\n')


def main():
    checks = {}

    td, repo, env = init_repo()
    try:
        (repo / 'a.py').write_bytes(b'a=staged\na2\n')
        run_git(repo, ['add', 'a.py'], base_env=env)
        (repo / 'a.py').write_bytes(b'a=staged\na2=unstaged\n')
        (repo / 'staged_new.py').write_bytes(b'print(123)\n')
        run_git(repo, ['add', 'staged_new.py'], base_env=env)
        status_before = run_git(repo, ['status', '--porcelain', '-z'], base_env=env)
        head_before = run_git(repo, ['rev-parse', 'HEAD'], base_env=env)
        env_before = (repo / '.env').read_bytes()
        bdir = Path(td.name) / 'snap_outside_repo'
        make_snapshot(repo, bdir, env)
        checks['snapshot_does_not_mutate_worktree_index_or_head_bool'] = (
            run_git(repo, ['status', '--porcelain', '-z'], base_env=env) == status_before
            and run_git(repo, ['rev-parse', 'HEAD'], base_env=env) == head_before
            and (repo / '.env').read_bytes() == env_before
            and not (repo / 'snap_outside_repo').exists()
        )

        ai_chaos(repo, env)
        rollback_to_snapshot(repo, bdir, env)
        status_after = run_git(repo, ['status', '--porcelain', '-z'], base_env=env)
        checks['rollback_restores_head_commit_after_ai_commits_bool'] = run_git(repo, ['rev-parse', 'HEAD'], base_env=env) == head_before
        checks['rollback_restores_exact_git_status_including_partial_stage_bool'] = status_after == status_before and b'MM a.py' in status_after and b'A  staged_new.py' in status_after
        checks['rollback_removes_ai_new_untracked_files_bool'] = not (repo / 'new_untracked.txt').exists() and not (repo / 'post_commit.txt').exists() and not (repo / 'brand_new_dir' / 'deep.py').exists()
        checks['rollback_removes_new_empty_dirs_keeps_existing_dirs_bool'] = (not (repo / 'brand_new_dir').exists()) and (repo / 'keep_dir').is_dir() and (repo / 'src').is_dir()
        checks['rollback_preserves_and_restores_preexisting_untracked_env_bytes_bool'] = (repo / '.env').is_file() and (repo / '.env').read_bytes() == b'SECRET=orig\n'
        checks['rollback_leaves_gitignored_files_untouched_bool'] = (repo / 'keep.log').read_bytes() == b'keep-log-bytes\n' and (repo / 'ai.log').is_file()
        rollback_to_snapshot(repo, bdir, env)
        checks['second_rollback_is_idempotent_bool'] = run_git(repo, ['status', '--porcelain', '-z'], base_env=env) == status_before and (repo / '.env').read_bytes() == b'SECRET=orig\n'
    finally:
        td.cleanup()

    td, repo, env = init_repo()
    try:
        clean_status = run_git(repo, ['status', '--porcelain', '-z'], base_env=env)
        bdir = Path(td.name) / 'snap_clean'
        make_snapshot(repo, bdir, env)
        ai_chaos(repo, env)
        rollback_to_snapshot(repo, bdir, env)
        checks['clean_snapshot_empty_patches_skip_apply_and_restore_clean_status_bool'] = (
            (bdir / 'combined.patch').read_bytes() == b''
            and (bdir / 'staged.patch').read_bytes() == b''
            and run_git(repo, ['status', '--porcelain', '-z'], base_env=env) == clean_status
        )
    finally:
        td.cleanup()

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
snapshot_does_not_mutate_worktree_index_or_head_bool=true
rollback_restores_head_commit_after_ai_commits_bool=true
rollback_restores_exact_git_status_including_partial_stage_bool=true
rollback_removes_ai_new_untracked_files_bool=true
rollback_removes_new_empty_dirs_keeps_existing_dirs_bool=true
rollback_preserves_and_restores_preexisting_untracked_env_bytes_bool=true
rollback_leaves_gitignored_files_untouched_bool=true
second_rollback_is_idempotent_bool=true
clean_snapshot_empty_patches_skip_apply_and_restore_clean_status_bool=true
```

![AI 代理改代码前的安全快照与回滚实测：保留 .env 等原有未跟踪文件、复原部分暂存状态与双 patch 恢复 终端实测输出截图](/images/workflow-ai-checkpoint-rollback-output.png)

基础脚本 9 行输出全部为 `true`，全部操作都在脚本自建的临时 Git 仓库里进行（隔离 `GIT_CONFIG_NOSYSTEM` 与空的全局配置文件、`core.autocrlf = false`），完全不碰用户真实仓库。前三项确认快照无副作用与基础回滚还原力：`snapshot_does_not_mutate_worktree_index_or_head_bool=true` 证明在已有 `MM` 部分暂存、已暂存新文件、未跟踪 `.env` 的复杂脏工作区打快照后，状态、HEAD 与 `.env` 字节都不变；`rollback_restores_head_commit_after_ai_commits_bool=true` 显示即便 AI 新建了提交，回滚后 HEAD 哈希仍精确回到快照点；`rollback_restores_exact_git_status_including_partial_stage_bool=true` 确认回滚后的 `git status --porcelain -z` 字节与快照时刻完全相等（其中同时包含 `MM a.py` 与 `A  staged_new.py`）。

文件系统层面的四项清理与保护由接下来四行确认：`rollback_removes_ai_new_untracked_files_bool=true` 验证 AI 新增的根目录散文件与多层目录里的文件、提交后再建的新文件全部被清除；`rollback_removes_new_empty_dirs_keeps_existing_dirs_bool=true` 确认 AI 新建的空壳目录树被清除，而快照前就存在的 `keep_dir` 和 `src` 保留；`rollback_preserves_and_restores_preexisting_untracked_env_bytes_bool=true` 显示被 AI 篡改内容的原有未跟踪 `.env` 恢复到快照时的精确字节；`rollback_leaves_gitignored_files_untouched_bool=true` 验证快照前已有的被忽略日志内容和 AI 期间新增的日志文件都按设计原样保留（不触碰 ignore 范围）。

最后两项验证健壮性与边界情况：`second_rollback_is_idempotent_bool=true` 证明同一个检查点连续回滚两次状态依然完全一致；`clean_snapshot_empty_patches_skip_apply_and_restore_clean_status_bool=true` 从完全干净的 HEAD 状态打快照（两个 patch 文件字节均为空 `b''`，回滚逻辑跳过 `git apply` 子进程调用）后经历完整 AI 破坏再回滚，`git status` 精确回到干净状态。

## 常见报错与排查对照

实现 Git 检查点与回滚工具时的典型错误做法与后果对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `git reset --hard` 加 `git clean -fd` 回滚后用户 `.env` 和未提交草稿消失 | `git clean -fd` 会无差别删除所有未跟踪文件，包括快照前就存在的本地配置与资料 | 回滚前算未跟踪集合差集，只删除快照后新增的未跟踪文件；快照时备份原有未跟踪文件字节 |
| 回滚后原本部分暂存（`MM`）的文件变成了全部已暂存（`M `） | 只用一份 `git diff HEAD` 合并 patch 加 `git apply --index` 恢复了索引 | 分别保存 `git diff HEAD` 与 `git diff --cached HEAD` 两份 patch，分别用工作区 apply 和 `--cached` apply 恢复 |
| AI 在任务中自己 `git commit` 过，回滚后代码改了但 `git log` 里还留着 AI 的脏提交 | 只用 `git apply` 恢复 diff 没有把分支指针退回快照时的 HEAD | 快照记录 `rev-parse HEAD` 的 SHA，回滚先 `git reset --hard <该 SHA>` 再应用两份 patch |
| 备份目录建在仓库内部，结果 `git status` 多出备份目录、二次快照把上次备份也拷进去 | 备份文件本身成了仓库的未跟踪文件，污染了快照采集的未跟踪清单 | 把快照目录放在被快照仓库所在目录之外（如系统缓存目录或仓库父目录的独立子目录） |
| 回滚时 `git apply` 报空补丁错误或者对 CRLF 文件做换行转换导致字节不一致 | 空 diff 也调用了 `git apply`，或者 Python 端用文本模式读写 patch/备份文件转换了换行符 | 空 patch 跳过子进程；统一用 `--binary` 与 Python 二进制读写（`write_bytes` / `shutil.copyfile`），实测 CRLF 字节逐字节保留 |
| 回滚脚本在 Windows 上对含中文或空格的新文件路径处理失败 | 用非 `-z` 的 `ls-files` 输出按行 split，中文被 `core.quotepath` 转成八进制转义串 | 使用 `git ls-files -z` 按 NUL 分隔字节解码 UTF-8，并永远用相对路径拼接 `pathlib.Path` 访问文件 |

## 进阶实测：AI git rm/git mv 提交回退、二进制与空格路径、仓库内备份污染实证、多级检查点与 CRLF 保真

进阶脚本 6 项高强度破坏性测试全部为 `true`，覆盖 Git 层文件操作、跨平台字节编码与多检查点回退栈。

```python
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path


def run_git(repo, args, input_bytes=None, base_env=None):
    env = dict(base_env) if base_env is not None else dict(os.environ)
    env['GIT_PAGER'] = 'cat'
    env['LC_ALL'] = 'C'
    r = subprocess.run(['git', *args], cwd=str(repo), input=input_bytes, capture_output=True, env=env)
    if r.returncode != 0:
        raise RuntimeError('git failed: ' + ' '.join(args) + ' :: ' + r.stderr.decode('utf-8', 'replace'))
    return r.stdout


def untracked_paths(repo, env):
    raw = run_git(repo, ['ls-files', '--others', '--exclude-standard', '-z'], base_env=env).decode('utf-8')
    return [p for p in raw.split('\0') if p]


def existing_dirs(repo):
    dirs = set()
    for dp, dns, _ in os.walk(repo):
        dns[:] = [d for d in dns if d != '.git']
        rel = Path(dp).relative_to(repo).as_posix()
        if rel != '.':
            dirs.add(rel)
    return dirs


def make_snapshot(repo, backup_dir, env):
    repo = Path(repo)
    backup_dir = Path(backup_dir)
    if backup_dir.exists():
        shutil.rmtree(backup_dir)
    (backup_dir / 'untracked').mkdir(parents=True)
    u_list = untracked_paths(repo, env)
    for rel in u_list:
        src = repo / rel
        if src.is_file():
            dst = backup_dir / 'untracked' / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
    meta = {
        'head': run_git(repo, ['rev-parse', 'HEAD'], base_env=env).decode('ascii').strip(),
        'untracked': u_list,
        'dirs': sorted(existing_dirs(repo)),
    }
    (backup_dir / 'meta.json').write_text(json.dumps(meta, ensure_ascii=False), encoding='utf-8')
    (backup_dir / 'combined.patch').write_bytes(run_git(repo, ['diff', '--binary', 'HEAD'], base_env=env))
    (backup_dir / 'staged.patch').write_bytes(run_git(repo, ['diff', '--cached', '--binary', 'HEAD'], base_env=env))


def rollback_to_snapshot(repo, backup_dir, env):
    repo = Path(repo)
    backup_dir = Path(backup_dir)
    meta = json.loads((backup_dir / 'meta.json').read_text(encoding='utf-8'))
    u0 = set(meta['untracked'])
    dirs0 = set(meta['dirs'])

    for rel in untracked_paths(repo, env):
        if rel not in u0:
            p = repo / rel
            if p.is_symlink() or p.is_file():
                p.unlink()
            elif p.is_dir():
                shutil.rmtree(p)
    for dp, dns, _ in os.walk(repo, topdown=False):
        dns[:] = [d for d in dns if d != '.git']
        rel = Path(dp).relative_to(repo).as_posix()
        if rel != '.' and rel not in dirs0 and (repo / rel).is_dir() and not any((repo / rel).iterdir()):
            os.rmdir(repo / rel)

    run_git(repo, ['reset', '--hard', meta['head']], base_env=env)
    combined = (backup_dir / 'combined.patch').read_bytes()
    staged = (backup_dir / 'staged.patch').read_bytes()
    if combined:
        run_git(repo, ['apply', '--binary', '-'], input_bytes=combined, base_env=env)
    if staged:
        run_git(repo, ['apply', '--cached', '--binary', '-'], input_bytes=staged, base_env=env)
    for rel in u0:
        src = backup_dir / 'untracked' / rel
        dst = repo / rel
        if src.is_file():
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)


def init_repo():
    td = tempfile.TemporaryDirectory(dir='D:/tmp')
    base = Path(td.name)
    repo = base / 'repo'
    repo.mkdir()
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(base / 'global.ini'), 'GIT_PAGER': 'cat', 'LC_ALL': 'C'}
    (base / 'global.ini').write_bytes(b'')
    run_git(repo, ['init', '-q'], base_env=env)
    run_git(repo, ['config', 'core.autocrlf', 'false'], base_env=env)
    (repo / 'docs').mkdir()
    (repo / 'a.py').write_bytes(b'a=1\n')
    (repo / 'docs' / 'guide.md').write_bytes(b'guide line1\nguide line2\n')
    run_git(repo, ['add', '.'], base_env=env)
    run_git(repo, ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'init'], base_env=env)
    return td, repo, env


def main():
    checks = {}

    td, repo, env = init_repo()
    try:
        bdir = Path(td.name) / 'snap1'
        make_snapshot(repo, bdir, env)
        run_git(repo, ['rm', '-q', 'docs/guide.md'], base_env=env)
        run_git(repo, ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'ai rm'], base_env=env)
        rollback_to_snapshot(repo, bdir, env)
        checks['ai_git_rm_committed_deletion_restored_byte_exact_bool'] = (
            (repo / 'docs' / 'guide.md').is_file() and (repo / 'docs' / 'guide.md').read_bytes() == b'guide line1\nguide line2\n'
        )
        run_git(repo, ['mv', 'a.py', 'renamed_by_ai.py'], base_env=env)
        run_git(repo, ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'ai rename'], base_env=env)
        rollback_to_snapshot(repo, bdir, env)
        checks['ai_git_mv_rename_commit_rolled_back_old_and_new_layout_bool'] = (
            (repo / 'a.py').is_file() and (repo / 'a.py').read_bytes() == b'a=1\n' and not (repo / 'renamed_by_ai.py').exists()
        )
    finally:
        td.cleanup()

    td, repo, env = init_repo()
    try:
        bin_bytes = bytes.fromhex('89504e470d0a1a0a0000ffd862696e617279007061796c6f6164')
        (repo / 'note with space.bin').write_bytes(bin_bytes)
        (repo / 'tracked space.txt').write_bytes(b'ts1\nts2\n')
        run_git(repo, ['add', 'tracked space.txt'], base_env=env)
        run_git(repo, ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'add spaced'], base_env=env)
        (repo / 'tracked space.txt').write_bytes(b'ts1 modified\nts2\nts3\n')
        bdir = Path(td.name) / 'snap space'
        make_snapshot(repo, bdir, env)
        (repo / 'note with space.bin').write_bytes(b'corrupted by ai')
        (repo / 'another space new.txt').write_bytes(b'ai created\n')
        rollback_to_snapshot(repo, bdir, env)
        checks['spaced_filenames_and_binary_untracked_roundtrip_exact_bool'] = (
            (repo / 'note with space.bin').read_bytes() == bin_bytes
            and (repo / 'tracked space.txt').read_bytes() == b'ts1 modified\nts2\nts3\n'
            and not (repo / 'another space new.txt').exists()
        )
        clean_status = run_git(repo, ['status', '--porcelain', '-z'], base_env=env)
        in_repo_backup = repo / 'snap_inside'
        make_snapshot(repo, in_repo_backup, env)
        st_polluted = run_git(repo, ['status', '--porcelain', '-z'], base_env=env)
        shutil.rmtree(in_repo_backup)
        st_restored = run_git(repo, ['status', '--porcelain', '-z'], base_env=env)
        checks['snapshot_dir_inside_repo_pollutes_untracked_list_and_removing_cleans_bool'] = (
            b'snap_inside/' in st_polluted and st_restored == clean_status
        )
    finally:
        td.cleanup()

    td, repo, env = init_repo()
    try:
        s1 = Path(td.name) / 's1'
        s2 = Path(td.name) / 's2'
        make_snapshot(repo, s1, env)
        (repo / 'a.py').write_bytes(b'step2 content\n')
        make_snapshot(repo, s2, env)
        (repo / 'a.py').write_bytes(b'step3 content\n')
        rollback_to_snapshot(repo, s2, env)
        at_s2 = (repo / 'a.py').read_bytes() == b'step2 content\n'
        rollback_to_snapshot(repo, s1, env)
        at_s1 = (repo / 'a.py').read_bytes() == b'a=1\n'
        checks['two_stacked_checkpoints_s2_then_s1_restore_expected_states_bool'] = at_s2 and at_s1
    finally:
        td.cleanup()

    td, repo, env = init_repo()
    try:
        crlf_bytes = b'a.py line1' + bytes([13, 10]) + b'line2' + bytes([13, 10])
        (repo / 'a.py').write_bytes(crlf_bytes)
        b2 = Path(td.name) / 'snap_crlf'
        make_snapshot(repo, b2, env)
        (repo / 'a.py').write_bytes(b'wiped\n')
        rollback_to_snapshot(repo, b2, env)
        checks['crlf_worktree_bytes_preserved_exactly_by_binary_patch_roundtrip_bool'] = (repo / 'a.py').read_bytes() == crlf_bytes
    finally:
        td.cleanup()

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ai_git_rm_committed_deletion_restored_byte_exact_bool=true
ai_git_mv_rename_commit_rolled_back_old_and_new_layout_bool=true
spaced_filenames_and_binary_untracked_roundtrip_exact_bool=true
snapshot_dir_inside_repo_pollutes_untracked_list_and_removing_cleans_bool=true
two_stacked_checkpoints_s2_then_s1_restore_expected_states_bool=true
crlf_worktree_bytes_preserved_exactly_by_binary_patch_roundtrip_bool=true
```

第一组测试 AI 直接动 Git 索引与提交历史的破坏场景：`ai_git_rm_committed_deletion_restored_byte_exact_bool=true` 让 AI 执行 `git rm docs/guide.md` 并 `git commit` 把文件从仓库里删掉再提交，回滚后文件重新出现且字节精确等于原内容；`ai_git_mv_rename_commit_rolled_back_old_and_new_layout_bool=true` 让 AI 执行 `git mv a.py renamed_by_ai.py` 并提交，回滚后原路径 `a.py` 恢复且新名字 `renamed_by_ai.py` 彻底消失——因为 `reset --hard <快照 HEAD>` 会把索引和工作区里的 tracked 文件集合都对齐回快照提交树，AI 提交里新跟踪的文件名会被 Git 直接清掉。

第二组覆盖跨平台文件名字节与备份位置：`spaced_filenames_and_binary_untracked_roundtrip_exact_bool=true` 用带空格文件名（`note with space.bin`、`tracked space.txt`）和含 PNG 头、NUL 字节与高位字节的二进制未跟踪文件测试往返——AI 把二进制改坏并新建带空格新文件后，回滚恢复的二进制与修改过的带空格 tracked 文件全部逐字节匹配，AI 新建文件被清除；`snapshot_dir_inside_repo_pollutes_untracked_list_and_removing_cleans_bool=true` 故意把备份目录建在仓库内，实测 `git status` 立刻多出 `snap_inside/` 未跟踪项，删掉该目录后 `status` 精确恢复原值——用铁证说明为什么备份目录必须放在仓库外。

最后三项验证多快照与换行保真：`two_stacked_checkpoints_s2_then_s1_restore_expected_states_bool=true` 连续建立 S1、S2 两个独立检查点并叠加三轮文件修改，先回滚到 S2 精确拿到 S2 时刻内容，再回滚到 S1 精确回到最初内容（不同检查点的备份目录互不覆盖）；`crlf_worktree_bytes_preserved_exactly_by_binary_patch_roundtrip_bool=true` 用字节 `bytes([13, 10])` 显式构造 Windows CRLF 工作区内容，在 `core.autocrlf = false` 下经过快照 patch 与回滚恢复后与原始 CRLF 字节串完全相等——这也印证了为什么整条链路必须坚持 `--binary` 和 Python `write_bytes`/`copyfile` 二进制操作（我们在探针阶段曾用 `Path.write_text` 写测试文件，Windows Python 默认把 `\n` 转成了 `\r\n`，导致与手写 LF 期望值差一个字节，换成 `write_bytes` 后完全精确）。

## 注意事项与适用边界

- `git reset --hard` 会移动当前分支指针到快照 HEAD；如果 AI 在过程中切换到了另一个分支（checkout/switch），回滚前应先确认并切回快照时所在分支，本文快照记录的是提交 SHA 而非分支引用名。
- 被 `.gitignore` 忽略的文件不在 `ls-files --exclude-standard` 清单内，回滚既不删除也不恢复它们——这保护了依赖与缓存目录，但也意味着重要文件若被 ignore 需自行单独备份。
- 回滚只覆盖本地文件与 Git 索引/HEAD，不会撤销 AI 执行过程中对外部系统（数据库、网络服务、远端分支、已安装包）造成的修改，外部副作用须在隔离环境中运行。
- 如果同一工作区在用户不知情时还有其他进程并发写文件，回滚可能覆盖这些并发修改；无人值守回滚应确保同一工作区同一时刻只有一个执行者（配合文件锁）。

