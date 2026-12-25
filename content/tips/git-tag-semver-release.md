---
title: git tag 版本排序与发布管理实测：字典序陷阱、--merged 筛选与远端标签同步
slug: git-tag-semver-release
summary: 实测 git tag 字典序与版本排序差异、merged 筛选与远端标签同步规则。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-07'
publishedAt: '2026-12-07'
tags:
- git
- git-tag
- release
- versioning
---

给仓库打发布标签看着只是 `git tag v1.2.0` 一行的事，真正到发版脚本、自动更新检测和回滚排障时，标签列表的排序、按分支筛选、日期排序和远端同步处处藏着反直觉的细节。本机实测最常见的一个误区就是：直接敲 `git tag` 看到的列表并不是按版本号排的，`v1.10.0` 会排在 `v1.2.0` 前面。

我们在隔离临时仓库里固定提交时间构造了 `v0.9.0`、`v1.2.0`、`v1.10.0`、`v1.2.1`、预发布标签 `v1.3.0-rc.1` 以及只在未合并功能分支上的 `v2.0.0`，并配了一个本地裸仓库模拟远端 `origin`，完整实测了以下关键行为：

- 默认按引用名字典序排序，纯数字位数增多后顺序直接错乱；
- `--sort=version:refname`、反向版本排序、按 `creatordate` 排时间顺序各自的规则（附注标签和轻量标签取的日期不一样）；
- `--merged` / `--no-merged` 在发版前检查「哪些标签已经合进主干、哪些还漏在分支上」的实战价值；
- 本地删标签、远端删标签、`--tags` 推送和 `--prune` 之间截然不同步的坑。

## 操作与核心参数

日常发版与自动化脚本中最常用、也最不容易踩坑的 `git tag` 组合命令：

```bash
# 1. 发版查看版本号倒序（千万不要直接用裸 git tag 判断最新版本）
git tag --sort=-version:refname | head -n 5

# 2. 发布前检查：main 分支已经包含哪些标签 / 还有哪些标签没合进 main
git tag --merged main --sort=-version:refname
git tag --no-merged main

# 3. 按创建时间排（附注标签取打标签时间，轻量标签取目标提交时间）
git tag --sort=creatordate --format='%(refname:short) %(creatordate:short)'

# 4. 查询最近可达的附注标签（默认 git describe 忽略轻量标签，加 --tags 才包含轻量）
git describe --tags --abbrev=0

# 5. 删除标签：本地与远端是两套引用，远端必须显式删除或 prune
git tag -d v1.2.3                          # 只删本地
git push origin --delete v1.2.3            # 显式删远端单个标签
git push origin --prune --tags             # 清理远端上本地已不存在的标签
```

| 参数 / 选项 | 作用与规则 | 本机实测结果 |
|---|---|---|
| 默认不加排序参数 | 按引用全名 refname 字典序升序排列，不按语义化版本比较 | 列表中 v1.10.0 排在 v1.2.0 之前 |
| `--sort=version:refname` | 按版本号字段数值比较升序；前面加 `-` 号变为倒序 | 升序 v1.2.1 在 v1.3.0-rc.1 之前、后者在 v1.10.0 之前 |
| `--merged <分支>` | 只列出已合并进指定分支可达历史的标签，搭配 `--sort` 很有用 | main 的 merged 列表排除了只在 topic 分支的 v2.0.0 |
| `--sort=creatordate` | 创建日期：附注标签取 tagger 时间，轻量标签取 commit 时间 | 早提交晚打标签的 v0.9.0 排在晚提交标签之后 |
| `--points-at <提交>` | 列出直接指向该提交（或被该提交解引用指向）的标签 | 在 M2 提交上查到附注标签 v1.10.0 |
| `describe` 不带 `--tags` | 默认只拿附注标签当基准查找最近标签；`--tags` 才认轻量标签 | HEAD 上有轻量 v1.3.0-rc.1，默认 describe 返回 v1.10.0 |

## 基础实测：6 个混合标签下的排序、筛选与远端删除

脚本在干净临时目录初始化 `main` 分支并固定每个提交的时间戳，依次创建附注标签和轻量标签，再切出独立 `topic` 分支打一个未合回 `main` 的 `v2.0.0` 标签。随后用 Python 调用 `git` 逐项收集裸排序、版本排序、合并筛选、创建日期排序、指向点查询与 `git describe` 的真实输出，最后推送到同目录下的裸仓库 `origin.git` 测试删除远端标签。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'tag_lab'
BASE.mkdir()

