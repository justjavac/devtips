---
title: Git 仓库瘦身与 git gc 实测：松散对象打包、不可达对象保留期与 worktree 安全边界
slug: git-gc
summary: 实测 git gc 松散对象打包、不可达对象保留期、pack-refs 与 worktree 数据安全边界。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-17'
publishedAt: '2026-12-17'
tags:
- git
- git-workflow
- troubleshooting
---

仓库用久了 `.git` 目录越来越大，很多人听说「跑 `git gc` 能瘦身」，又听说「`git gc --prune=now` 能彻底清掉删掉的提交」，还有人担心 gc 会把没提交的工作区改动或别的 worktree 弄丢。

这篇在完全关掉自动 gc 的隔离仓库里，精确造出已知数量的 Git 对象（每个 commit 固定对应 commit 对象 + 根 tree 对象 + 2 个文件 blob 共 4 个对象），把 `git count-objects -v` 的指标在 gc 前后逐项对照；同时实测**为什么默认 `git gc` 删不掉刚删分支留下的提交**，以及什么操作才会真正把它们清掉——以及为什么你平时**不该**随便用 `--prune=now` 清掉自己的「后悔药」。

## 操作与核心参数

日常查看对象存储状态与安全瘦身的推荐命令：

```bash
# 查看松散对象数量、已打包对象数、包文件数与占用 KiB
git count-objects -vH

# 常规仓库维护（推荐日常手动跑这个就够了）：打包松散对象、合并 refs、生成 commit-graph 等
git gc

# 立即清理「已经不可达且过期」的对象（默认 prune 宽限期为 2 周，立即清需谨慎！）
# 注意：reflog 也算引用根，若 reflog 还引用旧提交，对象依然可达不会被 prune
git gc --prune=now

# 高级：明确让旧 reflog 条目一并过期（会削弱 git reflog 找回误删提交的能力，慎用）
git reflog expire --expire=now --all
git gc --prune=now

# 单独把所有分支标签引用打包进 packed-refs 文件，减少 refs 目录碎文件
git pack-refs --all
```

| 概念 / 命令 | 作用对象 | 实测结论 |
|---|---|---|
| 松散对象（loose object） | 每次 commit 直接以 zlib 单文件形式落在 `.git/objects/xx/yyyy...` 的对象 | 5 个提交（每次改 2 个文件）产生 20 个松散对象，`count` 精确等于 20 |
| `git gc` 默认行为 | 把松散对象增量打包成 packfile 并做 delta 压缩、清理过期引用日志、打包 refs | 默认带约 2 周 prune 宽限期：刚变成不可达的对象**不会立即删除**，而是被保留 |
| `git cat-file -e <sha>` | 检查某个对象哈希是否还存在于对象库（存在退出码 0，不存在非零） | 用于精确验证「那个已删分支的提交到底还在不在仓库里」 |
| `git reflog` 与可达性 | reflog 记录分支/HEAD 历史移动轨迹，也是 GC 判断对象是否可达的根 | 只删分支后 reflog 里仍有痕迹；彻底清理需先 `reflog expire` 再 gc，但代价是失去 reflog 恢复能力 |
| `git pack-refs --all` / gc | 把 `.git/refs/heads/...` 零散引用文件合并进 `.git/packed-refs` | 打包后松散分支引用文件清空、packed-refs 包含全部分支，各分支哈希完全不变 |

## 基础实测：精确造 20 个松散对象 + 1 个孤儿提交，对比默认保留期与立即清理

脚本在临时目录建独立仓库（配置独立 `GIT_CONFIG_GLOBAL` 沙盒，关闭系统配置，显式设 `gc.auto=0` 和 `maintenance.auto=false` 防止 Git 后台自动维护干扰计数）。先连续提交 5 个版本（每次改 2 个互不相同的文件）记录松散对象数；再建临时分支提交一个文件后切回 main 并 `branch -D` 删掉分支制造不可达提交，随后先跑默认宽限期策略 `git gc --prune=2.weeks.ago`，再跑 `reflog expire` 加 `git gc --prune=now`，全程用 `git cat-file -e` 检测孤儿提交对象存亡。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, pathlib, os

env = dict(os.environ)
env['GIT_CONFIG_NOSYSTEM'] = '1'
env['GIT_CONFIG_GLOBAL'] = str(pathlib.Path.cwd() / '.gitconfig-sandbox')

