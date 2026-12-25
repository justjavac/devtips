---
title: git prune 不可达对象清理实测：不带 expire 立即删新对象、reflog 保护条件与 dry-run 预检流程
slug: git-prune-unreachable-objects
summary: 实测 git prune 清理不可达对象、reflog 保护范围与 dry-run 预检差异。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-10-24'
publishedAt: '2026-10-24'
tags:
- git
- git-prune
- 垃圾回收
- 对象库
- reflog
---

`git prune` 用来直接删除不可达且不被 reflog 引用的松散 Git 对象，但在本机 Git 2.45.2 上裸跑不带 `--expire` 会立刻清掉刚生成的不可达对象，并没有两周宽限期。

很多开发者把 `git prune`、`git gc --prune=now` 和 `git clean` 混为一谈：有人以为 `git prune` 只碰打包对象不敢用，有人以为它有默认 14 天保护期结果误删了刚 `reset --hard` 回滚掉、连 reflog 都没保住的实验对象。实测结论很明确：`git prune` 清理的是 `.git/objects` 里的不可达松散对象，默认会参考 reflog 判断是否可达，但完全不会碰你工作区里的未跟踪普通文件；而不带 `--expire` 参数时它把过期阈值视为立即过期。本文在隔离临时仓库里用 `count-objects`、`fsck` 和 `cat-file` 实测了 dry-run、reflog 保护、单分支 reflog 过期和 `commit-tree` 孤儿提交的完整清理链路。

## 操作与核心参数

下面核心代码在自动清理的临时目录里建一个隔离仓库（`GIT_CONFIG_NOSYSTEM=1` 并指定空全局配置避免本机配置干扰），演示「写不可达松散 blob → `prune -n` 预检 → reflog 保护 `reset` 掉的提交 → `reflog expire` 后真正清掉」的完整闭环：

```python
import os
import subprocess
import tempfile
from pathlib import Path


def git(repo, env, *args, input_text=None):
    r = subprocess.run(
        ['git', *args], cwd=str(repo), env=env, input=input_text,
        text=True, capture_output=True, timeout=30,
    )
    return r.returncode, r.stdout.strip()


with tempfile.TemporaryDirectory() as tmp:
    repo = Path(tmp) / 'demo'
    repo.mkdir()
    env = {
        **os.environ,
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': str(Path(tmp) / 'empty.gitconfig'),
        'GIT_PAGER': 'cat',
        'LC_ALL': 'C',
    }
    git(repo, env, 'init', '-q', '-b', 'main')
    git(repo, env, 'config', 'user.name', 'Demo')
    git(repo, env, 'config', 'user.email', 'demo@example.com')
    (repo / 'a.txt').write_text('base\n', encoding='utf-8')
    git(repo, env, 'add', 'a.txt')
    git(repo, env, 'commit', '-qm', 'base')
    head_before = git(repo, env, 'rev-parse', 'HEAD')[1]

    rc, sha = git(repo, env, 'hash-object', '-w', '--stdin', input_text='orphan blob payload\n')
    loose = repo / '.git' / 'objects' / sha[:2] / sha[2:]
    print('loose created:', loose.is_file())

    _, dry_out = git(repo, env, 'prune', '-n', '--expire=now')
    print('dry-run lists sha:', sha in dry_out, 'file still exists:', loose.is_file())

    git(repo, env, 'prune', '--expire=now')
    print('after prune loose removed:', not loose.exists(), 'cat-file rc:', git(repo, env, 'cat-file', '-t', sha)[0])

    (repo / 'b.txt').write_text('temp\n', encoding='utf-8')
    git(repo, env, 'add', 'b.txt')
    git(repo, env, 'commit', '-qm', 'temp commit')
    c_tmp = git(repo, env, 'rev-parse', 'HEAD')[1]
    git(repo, env, 'reset', '-q', '--hard', 'HEAD~1')
    git(repo, env, 'prune', '--expire=now')
    print('reflog protects reset commit:', git(repo, env, 'cat-file', '-t', c_tmp)[0] == 0)

    git(repo, env, 'reflog', 'expire', '--expire=now', '--all')
    git(repo, env, 'prune', '--expire=now')
    print('after reflog expire commit gone:', git(repo, env, 'cat-file', '-t', c_tmp)[0] != 0)
    print('HEAD commit still readable:', git(repo, env, 'cat-file', '-t', head_before)[1] == 'commit')
```