def git(*args, cwd=BASE, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(cwd), capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

env_dates = [
    '2026-11-01T10:00:00+08:00',
    '2026-11-02T10:00:00+08:00',
    '2026-11-03T10:00:00+08:00',
    '2026-11-20T10:00:00+08:00',
]

git('init', '-b', 'main')
hashes = {}
for i in range(4):
    (BASE / 'app.txt').write_text(f'version line {i + 1}\n', encoding='utf-8')
    git('add', 'app.txt')
    d = env_dates[i]
    subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', 'commit', '-m', f'commit M{i + 1}'],
        cwd=str(BASE), env={**os.environ, 'GIT_AUTHOR_DATE': d, 'GIT_COMMITTER_DATE': d},
        capture_output=True, text=True, encoding='utf-8', check=True,
    )
    hashes[f'M{i+1}'] = git('rev-parse', 'HEAD').stdout.strip()

def tag_annotated(name, target, msg, tdate):
    env = {**os.environ, 'GIT_COMMITTER_DATE': tdate}
    subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'tag.gpgsign=false', 'tag', '-a', name, '-m', msg, target],
        cwd=str(BASE), env=env, capture_output=True, text=True, encoding='utf-8', check=True,
    )

tag_annotated('v1.2.0', hashes['M1'], 'release 1.2.0\n\nbody details', '2026-11-01T11:00:00+08:00')
tag_annotated('v1.10.0', hashes['M2'], 'release 1.10.0', '2026-11-02T11:00:00+08:00')
git('tag', 'v1.2.1', hashes['M3'])
tag_annotated('v0.9.0', hashes['M1'], 'old backport tag made late', '2026-11-05T11:00:00+08:00')
tag_annotated('v2.0.0', 'main', 'rc on separate branch', '2026-11-03T11:00:00+08:00')

git('branch', 'feature', hashes['M3'])
git('checkout', '-b', 'topic')
(BASE / 'feat.txt').write_text('feature work\n', encoding='utf-8')
git('add', 'feat.txt')
d = '2026-11-04T10:00:00+08:00'
subprocess.run(
    ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
     '-c', 'commit.gpgsign=false', 'commit', '-m', 'feature commit F1'],
    cwd=str(BASE), env={**os.environ, 'GIT_AUTHOR_DATE': d, 'GIT_COMMITTER_DATE': d},
    capture_output=True, text=True, encoding='utf-8', check=True,
)
git('tag', '-d', 'v2.0.0')
git('tag', '-a', '-m', 'release 2.0.0 on feature branch', 'v2.0.0', 'HEAD')
# move tagger date for v2.0.0 is set via env? Recreate with fixed env for determinism:
git('tag', '-d', 'v2.0.0')
env = {**os.environ, 'GIT_COMMITTER_DATE': '2026-11-03T11:00:00+08:00'}
subprocess.run(
    ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
     '-c', 'tag.gpgsign=false', 'tag', '-a', 'v2.0.0', '-m', 'release 2.0.0 on feature branch'],
    cwd=str(BASE), env=env, capture_output=True, text=True, encoding='utf-8', check=True,
)
git('checkout', 'main')
# add lightweight tag on M4 (latest commit date 2026-11-20)
git('tag', 'v1.3.0-rc.1', hashes['M4'])

lines = []
def out(k, v):
    lines.append(f'{k}={v}')

default_tags = git('tag').stdout.split()
out('default_order_list', ','.join(default_tags))
out('default_v1_10_before_v1_2', str(default_tags.index('v1.10.0') < default_tags.index('v1.2.0')).lower())

v_sort = git('tag', '--sort=version:refname').stdout.split()
out('version_sort_asc', ','.join(v_sort))
out('version_sort_v1_2_before_v1_10', str(v_sort.index('v1.2.0') < v_sort.index('v1.10.0')).lower())

v_desc = git('tag', '--sort=-version:refname').stdout.split()
out('version_sort_desc_first', v_desc[0])

merged_desc = git('tag', '--merged', 'main', '--sort=-version:refname').stdout.split()
out('merged_main_desc_list', ','.join(merged_desc))
out('merged_main_excludes_v2', str('v2.0.0' not in merged_desc).lower())
out('merged_main_count', str(len(merged_desc)))