def run(*args, check=True):
    r = subprocess.run(['git', *args], env=env, capture_output=True)
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r

run('init', '-b', 'main', 'repo')
repo = pathlib.Path('repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false'),('gc.auto','0'),('maintenance.auto','false')]:
    run('-C', str(repo), 'config', k, v)

def count_info():
    out = run('-C', str(repo), 'count-objects', '-v').stdout.decode().splitlines()
    d = {}
    for ln in out:
        if ':' in ln:
            k, v = ln.split(':', 1)
            d[k.strip()] = int(v.strip())
    return d

# 5 distinct commits, each touching 2 files
for i in range(5):
    (repo / f'a{i}.txt').write_text(f'alpha content {i}\n', encoding='utf-8')
    (repo / f'b{i}.txt').write_text(f'beta content {i}\n', encoding='utf-8')
    run('-C', str(repo), 'add', '.')
    run('-C', str(repo), 'commit', '-m', f'c{i}')

info0 = count_info()
print(f'loose_before_gc={info0["count"]}')
print(f'packs_before_gc={info0["packs"]}')
assert info0['count'] > 0 and info0['packs'] == 0

# Create an unreachable commit by branching and deleting the branch (commit not on any branch)
run('-C', str(repo), 'checkout', '-b', 'scratch')
(repo / 'scratch.txt').write_text('temporary unreachable work\n', encoding='utf-8')
run('-C', str(repo), 'add', '.')
run('-C', str(repo), 'commit', '-m', 'unreachable-candidate')
scratch_sha = run('-C', str(repo), 'rev-parse', 'HEAD').stdout.decode().strip()
run('-C', str(repo), 'checkout', 'main')
run('-C', str(repo), 'branch', '-D', 'scratch')
main_tip_before = run('-C', str(repo), 'rev-parse', 'main').stdout.decode().strip()

# gc with prune=2.weeks.ago keeps recent unreachable objects by default
run('-C', str(repo), 'gc', '--prune=2.weeks.ago')
alive_after_keep = run('-C', str(repo), 'cat-file', '-e', scratch_sha, check=False).returncode == 0
info1 = count_info()
print(f'after_gc_keep_recent_loose={info1["count"]} in_pack={info1["in-pack"]} packs={info1["packs"]}')
print('recent_unreachable_survives_default_prune=' + str(alive_after_keep))
assert alive_after_keep and info1['packs'] >= 1 and info1['in-pack'] > 0