| 实测行为要点 | 作用说明 | 实测行为要点 |
|---|---|---|
| `git prune`（裸命令不带 expire） | 删除不可达松散对象，过期阈值按立即处理 | 在 Git 2.45.2 本机实测会直接删掉刚 `hash-object -w` 写入的未引用 blob，**没有默认 14 天保护** |
| `git prune -n` / `--dry-run` | 只列出将要删除的对象，不真正删文件 | 每行输出 `<40位sha> <类型>`；本机实测不加 `-v` 也会打印候选对象行 |
| `git prune -v --expire=now` | 立即清理过期不可达松散对象并打印明细 | stdout 逐行 `<sha> blob` 等，退出码 0，stderr 为空，对应磁盘松散文件消失 |
| `git count-objects -v` | 以 `key: value` 形式统计对象库占用与松散对象数 | `count` 是松散对象数；每写一个未引用 blob `count` 精确加 1；`in-pack` 是打包内对象数 |
| `git fsck --unreachable --no-reflogs` | 只按对象图可达性列出不可达对象（忽略 reflog） | `reset` 掉的提交默认 `fsck --unreachable` 不列出（reflog 还引用它），加 `--no-reflogs` 后才列出 |
| `git reflog expire --expire=now --all` | 立即过期全部 ref 的 reflog 旧条目 | 执行后再跑 `git prune --expire=now`，先前被 reflog 保住的孤儿提交才会真正被删 |
| `git hash-object --stdin`（不带 `-w`） | 只计算内容的 blob SHA-1 哈希而不写入对象库 | 计算出的 SHA 与加 `-w` 完全相同，但不会在 `.git/objects` 产生松散文件 |

## 实测场景：确认仓库里到底哪些对象会被回收，并安全区分 reset 孤儿与工作区文件

删对象库数据属于不可逆操作，正确姿势永远是先只读诊断再执行写操作。本文推荐的安全顺序是：第一步 `git count-objects -v` 记录当前松散对象基线；第二步用 `git fsck --unreachable`（带 reflog）和 `git fsck --unreachable --no-reflogs`（忽略 reflog）对比差异，搞清楚哪些对象只是被 reflog 引用着；第三步跑 `git prune -n --expire=now`（或 `-n -v`）预览候选清单；确认无误后再正式 `git prune --expire=now`。完整基础脚本 10 项断言还额外验证了一个极易混淆的边界：`git prune` 只清理 `.git/objects`，不会删除工作区的未跟踪文件（那是 `git clean` 的职责），以及 `hash-object` 不带 `-w` 只算哈希不落盘。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
import tempfile
from pathlib import Path


def git(repo, env, args, input_text=None):
    r = subprocess.run(['git', *args], cwd=str(repo), env=env, input=input_text, text=True, capture_output=True, timeout=30)
    return r.returncode, r.stdout, r.stderr


def parse_kv(out):
    d = {}
    for ln in out.splitlines():
        if ': ' in ln:
            k, v = ln.split(': ', 1)
            d[k] = v
    return d


def count_loose(repo, env):
    return int(parse_kv(git(repo, env, ['count-objects', '-v'])[1])['count'])


def loose_path(repo, sha):
    return Path(repo) / '.git' / 'objects' / sha[:2] / sha[2:]


def hash_w(repo, env, text_str):
    return git(repo, env, ['hash-object', '-w', '--stdin'], input_text=text_str)[1].strip()


def make_repo():
    td = tempfile.TemporaryDirectory(dir='D:/tmp')
    repo = Path(td.name) / 'repo'
    repo.mkdir()
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(Path(td.name) / 'g.ini'), 'GIT_PAGER': 'cat', 'LC_ALL': 'C'}
    git(repo, env, ['init', '-q', '-b', 'main'])
    git(repo, env, ['config', 'user.name', 'Tester'])
    git(repo, env, ['config', 'user.email', 'test@example.com'])
    (repo / 'keep.txt').write_bytes(b'kept base content\n')
    git(repo, env, ['add', 'keep.txt'])
    git(repo, env, ['commit', '-qm', 'base commit'])
    return td, repo, env