no_merged = git('tag', '--no-merged', 'main').stdout.split()
out('no_merged_main_list', ','.join(no_merged))

creator_asc = git('tag', '--sort=creatordate', '--format=%(refname:short)').stdout.split()
out('creatordate_asc_list', ','.join(creator_asc))

points_m2 = git('tag', '--points-at', hashes['M2']).stdout.split()
points_m4 = git('tag', '--points-at', hashes['M4']).stdout.split()
out('points_at_m2', ','.join(points_m2))
out('points_at_m4', ','.join(points_m4))

nearest = git('describe', '--tags', '--abbrev=0', 'main').stdout.strip()
out('describe_abbrev0_on_main', nearest)
desc_full = git('describe', '--tags', 'main').stdout.strip()
out('describe_full_value', desc_full)
desc_ann_only = git('describe', '--abbrev=0', 'main').stdout.strip()
out('describe_default_annotated_only_abbrev0', desc_ann_only)
out('describe_default_has_distance_suffix', str('-g' in desc_full).lower())

bare = Path.cwd() / 'origin.git'
git('init', '--bare', str(bare), cwd=Path.cwd())
git('remote', 'add', 'origin', str(bare))
git('push', 'origin', 'main', '--tags')
remote_before = git('--git-dir=' + str(bare), 'tag').stdout.split()
out('bare_remote_initial_tag_count', str(len(remote_before)))

git('tag', '-d', 'v1.3.0-rc.1')
git('push', 'origin', '--delete', 'v1.3.0-rc.1')
remote_after = git('--git-dir=' + str(bare), 'tag').stdout.split()
out('remote_after_explicit_delete_has_rc1', str('v1.3.0-rc.1' in remote_after).lower())
out('local_after_delete_has_v1_2_1', str('v1.2.1' in git('tag').stdout.split()).lower())