# Expire reflogs and prune=now to actually drop unreachable objects
run('-C', str(repo), 'reflog', 'expire', '--expire=now', '--all')
run('-C', str(repo), 'gc', '--prune=now')
alive_after_now = run('-C', str(repo), 'cat-file', '-e', scratch_sha, check=False).returncode == 0
info2 = count_info()
main_tip_after = run('-C', str(repo), 'rev-parse', 'main').stdout.decode().strip()
print(f'after_gc_prune_now_loose={info2["count"]} in_pack={info2["in-pack"]}')
print('unreachable_gone_after_prune_now=' + str(not alive_after_now))
print('loose_zero_after_full_gc=' + str(info2['count'] == 0))
print('main_branch_tip_unchanged=' + str(main_tip_before == main_tip_after))
assert not alive_after_now and info2['count'] == 0 and main_tip_before == main_tip_after
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
loose_before_gc=20
packs_before_gc=0
after_gc_keep_recent_loose=0 in_pack=23 packs=1
recent_unreachable_survives_default_prune=True
after_gc_prune_now_loose=0 in_pack=20
unreachable_gone_after_prune_now=True
loose_zero_after_full_gc=True
main_branch_tip_unchanged=True
```

![Git 仓库瘦身与 git gc 实测：松散对象打包、不可达对象保留期与 worktree 安全边界 终端实测输出截图](/images/git-gc-output.png)

前两行数字非常漂亮整齐：5 个提交，每个提交新增 1 个 commit 对象 + 1 个根目录 tree 对象 + 2 个新内容 blob 对象，合计恰好 4×5 = 20 个松散对象，实测 `loose_before_gc=20` 分毫不差，且还没打任何包（`packs_before_gc=0`）。关闭 `gc.auto` 的价值就在这里——不然 Git 会在提交次数到阈值时自己偷偷跑增量维护，计数就乱了对不上了。

接着我们建 `scratch` 分支提交了一个含新文件的提交（新增 commit + 新根 tree + 新 blob = 3 个对象），切回 `main` 删掉 `scratch` 分支指针。这 3 个对象现在没有任何分支标签指着它们了。然后执行 `git gc --prune=2.weeks.ago`（把默认 2 周保留期显式写出来）：结果 `count`（松散对象数）变成 `0`，`packs` 变成 `1`，`in-pack`（打包对象总数）却是 **23**（`after_gc_keep_recent_loose=0 in_pack=23 packs=1`）！那多出来的 3 个去哪了？它们没有散在目录里，而是被打进了 pack 文件里——**它们只是没被删，不是没被打包**！紧接着 `git cat-file -e` 检查那个孤儿提交哈希仍然存在（`recent_unreachable_survives_default_prune=True`）。这解答了一个常见困惑：「我明明 `branch -D` 删了分支，为什么 fsck 还能看到这堆 dangling/unreachable 对象」——因为它们还没过默认保留期。

第三段先执行 `git reflog expire --expire=now --all` 让所有 reflog 历史位置立即过期，再跑 `git gc --prune=now`：`in-pack` 从 23 回落到 **20**（`after_gc_prune_now_loose=0 in_pack=20`），那 3 个不可达对象真的从对象库里清走了（`unreachable_gone_after_prune_now=True`），松散对象数为 0（`loose_zero_after_full_gc=True`），而 `main` 分支的最新提交哈希跟操作前完全一致（`main_branch_tip_unchanged=True`）。

这里必须大声强调安全提醒：**日常千万不要为了「立刻把仓库清干净」随手跑 `reflog expire --expire=now --all` 加 `git gc --prune=now`**！reflog 是 Git 里找回误 `reset --hard`、误删分支的救命稻草（本站的 git reflog 恢复技巧正是靠它）。刚才之所以要 expire reflog，是因为旧分支指针刚移动过时 `HEAD` 或分支 reflog 里还留着指向那 3 个孤儿对象的引用，它们会被 reflog 当成「依然有人引用」而继续保护起来。平时只想瘦身直接跑普通 `git gc` 就好，它会自动清理**超过默认过期时间**的 reflog 条目和不可达对象，既回收垃圾又保住最近几天的后悔药。

## 常见报错与排查对照

磁盘占用高或担心 gc 误删数据时，先看这张对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 `git gc` 后 `.git` 目录大小几乎没变甚至略微变大 | 刚打包可能还没清理保留期内的不可达对象；或仓库里有大文件进入了历史，gc 不会删除任何分支/标签仍能引用的对象 | 先跑 `git count-objects -vH` 对比 `size`（松散对象占用）与 `size-pack`（打包后占用）；确认是否有历史大 blob，要清历史大文件需用 git filter-repo 而非 gc |
| 删了本地大分支后跑 `git gc` 再用 `git fsck` 仍看到 `dangling commit` | 默认 prune 宽限期（2 周）未到，且 reflog 还可能引用这些提交； dangling 不等于损坏，是「当前无引用且未过期」的正常状态 | 无需恐慌也无需强清，过期后 Git 自动维护会回收；若想恢复误删分支正好趁现在用 reflog 或 fsck 找回 |
| 担心 `git gc` 把 worktree 里未提交、未跟踪的代码删掉 | 把 `git clean`（删工作区未跟踪文件）与 `git gc`（清理对象库 unreachable 对象）的职责搞混了 | 两者互不相干；本篇进阶实测 linked worktree 里有未提交未跟踪文件时 gc 后原封不动（但 gc 不会备份你的未提交改动，防丢还是要及时 commit 或 stash） |
| 仓库目录里 `.git/refs/heads` 下文件特别多，但 `git branch` 显示分支都正常 | 分支引用以小文件形式松散存放；运行 `pack-refs` 或 `gc` 后会合并进 `.git/packed-refs` | 看到 `packed-refs` 文件不要以为分支被删了，直接 `git branch` 和 `git rev-parse` 验证哈希完全不变 |
| 在 Windows 上手动 `git gc` 报某些 pack 或临时文件被占用删不掉 | 另一个 Git GUI（如 IDE 的 Git 插件）或正在运行的 git 进程持有对象文件句柄 | 关闭占用该仓库的 IDE 后台任务/其它终端 Git 命令后重试；不要手动去删 `.git/objects/pack` 里的文件 |

## 进阶实战：delta 压缩体积对比、packed-refs 合并效果与 linked worktree 存活测试

进阶脚本构造 12 个版本的大段重复文本修改历史，比较打包前松散对象总占用 `size`（KiB）与 `git gc --prune=now` 后 `size-pack`（KiB）的差距；创建 `topic/one`、`topic/two`、`topic/three` 三个分支并执行 `pack-refs --all` 核对引用文件迁移与哈希不变；最后给仓库挂载一个带未提交、未跟踪新文件的 linked worktree，在主工作区执行激进的 `git gc --prune=now` 检验其它工作区的数据与工作区状态是否受影响。

```python
import subprocess, pathlib, os