def main():
    checks = {}

    td, repo, env = make_repo()
    try:
        d0 = parse_kv(git(repo, env, ['count-objects', '-v'])[1])
        keys_needed = ['count', 'size', 'in-pack', 'packs', 'size-pack', 'prune-packable', 'garbage']
        has_keys = all(k in d0 for k in keys_needed)
        c0 = count_loose(repo, env)
        b1 = hash_w(repo, env, 'loose object one\n')
        c1 = count_loose(repo, env)
        b2 = hash_w(repo, env, 'loose object two\n')
        c2 = count_loose(repo, env)
        checks['count_objects_v_fields_and_loose_count_increments_per_written_blob_bool'] = (
            has_keys and c1 == c0 + 1 and c2 == c1 + 1 and b1 != b2
        )

        checks['fsck_unreachable_no_reflogs_lists_loose_blob_and_disk_file_exists_bool'] = (
            loose_path(repo, b1).is_file() and b1 in git(repo, env, ['fsck', '--unreachable', '--no-reflogs'])[1]
        )

        rc_dry, out_dry, err_dry = git(repo, env, ['prune', '-n', '--expire=now'])
        dry_line_match = any(line.split()[0] == b1 for line in out_dry.splitlines() if line.strip())
        checks['prune_dry_run_n_lists_candidate_lines_without_deleting_files_bool'] = (
            rc_dry == 0 and dry_line_match and loose_path(repo, b1).is_file() and loose_path(repo, b2).is_file()
        )

        base_count = c0
        git(repo, env, ['prune', '--expire=now'])
        rc_cat1 = git(repo, env, ['cat-file', '-t', b1])[0]
        rc_cat2 = git(repo, env, ['cat-file', '-t', b2])[0]
        c_after = count_loose(repo, env)
        checks['prune_expire_now_removes_unreachable_loose_objects_and_count_returns_baseline_bool'] = (
            not loose_path(repo, b1).exists() and not loose_path(repo, b2).exists()
            and rc_cat1 != 0 and rc_cat2 != 0 and c_after == base_count
        )
    finally:
        td.cleanup()

    # Plain git prune without --expire removes fresh unreachable object on this Git build
    td, repo, env = make_repo()
    try:
        bf = hash_w(repo, env, 'fresh unreachable for plain prune test\n')
        p_fresh = loose_path(repo, bf)
        existed_before = p_fresh.is_file()
        rc_plain, _, _ = git(repo, env, ['prune'])
        checks['plain_git_prune_without_expire_removes_fresh_unreachable_loose_object_bool'] = (
            existed_before and rc_plain == 0 and not p_fresh.exists()
        )

        # Branch-reachable commit survives prune
        head_sha = git(repo, env, ['rev-parse', 'HEAD'])[1].strip()
        git(repo, env, ['prune', '--expire=now'])
        checks['branch_reachable_head_commit_and_tree_survive_expire_now_prune_bool'] = (
            git(repo, env, ['cat-file', '-t', head_sha])[0] == 0 and git(repo, env, ['cat-file', '-t', head_sha])[1].strip() == 'commit'
        )
    finally:
        td.cleanup()

    # Reflog protection
    td, repo, env = make_repo()
    try:
        (repo / 'temp.txt').write_bytes(b'temporary reflog content\n')
        git(repo, env, ['add', 'temp.txt'])
        git(repo, env, ['commit', '-qm', 'temp commit to reset away'])
        c_tmp = git(repo, env, ['rev-parse', 'HEAD'])[1].strip()
        git(repo, env, ['reset', '-q', '--hard', 'HEAD~1'])

        fs_default = git(repo, env, ['fsck', '--unreachable'])[1]
        fs_noreflog = git(repo, env, ['fsck', '--unreachable', '--no-reflogs'])[1]
        checks['reset_commit_hidden_from_default_fsck_but_listed_with_no_reflogs_flag_bool'] = (
            c_tmp not in fs_default and c_tmp in fs_noreflog
        )

        git(repo, env, ['prune', '--expire=now'])
        still_alive = git(repo, env, ['cat-file', '-t', c_tmp])[0] == 0
        checks['reflog_keeps_reset_commit_reachable_and_unpruned_bool'] = still_alive

        git(repo, env, ['reflog', 'expire', '--expire=now', '--all'])
        git(repo, env, ['prune', '--expire=now'])
        gone_now = git(repo, env, ['cat-file', '-t', c_tmp])[0] != 0
        checks['after_reflog_expire_and_prune_reset_commit_is_collected_bool'] = gone_now
    finally:
        td.cleanup()

    # hash-object without -w computes same SHA without writing loose object file
    td, repo, env = make_repo()
    try:
        payload = 'content addressing check payload\n'
        sha_no_w = git(repo, env, ['hash-object', '--stdin'], input_text=payload)[1].strip()
        no_file_after_calc_only = not loose_path(repo, sha_no_w).exists()
        sha_w = git(repo, env, ['hash-object', '-w', '--stdin'], input_text=payload)[1].strip()
        exists_after_w = loose_path(repo, sha_w).is_file()
        git(repo, env, ['prune', '--expire=now'])
        checks['hash_object_without_w_computes_sha_without_storing_and_prune_removes_unreferenced_file_bool'] = (
            no_file_after_calc_only and sha_no_w == sha_w and exists_after_w and not loose_path(repo, sha_w).exists()
        )
    finally:
        td.cleanup()

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
count_objects_v_fields_and_loose_count_increments_per_written_blob_bool=true
fsck_unreachable_no_reflogs_lists_loose_blob_and_disk_file_exists_bool=true
prune_dry_run_n_lists_candidate_lines_without_deleting_files_bool=true
prune_expire_now_removes_unreachable_loose_objects_and_count_returns_baseline_bool=true
plain_git_prune_without_expire_removes_fresh_unreachable_loose_object_bool=true
branch_reachable_head_commit_and_tree_survive_expire_now_prune_bool=true
reset_commit_hidden_from_default_fsck_but_listed_with_no_reflogs_flag_bool=true
reflog_keeps_reset_commit_reachable_and_unpruned_bool=true
after_reflog_expire_and_prune_reset_commit_is_collected_bool=true
hash_object_without_w_computes_sha_without_storing_and_prune_removes_unreferenced_file_bool=true
```

![git prune 不可达对象清理实测：不带 expire 立即删新对象、reflog 保护条件与 dry-run 预检流程 终端实测输出截图](/images/git-prune-unreachable-objects-output.png)

前四行展示从计数、发现、预检到清理的主链路：`count_objects_v_fields_and_loose_count_increments_per_written_blob_bool=true` 确认 `count-objects -v` 包含 `count`、`size`、`in-pack`、`packs`、`size-pack`、`prune-packable`、`garbage` 等标准字段，且每写一个未引用松散 blob `count` 精确 +1。`fsck_unreachable_no_reflogs_lists_loose_blob_and_disk_file_exists_bool=true` 把对象 SHA 与磁盘路径 `.git/objects/<前2位>/<后38位>` 对应起来。`prune_dry_run_n_lists_candidate_lines_without_deleting_files_bool=true` 说明 `-n` 预检返回码为 0 且磁盘文件原封不动；`prune_expire_now_removes_unreachable_loose_objects_and_count_returns_baseline_bool=true` 则确认正式清理后 `cat-file -t` 返回非零（对象不存在）、松散文件消失、`count` 回落到初始基线。

第 5~6 行是本次实测最需要划重点的安全提醒：`plain_git_prune_without_expire_removes_fresh_unreachable_loose_object_bool=true` 实测**裸 `git prune`（不带 `--expire`）在 Git 2.45.2 上直接删掉了刚创建的不可达松散对象**！不要拿 `git gc` 的 `gc.pruneExpire` 默认值去推断 `prune` 子命令的行为。与此同时，`branch_reachable_head_commit_and_tree_survive_expire_now_prune_bool=true` 确认分支可达的 `HEAD` 提交完全不受影响。

第 7~10 行拆解 reflog 保护机制：`reset_commit_hidden_from_default_fsck_but_listed_with_no_reflogs_flag_bool=true` 解释了为什么有时 `git fsck --unreachable` 看不到你刚 `reset --hard` 丢掉的提交——因为默认 `fsck` 把 reflog 也算作引用源。而 `reflog_keeps_reset_commit_reachable_and_unpruned_bool=true` 进一步证明：即使加了 `--expire=now` 跑 `git prune`，只要 reflog 还引用着这个提交，它依然不会被删！只有执行 `git reflog expire --expire=now --all` 清空 reflog 引用后再 `prune`，`after_reflog_expire_and_prune_reset_commit_is_collected_bool=true` 才观察到对象真正消失。最后的 `hash_object_without_w_computes_sha_without_storing_and_prune_removes_unreferenced_file_bool=true` 则区分了「算哈希」和「落盘写对象」。

## 常见报错与排查对照

使用 `git prune` 或排查对象丢失时，下面六类误区与现象最值得对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 刚 `hash-object -w` 写入准备做实验的未引用对象，跑了一下 `git prune` 就不见了 | 裸 `git prune` 不带 `--expire` 会立即清理新产生的不可达松散对象 | 实验脚本里给临时对象加 `--expire=now` 意识不到宽限期；若只想预览永远先加 `-n` |
| 明明执行了 `git prune --expire=now`，`git cat-file` 仍然能读到 `reset` 前的旧提交 | 分支的 reflog 仍保留该提交引用，prune 视其为可达 | 这是预期保护行为；确认不再需要找回后执行 `git reflog expire --expire=now` 再 prune |
| 用 `git prune` 想清理工作区里的临时编译产物和未跟踪目录，结果文件一个没少 | `git prune` 只处理 `.git/objects` 对象库，从不触碰工作区未跟踪文件 | 清理工作区未跟踪文件用 `git clean -nd` 预览后再 `git clean -fd`；清理对象库用 `prune` 或 `gc` |
| 跑 `git fsck --unreachable` 没看到孤儿提交，就以为它已经不在 `.git/objects` 里 | 默认 `fsck` 会把 reflog 条目视为可达引用 | 排查真实无引用对象时加 `--no-reflogs`（如 `git fsck --unreachable --no-reflogs`） |
| 把 `git prune` 输出整行字符串直接当成 SHA 传给 `git cat-file`，报非法对象名 | `prune -v` 或 `-n` 的输出行格式是 `<40位sha> <type>` 两段，中间有空格 | 按空白拆分取第一段 `line.split()[0]` 作为 SHA，第二段是对象类型（如 `blob`） |
| 想先算一段内容的 Git blob 哈希看看和某个对象是否一致，结果仓库里多了一个松散对象 | 给 `git hash-object` 多传了 `-w` 参数，它不仅算哈希还会写入 `.git/objects` | 纯计算哈希用 `git hash-object --stdin`（去掉 `-w`），避免制造新的不可达松散对象 |

## 进阶验证：长选项等价性、单分支 reflog 过期、commit-tree 孤儿与 gc 组合

进阶脚本继续深挖 8 个实战细节：`--dry-run` 长选项与 `-n` 的异同、正式 `-v` 输出逐字段解析、`prune` 与工作区未跟踪文件的隔离、`commit-tree` 造出的无引用提交生命周期、只对单个分支执行 `reflog expire` 是否影响其他分支保护、`repack` 打包后配合 `gc --prune=now` 的清尾效果，以及 `--exclude-promisor-objects` 在普通本地仓库上的兼容性。

```python
import os
import subprocess
import tempfile
from pathlib import Path