assert 'v1.10.0' in default_tags and 'v2.0.0' not in merged_desc
assert 'v1.3.0-rc.1' not in remote_after
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_order_list=v0.9.0,v1.10.0,v1.2.0,v1.2.1,v1.3.0-rc.1,v2.0.0
default_v1_10_before_v1_2=true
version_sort_asc=v0.9.0,v1.2.0,v1.2.1,v1.3.0-rc.1,v1.10.0,v2.0.0
version_sort_v1_2_before_v1_10=true
version_sort_desc_first=v2.0.0
merged_main_desc_list=v1.10.0,v1.3.0-rc.1,v1.2.1,v1.2.0,v0.9.0
merged_main_excludes_v2=true
merged_main_count=5
no_merged_main_list=v2.0.0
creatordate_asc_list=v1.2.0,v1.10.0,v1.2.1,v2.0.0,v0.9.0,v1.3.0-rc.1
points_at_m2=v1.10.0
points_at_m4=v1.3.0-rc.1
describe_abbrev0_on_main=v1.3.0-rc.1
describe_full_value=v1.3.0-rc.1
describe_default_annotated_only_abbrev0=v1.10.0
describe_default_has_distance_suffix=false
bare_remote_initial_tag_count=6
remote_after_explicit_delete_has_rc1=false
local_after_delete_has_v1_2_1=true
```

![git tag 版本排序与发布管理实测：字典序陷阱、--merged 筛选与远端标签同步 终端实测输出截图](/images/git-tag-semver-release-output.png)


第一行 `default_order_list=v0.9.0,v1.10.0,v1.2.0,v1.2.1,v1.3.0-rc.1,v2.0.0` 把字典序问题展示得清清楚楚：`1.10` 作为字符串比 `1.2` 小，所以 `v1.10.0` 排在了 `v1.2.0` 前面。如果你在自动发版脚本里用 `git tag | tail -n 1` 取「最新版本」，项目发展到 `1.10` 之后拿到的很可能是旧版本号！改成 `--sort=-version:refname` 后按版本字段数值排序，版本倒序首项变成真正的 `v2.0.0`；注意预发布标签 `v1.3.0-rc.1` 在版本升序里落在 `v1.2.1` 和 `v1.10.0` 之间，Git 的版本比较按点分段数值处理。

分支包含关系筛选在发布审计时非常实用。`merged_main_desc_list=v1.10.0,v1.3.0-rc.1,v1.2.1,v1.2.0,v0.9.0` 只包含从 `main` 当前 HEAD 可达提交上的标签，`v2.0.0` 虽然版本号最大，但因为它只打在独立 `topic` 分支的提交上、从未合并进 `main`，所以被排除在外，而 `--no-merged main` 恰好只捞出这一个漏网标签 `v2.0.0`。这可以用来核对「生产主干到底发过哪几个版本」。

`creatordate_asc_list=v1.2.0,v1.10.0,v1.2.1,v2.0.0,v0.9.0,v1.3.0-rc.1` 揭示了两种标签类型的时间来源不同：`v0.9.0` 打在最早 11-01 的 M1 提交上，但它是 11-05 才补打的附注标签，所以排在 11-03 的 `v2.0.0` 后面；而轻量标签 `v1.3.0-rc.1` 本身不存 tagger 时间，排序时回退使用目标提交 M4 的提交时间（11-20），因此垫底。

`git describe` 的两行对照尤其值得记住：HEAD 本身带着轻量标签 `v1.3.0-rc.1` 时，加 `--tags` 的 `git describe --tags --abbrev=0` 直接返回 `v1.3.0-rc.1`；不加 `--tags` 的默认 `git describe --abbrev=0` 忽略轻量标签，回头找到了更早的附注标签 `v1.10.0`（见 `describe_default_annotated_only_abbrev0=v1.10.0`）。如果你团队有人习惯打轻量标签发版，`git describe` 不加 `--tags` 就会算错版本基准。最后本地删除 `v1.3.0-rc.1` 并显式推送 `--delete` 后，远端裸仓库的标签列表里它也确实消失了，其余标签完好。


## 常见报错与排查对照

标签管理与发版脚本中高频出错的场景和对应处理办法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 git tag 列表末尾行获取最新发布版本，1.10 发出去却拿到旧版本 | 默认排序是字符串字典序而非版本号数值比较 | 改用 `git tag --sort=-version:refname` 倒序后取首行（如 Select-Object -First 1 或 head -n 1），或用 `git tag -l` 限定 v 开头模式 |
| `git describe` 算出来的基准版本比预期旧好几个版本 | 默认 `git describe` 只认附注标签，轻量标签被忽略 | 发版统一打附注标签（`git tag -a`），或在脚本里显式加 `git describe --tags` |
| 本地删了旧标签再 `git push --tags`，远端旧标签依然存在 | 普通 `--tags` 推送只增改、不删除远端多余引用 | 显式 `git push origin --delete <tag>` 或加 `--prune` 同步清理（进阶实测验证） |
| 补打历史版本的附注标签后按日期排序位置错乱 | 附注标签的 creatordate 是打标签那一刻的 taggerdate 而非提交时间 | 需要按代码时间排序用 commit 日期，或理解轻量/附注标签在 creatordate 上的差别 |
| 远端标签被打错的人移动过，本地 `git pull --tags` 冲突或标签不更新 | Git 默认保护已存在标签引用不被非快进覆盖，且拉取不自动覆盖本地同名 tag | 先 `git ls-remote --tags origin` 核对远端真实指向；发版标签应保持不可变，错版发新版本号修复 |

## 进阶实战：标签底层对象类型、glob 通配规则与远端标签推送陷阱

基础篇看列表表现，进阶脚本深入 Git 对象模型验证 `git for-each-ref` 格式化占位符在轻量与附注标签上的差异、`-l` 通配符能否跨斜杠，以及远端标签删除、移动覆盖与清理的真实行为。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_tag_lab'
BASE.mkdir()

def git(*args, check=True, env_extra=None):
    env = dict(os.environ)
    if env_extra:
        env.update(env_extra)
    r = subprocess.run(
        ['git', '-c', 'user.name=DevTips Lab', '-c', 'user.email=lab@example.com',
         '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env=env, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

git('init', '-b', 'main')
(BASE / 'f.txt').write_text('hello\n', encoding='utf-8')
git('add', 'f.txt')
git('commit', '-m', 'first', env_extra={'GIT_AUTHOR_DATE': '2026-11-01T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-01T10:00:00+08:00'})
head_hash = git('rev-parse', 'HEAD').stdout.strip()

git('tag', 'light-1')
git('tag', '-a', '-m', 'annotated subject line\n\nsecond paragraph body', 'ann-1', 'HEAD')

lines = []
def out(k, v):
    lines.append(f'{k}={v}')

obj_types = git('tag', '--format=%(refname:short):%(objecttype)').stdout.split()
out('format_ref_objecttype_pairs', ','.join(obj_types))

light_deref = git('for-each-ref', 'refs/tags/light-1', '--format=%(*objectname)').stdout.strip()
ann_deref = git('for-each-ref', 'refs/tags/ann-1', '--format=%(*objectname)').stdout.strip()
ann_obj = git('for-each-ref', 'refs/tags/ann-1', '--format=%(objectname)').stdout.strip()
out('light_tag_star_deref_empty', str(light_deref == '').lower())
out('ann_tag_star_deref_equals_commit', str(ann_deref == head_hash).lower())
out('ann_tag_own_object_differs_from_commit', str(ann_obj != head_hash).lower())

subj = git('for-each-ref', 'refs/tags/ann-1', '--format=%(contents:subject)').stdout.strip()
body_lines = git('for-each-ref', 'refs/tags/ann-1', '--format=%(contents:body)').stdout.splitlines()
out('ann_contents_subject', subj)
out('ann_body_nonempty_line_count', str(sum(1 for l in body_lines if l.strip())))

glob_star = git('tag', '-l', 'light*').stdout.split()
glob_q = git('tag', '-l', 'light-?').stdout.split()
glob_nomatch = git('tag', '-l', 'v*').stdout.split()
out('glob_light_star_list', ','.join(glob_star))
out('glob_light_q_list', ','.join(glob_q))
out('glob_v_star_empty', str(len(glob_nomatch) == 0).lower())

nested = git('tag', 'release/v1.0', 'HEAD')
out('tag_with_slash_created', str('release/v1.0' in git('tag').stdout.split()).lower())
out('fnmatch_star_crosses_slash', str('release/v1.0' in git('tag', '-l', 'release*').stdout.split()).lower())
out('fnmatch_pattern_subdir', ','.join(git('tag', '-l', 'release/*').stdout.split()))

bare = Path.cwd() / 'origin.git'
git('init', '--bare', str(bare))
git('remote', 'add', 'origin', str(bare))
git('push', 'origin', 'main', '--tags')

# Local delete one tag then plain push --tags (does it delete remote tag?)
git('tag', '-d', 'light-1')
git('push', 'origin', '--tags')
remote_tags_after_plain_push = git('--git-dir=' + str(bare), 'tag').stdout.split()
out('plain_push_tags_keeps_deleted_remote_tag', str('light-1' in remote_tags_after_plain_push).lower())

git('push', 'origin', '--prune', '--tags')
remote_tags_after_prune = git('--git-dir=' + str(bare), 'tag').stdout.split()
out('prune_push_tags_removes_deleted_tag', str('light-1' not in remote_tags_after_prune).lower())

# Immutable tag protection: git push refuses overwriting existing tag on remote without +force
git('tag', '-a', '-m', 'ann-2 moved', 'ann-1', '-f')
r_overwrite = git('push', 'origin', 'ann-1', check=False)
out('push_moved_tag_without_force_rejected', str(r_overwrite.returncode != 0).lower())
out('push_moved_tag_stderr_mentions_rejected', str('rejected' in r_overwrite.stderr).lower())

r_force = git('push', 'origin', '+refs/tags/ann-1:refs/tags/ann-1', check=False)
out('explicit_plus_force_updates_remote_tag', str(r_force.returncode == 0).lower())

# Local tag delete error message vs exit code when tag missing
r_del_missing = git('tag', '-d', 'no-such-tag-xyz', check=False)
out('tag_d_missing_exit_nonzero', str(r_del_missing.returncode != 0).lower())

assert light_deref == '' and ann_deref == head_hash
assert 'light-1' not in remote_tags_after_prune
print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
format_ref_objecttype_pairs=ann-1:tag,light-1:commit
light_tag_star_deref_empty=true
ann_tag_star_deref_equals_commit=true
ann_tag_own_object_differs_from_commit=true
ann_contents_subject=annotated subject line
ann_body_nonempty_line_count=1
glob_light_star_list=light-1
glob_light_q_list=light-1
glob_v_star_empty=true
tag_with_slash_created=true
fnmatch_star_crosses_slash=true
fnmatch_pattern_subdir=release/v1.0
plain_push_tags_keeps_deleted_remote_tag=true
prune_push_tags_removes_deleted_tag=true
push_moved_tag_without_force_rejected=true
push_moved_tag_stderr_mentions_rejected=true
explicit_plus_force_updates_remote_tag=true
tag_d_missing_exit_nonzero=true
```