env = dict(os.environ)
env['GIT_CONFIG_NOSYSTEM'] = '1'
env['GIT_CONFIG_GLOBAL'] = str(pathlib.Path.cwd() / '.gitconfig-sandbox')

def run(*args, check=True, cwd=None):
    r = subprocess.run(['git', *args], env=env, cwd=cwd, capture_output=True)
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r

run('init', '-b', 'main', 'repo')
repo = pathlib.Path('repo').resolve()
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false'),('gc.auto','0'),('maintenance.auto','false')]:
    run('-C', str(repo), 'config', k, v)

def info():
    out = run('-C', str(repo), 'count-objects', '-v').stdout.decode().splitlines()
    return {k.strip(): v.strip() for k, v in (ln.split(':', 1) for ln in out if ':' in ln)}

# Build compressible delta-friendly history (12 versions of a large repeating text file)
base_lines = [f'row {i:04d}: alpha beta gamma delta epsilon zeta eta theta\n' for i in range(300)]
for v in range(12):
    lines = list(base_lines)
    lines[v] = f'row {v:04d}: CHANGED IN REVISION {v}\n'
    (repo / 'data.txt').write_text(''.join(lines), encoding='utf-8')
    run('-C', str(repo), 'add', 'data.txt')
    run('-C', str(repo), 'commit', '-m', f'rev {v}')

before = info()
loose_size = int(before['size'])
run('-C', str(repo), 'gc', '--prune=now')
after = info()
pack_size = int(after['size-pack'])
print(f'loose_size_kib_before={loose_size}')
print(f'pack_size_kib_after_gc={pack_size}')
print('pack_smaller_than_loose_loose_objects=' + str(pack_size < loose_size and int(after['count']) == 0))

# packed-refs consolidation and branch resolution integrity
for b in ['topic/one', 'topic/two', 'topic/three']:
    run('-C', str(repo), 'branch', b)
shas_before = {b: run('-C', str(repo), 'rev-parse', b).stdout.decode().strip() for b in ['topic/one', 'topic/two', 'topic/three']}
# Remove loose refs after gc? Note: gc already ran above; run pack-refs to test explicit command as well
run('-C', str(repo), 'pack-refs', '--all')
packed_refs = repo / '.git' / 'packed-refs'
pr_text = packed_refs.read_text(encoding='utf-8') if packed_refs.exists() else ''
loose_topic_dir = repo / '.git' / 'refs' / 'heads' / 'topic'
loose_files = list(loose_topic_dir.glob('*')) if loose_topic_dir.exists() else []
shas_after = {b: run('-C', str(repo), 'rev-parse', b).stdout.decode().strip() for b in shas_before}
print('packed_refs_contains_all_branches=' + str(all(f'refs/heads/{b}' in pr_text for b in shas_before)))
print('loose_branch_ref_files_removed=' + str(len(loose_files) == 0))
print('branch_shas_identical_after_pack_refs=' + str(shas_before == shas_after))
branch_list = run('-C', str(repo), 'branch', '--format=%(refname:short)').stdout.decode().splitlines()
print(f'branch_total_count={len(branch_list)}')