def git(repo, env, args, input_text=None):
    r = subprocess.run(
        ['git', *args],
        cwd=str(repo),
        env=env,
        input=input_text,
        text=True,
        capture_output=True,
        timeout=30,
    )
    return r.returncode, r.stdout, r.stderr


def loose_file(repo, sha):
    return Path(repo) / '.git' / 'objects' / sha[:2] / sha[2:]


def count_v(repo, env):
    out = git(repo, env, ['count-objects', '-v'])[1]
    return {ln.split(': ', 1)[0]: ln.split(': ', 1)[1] for ln in out.splitlines() if ': ' in ln}


def make_repo(tmp):
    repo = Path(tmp) / 'repo'
    repo.mkdir()
    env = {
        **os.environ,
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': str(Path(tmp) / 'empty_gitconfig'),
        'GIT_PAGER': 'cat',
        'LC_ALL': 'C',
    }
    git(repo, env, ['init', '-q', '-b', 'main'])
    git(repo, env, ['config', 'user.name', 'Adv Tester'])
    git(repo, env, ['config', 'user.email', 'adv@example.com'])
    (repo / 'tracked.txt').write_text('tracked baseline\n', encoding='utf-8')
    git(repo, env, ['add', 'tracked.txt'])
    git(repo, env, ['commit', '-qm', 'baseline'])
    return repo, env