第一组输出把「轻量标签不是独立对象、附注标签是独立 Git 对象」讲透了。`format_ref_objecttype_pairs=ann-1:tag,light-1:commit` 说明格式化占位符 `%(objecttype)` 在附注标签上返回 `tag`（标签对象），在轻量标签上直接返回 `commit`（提交对象）。所以在写 `git for-each-ref refs/tags --format=...` 提取每个标签对应的提交哈希时，很多人会踩星号解引用坑：附注标签需要用 `%(*objectname)` 解引用到 commit，但轻量标签根本没有标签对象可解引用，输出为空（`light_tag_star_deref_empty=true`），而附注标签的 `%(*objectname)` 才正好等于提交哈希（`ann_tag_star_deref_equals_commit=true`）。脚本要同时兼容两种标签时，最省心的办法是用 `git rev-list -n 1 <tag>` 或 `git rev-parse <tag>^{commit}` 统一解出 commit 哈希，不要自己拼解引用占位符。另外注解正文可以用 `%(contents:subject)` 干净提取首行主题（实测 `ann_contents_subject=annotated subject line`），正文段落行数与非空行也能分开统计。

通配符测试里有一个容易忽略的细节：`git tag -l` 的模式匹配的是引用短名，`*` 可以跨过路径斜杠 `/`。实测 `release/v1.0` 这种带斜杠的标签创建成功，而模式 `release*` 照样把它匹配了出来（`fnmatch_star_crosses_slash=true`）。所以如果你想筛 `v1` 大版本下的所有标签写 `v1*`，它会把 `v1/xxx` 之类的命名空间标签也一起捞出来，写模式时要考虑斜杠层级。