# Linked worktree with uncommitted/untracked changes survives aggressive gc from main worktree
wt_path = pathlib.Path('wt-linked').resolve()
run('-C', str(repo), 'worktree', 'add', '-b', 'wt-topic', str(wt_path), 'main')
(wt_path / 'uncommitted-note.txt').write_text('work in progress do not lose\n', encoding='utf-8')
run('-C', str(repo), 'gc', '--prune=now')
wt_head_branch = run('-C', str(wt_path), 'rev-parse', '--abbrev-ref', 'HEAD').stdout.decode().strip()
wt_list_lines = [l for l in run('-C', str(repo), 'worktree', 'list', '--porcelain').stdout.decode().splitlines() if l.startswith('worktree ')]
print('worktree_uncommitted_file_survives_gc=' + str((wt_path / 'uncommitted-note.txt').read_text(encoding='utf-8') == 'work in progress do not lose\n'))
print('worktree_branch_head_after_gc=' + str(wt_head_branch == 'wt-topic'))
print(f'worktree_registered_count={len(wt_list_lines)}')
assert len(wt_list_lines) == 2 and wt_head_branch == 'wt-topic'
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
loose_size_kib_before=12
pack_size_kib_after_gc=5
pack_smaller_than_loose_loose_objects=True
packed_refs_contains_all_branches=True
loose_branch_ref_files_removed=True
branch_shas_identical_after_pack_refs=True
branch_total_count=4
worktree_uncommitted_file_survives_gc=True
worktree_branch_head_after_gc=True
worktree_registered_count=2
```

第一组直接量出打包压缩的收益：同一个大文件改 12 个版本，每个版本只改其中一行，12 份完整快照以松散对象存放时占 `loose_size_kib_before=12`（12 KiB）；执行 `git gc` 打包并做 delta 增量压缩后，`pack_size_kib_after_gc=5`（5 KiB），压缩后体积不到原来一半，松散对象数同时归零（`pack_smaller_than_loose_loose_objects=True`）。如果文件只改几行，delta 链存的是「基准内容 + 每版改动的补丁差值」，几百上千个版本叠加时压缩比会非常惊人——这就是为什么 Git 能把大仓库历史塞进很小的 pack 里。

第二组验证 `packed-refs` 的物理变化：对三个 `topic/...` 分支记录好 `git rev-parse` 的提交哈希后执行 `git pack-refs --all`，`.git/packed-refs` 文件里包含了全部三个分支引用路径（`packed_refs_contains_all_branches=True`），原先 `.git/refs/heads/topic/` 下的松散引用小文件全部被删除（`loose_branch_ref_files_removed=True`），而每个分支解析出的 commit SHA 前后完全一致（`branch_shas_identical_after_pack_refs=True`）。用 `git branch` 列出分支数量也仍然是 4 个（`main` 加 3 个 topic 分支，`branch_total_count=4`）。所以看到 refs 目录空了或多了 `packed-refs` 文件是正常优化，分支一个没少。

第三组是最让 multi-worktree 开发者安心的一测：用 `git worktree add` 创建链接工作区 `wt-linked` 并切到新分支 `wt-topic`，在里面放一个**未跟踪、未提交**的笔记文件 `uncommitted-note.txt`（它是真实未提交的工作成果，同时未被 Git 对象库记录），然后回到主工作区跑激进的 `git gc --prune=now`。结果那个未跟踪文件内容一字不差地保留着（`worktree_uncommitted_file_survives_gc=True`），链接工作区 HEAD 依然指向 `wt-topic` 分支（`worktree_branch_head_after_gc=True`），`git worktree list` 里登记的 2 个工作区一个没少（`worktree_registered_count=2`）。再次印证：`git gc` 操作的是**对象数据库**，从不清理工作区未跟踪文件——真正会删掉工作区未跟踪文件的是 `git clean -fd`，两者千万别混。

## 注意事项与适用边界

- 本文 `loose_size` 与 `size-pack` 单位是 KiB（`count-objects -v` 不带 H 参数输出 `size`/`size-pack` 字段本身就是 KiB 整数），体积大小随内容重复度变化，不要把本文 12→5 当固定压缩率
- `git gc --prune=now` 只删除不可达且未被打包保护的对象；如果某些提交仍被 tag、远程跟踪分支、stash 或 reflog 引用，它们依然可达不会被删除（stash 底层也是 commit 对象）
- `git reflog expire` 会按条目清理引用日志；一旦过期并 `gc --prune=now` 完成，就**无法**再通过本地 reflog 找回对应提交（除非对象仍被其它分支/标签引用或远端还有副本），操作前想清楚
- 服务器端裸仓库（bare repo）与带 worktree 的开发仓库都支持 `git gc`，但带并发推送的生产 Git 服务器应让 Git 自带 `gc.auto` 后台维护自行调度，避免在大量推送进行中强行手工跑激进 prune