def main():
    checks = {}

    with tempfile.TemporaryDirectory() as tmp:
        repo, env = make_repo(tmp)
        b1 = git(repo, env, ['hash-object', '-w', '--stdin'], input_text='adv dry run a\n')[1].strip()
        b2 = git(repo, env, ['hash-object', '-w', '--stdin'], input_text='adv dry run b\n')[1].strip()
        _, out_n, _ = git(repo, env, ['prune', '-n', '--expire=now'])
        _, out_nv, _ = git(repo, env, ['prune', '-n', '-v', '--expire=now'])
        checks['prune_dry_run_with_and_without_v_produce_identical_candidate_stdout_bool'] = (
            out_n == out_nv and out_n != ''
        )

        lines = [ln for ln in out_nv.splitlines() if ln.strip()]
        parsed_ok = all(len(ln.split()) == 2 and len(ln.split()[0]) == 40 for ln in lines)
        by_sha = {ln.split()[0]: ln.split()[1] for ln in lines}
        rc_v, out_v, err_v = git(repo, env, ['prune', '-v', '--expire=now'])
        v_lines = [ln.split() for ln in out_v.splitlines() if ln.strip()]
        v_shas = {p[0] for p in v_lines if len(p) == 2}
        checks['prune_verbose_output_lines_are_sha_and_type_pairs_and_match_dry_run_set_bool'] = (
            parsed_ok and by_sha.get(b1) == 'blob' and by_sha.get(b2) == 'blob'
            and rc_v == 0 and err_v == '' and {b1, b2}.issubset(v_shas)
            and all(p[1] == 'blob' for p in v_lines if p[0] in (b1, b2))
            and not loose_file(repo, b1).exists() and not loose_file(repo, b2).exists()
        )

    with tempfile.TemporaryDirectory() as tmp:
        repo, env = make_repo(tmp)
        untracked = repo / 'untracked_work.txt'
        untracked.write_bytes(b'do not delete my work file\n')
        git(repo, env, ['hash-object', '-w', '--stdin'], input_text='unreachable object separate from worktree\n')
        rc_prune, _, _ = git(repo, env, ['prune', '--expire=now'])
        work_intact = untracked.is_file() and untracked.read_bytes() == b'do not delete my work file\n'
        checks['prune_only_touches_git_objects_and_never_deletes_untracked_worktree_files_bool'] = (
            rc_prune == 0 and work_intact
        )

    with tempfile.TemporaryDirectory() as tmp:
        repo, env = make_repo(tmp)
        # Create an orphan commit object via commit-tree without pointing any branch at it
        tree_sha = git(repo, env, ['write-tree'])[1].strip()
        orphan_commit = git(repo, env, ['commit-tree', tree_sha], input_text='orphan tree commit message\n')[1].strip()
        fs_nr = git(repo, env, ['fsck', '--unreachable', '--no-reflogs'])[1]
        listed_unreachable = orphan_commit in fs_nr
        # Reachable base commit not listed
        head_sha = git(repo, env, ['rev-parse', 'HEAD'])[1].strip()
        head_not_listed = head_sha not in fs_nr
        git(repo, env, ['prune', '--expire=now'])
        orphan_gone = git(repo, env, ['cat-file', '-t', orphan_commit])[0] != 0
        head_alive = git(repo, env, ['cat-file', '-t', head_sha])[0] == 0
        checks['commit_tree_orphan_commit_unreachable_listed_and_pruned_while_head_survives_bool'] = (
            listed_unreachable and head_not_listed and orphan_gone and head_alive
        )

    with tempfile.TemporaryDirectory() as tmp:
        repo, env = make_repo(tmp)
        # Reflog expire on non-existent / specific ref pattern: use main vs all with side branch
        (repo / 'b.txt').write_text('branch file\n', encoding='utf-8')
        git(repo, env, ['add', 'b.txt'])
        git(repo, env, ['commit', '-qm', 'commit on main'])
        c_main = git(repo, env, ['rev-parse', 'HEAD'])[1].strip()
        git(repo, env, ['checkout', '-q', '-b', 'side'])
        git(repo, env, ['reset', '-q', '--hard', 'HEAD~1'])
        # Create unreachable commit reachable from main reflog of HEAD? Simpler: commit on main then reset on main
        git(repo, env, ['checkout', '-q', 'main'])
        (repo / 'c.txt').write_text('c\n', encoding='utf-8')
        git(repo, env, ['add', 'c.txt'])
        git(repo, env, ['commit', '-qm', 'doomed on main'])
        c_doomed = git(repo, env, ['rev-parse', 'HEAD'])[1].strip()
        git(repo, env, ['reset', '-q', '--hard', 'HEAD~1'])
        # Expire only refs/heads/side reflog: main reflog still references c_doomed
        git(repo, env, ['reflog', 'expire', '--expire=now', 'refs/heads/side'])
        git(repo, env, ['prune', '--expire=now'])
        still_kept = git(repo, env, ['cat-file', '-t', c_doomed])[0] == 0
        # Now expire all and prune: gone
        git(repo, env, ['reflog', 'expire', '--expire=now', '--all'])
        git(repo, env, ['prune', '--expire=now'])
        now_gone = git(repo, env, ['cat-file', '-t', c_doomed])[0] != 0
        checks['reflog_expire_single_ref_leaves_other_branch_reflog_protection_intact_bool'] = (
            c_main != c_doomed and still_kept and now_gone
        )

    with tempfile.TemporaryDirectory() as tmp:
        repo, env = make_repo(tmp)
        git(repo, env, ['hash-object', '-w', '--stdin'], input_text='packed and pruned unreachable blob\n')
        c_loose = int(count_v(repo, env)['count'])
        git(repo, env, ['repack', '-a', '-d'])
        st_packed = count_v(repo, env)
        # gc --prune=now removes unreachable packed objects and updates loose count
        git(repo, env, ['gc', '--prune=now', '--quiet'])
        st_after_gc = count_v(repo, env)
        fs_after = git(repo, env, ['fsck', '--unreachable', '--no-reflogs'])[1].strip()
        checks['gc_prune_now_leaves_zero_unreachable_objects_in_fsck_and_clean_count_objects_bool'] = (
            c_loose >= 1 and int(st_after_gc['count']) == 0 and fs_after == ''
            and int(st_packed['in-pack']) > 0 and int(st_after_gc['prune-packable']) == 0
        )

    with tempfile.TemporaryDirectory() as tmp:
        repo, env = make_repo(tmp)
        b_ex = git(repo, env, ['hash-object', '-w', '--stdin'], input_text='exclude promisor option probe\n')[1].strip()
        rc_ex, out_ex, err_ex = git(repo, env, ['prune', '-n', '--expire=now', '--exclude-promisor-objects'])
        checks['exclude_promisor_objects_flag_accepted_on_local_repo_dry_run_lists_local_unreachable_bool'] = (
            rc_ex == 0 and b_ex in out_ex and err_ex == ''
        )

    with tempfile.TemporaryDirectory() as tmp:
        repo, env = make_repo(tmp)
        c_base = int(count_v(repo, env)['count'])
        for i in range(4):
            git(repo, env, ['hash-object', '-w', '--stdin'], input_text=f'unreferenced batch blob {i}\n')
        c_before = int(count_v(repo, env)['count'])
        out_dry_only = git(repo, env, ['prune', '--dry-run', '--verbose', '--expire=now'])[1]
        c_after_dry = int(count_v(repo, env)['count'])
        git(repo, env, ['prune', '--expire=now'])
        c_after_real = int(count_v(repo, env)['count'])
        checks['long_option_dry_run_keeps_loose_count_unchanged_and_real_prune_removes_only_unreachable_bool'] = (
            c_before == c_base + 4 and c_after_dry == c_before
            and len(out_dry_only.splitlines()) == 4 and c_after_real == c_base
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
prune_dry_run_with_and_without_v_produce_identical_candidate_stdout_bool=true
prune_verbose_output_lines_are_sha_and_type_pairs_and_match_dry_run_set_bool=true
prune_only_touches_git_objects_and_never_deletes_untracked_worktree_files_bool=true
commit_tree_orphan_commit_unreachable_listed_and_pruned_while_head_survives_bool=true
reflog_expire_single_ref_leaves_other_branch_reflog_protection_intact_bool=true
gc_prune_now_leaves_zero_unreachable_objects_in_fsck_and_clean_count_objects_bool=true
exclude_promisor_objects_flag_accepted_on_local_repo_dry_run_lists_local_unreachable_bool=true
long_option_dry_run_keeps_loose_count_unchanged_and_real_prune_removes_only_unreachable_bool=true
```

前三项验证预检与边界安全：`prune_dry_run_with_and_without_v_produce_identical_candidate_stdout_bool=true` 实测 `-n` 与 `-n -v` 在本机输出完全一致（候选列表本来就会逐行打印）。`prune_verbose_output_lines_are_sha_and_type_pairs_and_match_dry_run_set_bool`（即对应输出键 `prune_verbose_output_lines_are_sha_and_type_pairs_and_match_dry_run_set_bool=true`）把输出按空格拆成两段，确认第一段是 40 位 SHA、第二段是 `blob` 类型，且预检集合与正式 `-v` 删除集合一致、stderr 为空。`prune_only_touches_git_objects_and_never_deletes_untracked_worktree_files_bool=true` 则明确证明工作区未跟踪文件字节内容完全不变。

中间三项深入引用拓扑与 reflog 粒度：`commit_tree_orphan_commit_unreachable_listed_and_pruned_while_head_survives_bool=true` 用底层 `git commit-tree` 创建了一个没有任何分支或标签指向的孤儿提交——它立刻被 `fsck --unreachable --no-reflogs` 列出，并在 `prune --expire=now` 后被删掉，而 `HEAD` 提交安然无恙。`reflog_expire_single_ref_leaves_other_branch_reflog_protection_intact_bool=true` 验证了很有用的精细操作：`git reflog expire --expire=now refs/heads/side` 只过期指定 ref 的 reflog，**不会**破坏 `refs/heads/main` reflog 对另一个孤儿提交的保护；随后补跑 `--all` 才真正清掉。这说明想救某个分支误删的提交时，不要顺手 `--all` 清掉所有 reflog。

最后三项验证打包清理链路与选项兼容：`gc_prune_now_leaves_zero_unreachable_objects_in_fsck_and_clean_count_objects_bool=true` 显示先写不可达松散 blob、再 `repack -a -d` 打包后，执行 `git gc --prune=now --quiet` 能把不可达对象彻底清干净，使 `fsck --unreachable --no-reflogs` 输出为空、`count` 归零。`exclude_promisor_objects_flag_accepted_on_local_repo_dry_run_lists_local_unreachable_bool=true` 确认 `--exclude-promisor-objects` 参数在非部分克隆的普通本地仓库也是合法选项。最后一项长选项测试 `long_option_dry_run_keeps_loose_count_unchanged_and_real_prune_removes_only_unreachable_bool=true` 则记录了一个精确数字关系：基线有若干可达松散对象时，写入 4 个不可达 blob 后 `count` 精确加 4，`--dry-run --verbose` 输出恰好 4 行且 `count` 不变，正式 `--expire=now` 后 `count` 精确回落到原来的基线 `c_base`（而不是绝对 0，因为分支可达的松散对象仍在）——这正好说明**判断清理是否只删了不可达对象，应该比较基线差值而不是期望 `count` 归零**。

## 注意事项与适用边界

- 本文实测「裸 `git prune` 立即删除新不可达松散对象」基于本机 Git 2.45.2.windows.1；不要把它当成所有 Git 版本或所有 `gc` 路径的通用宽限期承诺，生产脚本显式写出 `--expire` 更安全。
- 如果删掉的提交仍在分支 reflog 中，`git prune --expire=now` 也不会删它；反过来一旦执行了 `reflog expire --all` 再 prune，找回窗口就基本关闭了，操作前务必确认不再需要旧提交。
- 并发执行 `git prune` 时若有另一个 Git 进程刚写入尚未被 ref 引用的临时对象（如正在 rebase、commit 的中途对象），可能被误删；繁忙仓库优先用 `git gc` 默认策略或避开业务高峰。
- 日常仓库自动维护优先用 `git gc`（它会打包可达对象并按 `gc.pruneExpire` 宽限期处理不可达对象），只有在明确要手动控制松散对象回收时才直接调 `git prune`。