远端同步的三行结论建议直接抄进团队的发布 Runbook：
1. 本地删掉 `light-1` 后执行普通 `git push origin --tags`，远端那个标签**纹丝不动**（`plain_push_tags_keeps_deleted_remote_tag=true`）——普通 `--tags` 不会帮你清理远端已废弃标签。加上 `--prune` 后 `git push origin --prune --tags` 才会把远端多出来的旧标签一并删掉（`prune_push_tags_removes_deleted_tag=true`）。注意 `--prune --tags` 是批量清理远端标签，执行前务必确认团队成员没有正在依赖这些标签。
2. 对已推送到远端的同名附注标签重新 `-f` 打标签后，普通 `git push origin ann-1` 会被远端拒绝（`push_moved_tag_without_force_rejected=true`）；只有显式带加号的 refspec `git push origin +refs/tags/ann-1:refs/tags/ann-1` 才能强推覆盖成功（`explicit_plus_force_updates_remote_tag=true`）。正式版本标签一旦发布就不应移动，应发新修订号；确需强改必须走显式 refspec 并通知协作者。
3. 删除本地不存在的标签 `git tag -d` 退出码非零（`tag_d_missing_exit_nonzero=true`），在 `set -e` 脚本里做幂等清理前要先判断标签是否存在。


## 注意事项与适用边界

- `--sort=version:refname` 按 Git 的版本号字段规则比较点分数字，和完整 SemVer 对预发布优先级（如 rc.1 排在 1.3.0 正式版之前）的严格定义并不完全等价；严格按 SemVer 筛版本建议在脚本内用 Python/Node 的 semver 库解析。
- 本文的远端仓库测试全部基于本地文件系统路径的裸仓库（bare repo）完成，语义与远端 SSH/HTTPS Git 服务一致，不依赖外网；`git push origin --prune --tags` 会真实删除远端标签，生产仓库慎用。
- 执行 `git push --delete` 要求你对远端仓库有推送权限；受保护标签（protected tags）在 GitHub/GitLab 上会被服务端拒绝删除或强推，本文本地测试未涉及服务端保护规则。
- `git describe` 距离后缀里的短提交哈希默认长度可能受仓库规模或 `--abbrev` 设置影响，做解析时优先用 `--abbrev=0` 只取最近标签名。

