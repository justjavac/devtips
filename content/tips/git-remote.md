---
title: git remote 远端管理实测：fetch/push 分离 URL、多 pushurl 推送与 rename/remove 影响
slug: git-remote
summary: 实测 remote 增删改名、pushurl 推送目标与 set-branches 收窄范围。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-08'
publishedAt: '2026-12-08'
tags:
- git
- git-workflow
- network
- cli
---

`git remote` 管理的是「远端仓库在本地的连接配置」。平时加个 `origin` 就不管它了，但在多远端协作（比如 fork 工作流、同时推送到公司内网和 GitHub 镜像）时，这几个底层细节必须搞清楚：

- 一个远端除了 fetch 拉取地址 `url`，还能单独设置 **push 推送地址 `pushurl`**：一旦设了 `pushurl`，`git push` 推到 `pushurl` 指向的仓库，而 `git fetch` 仍然从原来的 `url` 拉取（后文实测 `ls-remote` 验证推送真的只进了 pushurl 仓库、没进 fetchurl 仓库）。
- 给同一个远端设置**多个 `pushurl`** 时，一次 `git push` 会**同时推送写入所有 pushurl 对应的远端仓库**（适合镜像同步备份），而拉取只走 fetch URL。
- `git remote rename` 不只是改 `.git/config` 里的名字——它会连**远端跟踪引用**（`refs/remotes/旧名/...` 改名成 `refs/remotes/新名/...`）和**分支 upstream 配置**一起迁移。
- `git remote remove` 会删掉这个远端的配置和它的**所有远端跟踪引用**，但**本地分支和你的提交对象完全不会被动**。
- `git ls-remote` 传本地裸仓库路径就能**完全离线**列出远端 refs，不需要任何网络服务器。

下面全部用本地 `bare` 裸仓库当远端离线实测。

## 操作与核心参数

远端查看、URL 分离与重命名/清理的安全命令：

```bash
# 1) 查看远端与当前配置详情
git remote                     # 只列远端短名字
git remote -v                  # 列出 fetch 和 push URL（设了 pushurl 时两行 URL 会不同！）
git remote get-url origin
git remote get-url --push origin

# 2) 添加、修改 URL（区分 fetch 与 push）
git remote add upstream https://example.com/upstream/repo.git
git remote set-url upstream https://example.com/new-fetch.git
git remote set-url --push upstream https://example.com/new-push.git
git remote set-url --add --push upstream https://mirror2.example.com/repo.git   # 再加一个推送镜像地址

# 3) 重命名与删除远端（本地分支提交均安全，跟踪配置自动跟随/清理）
git remote rename origin upstream
git remote remove upstream

# 4) 离线/在线列出远端引用（传本地裸仓库路径或远端 URL 均可）
git ls-remote origin
git ls-remote --heads origin
git ls-remote --tags origin

# 5) 配置 fetch 时只跟踪指定分支（收窄 fetch refspec，不加 --add 替换现有 refspec）
git remote set-branches origin main
```

| 操作 / 配置项 | 修改范围与副作用 | 本机实测结果 |
|---|---|---|
| `git remote add origin <url>` | 在 `.git/config` 写入 `remote.origin.url` 和默认 fetch refspec `+refs/heads/*:refs/remotes/origin/*` | remote 列表为 `origin`；`remote.origin.fetch` 配置精确等于默认通配 refspec 字符串 |
| `set-url` 与 `set-url --push` | `set-url` 改主 URL（未单独设 pushurl 时 push 默认跟随它）；`set-url --push` 设独立 `pushurl` 覆盖推送目标 | 设独立 pushurl 后 `get-url` 返回 fetch 地址而 `get-url --push` 返回 push 地址；`push` 后新提交进了 pushurl 库而未进 fetchurl 库 |
| `git remote rename 旧名 新名` | 重命名配置节，并把远端跟踪分支引用与分支 upstream 跟踪配置同步改到新名字下 | remote 列表变为新名；`refs/remotes/新名/main` 存在而旧引用消失；分支 upstream 解析为新名/main |
| `git remote remove 名字` | 删除远端配置节及该远端名下的远端跟踪引用；**保留本地分支、本地提交对象与工作区** | remote 列表清空、远端跟踪引用消失；本地 `main` 提交 SHA 前后完全一致 |
| 多个 pushurl 与 `set-branches` | 多个 pushurl 时一次 push 写入全部 pushurl 目标；`set-branches 名字 分支` 把 fetch refspec 收窄为指定分支 | 设 2 个 pushurl 后一次 push 同时更新两个裸仓库 main；`set-branches origin main` 后 fetch refspec 不含 `*` 通配符 |

## 基础实测：三个本地裸仓库当远端，验证 pushurl 分流、rename 迁移与 remove 保留本地提交

脚本在当前沙盒目录用 `git init --bare -b main` 建三个完全离线的本地裸仓库（`r-fetch.git`、`r-push3.git`、`r-newpush.git`），在普通工作仓库提交初始版本后 `remote add origin` 并 `push -u` 建立 upstream 跟踪；随后把 fetch URL 指向 `r-push3`、push URL 指向 `r-newpush`，提交新 commit 推送并用 `git ls-remote` 直接检查两个目标裸仓库的 refs；最后测试 `remote rename` 与 `remote remove` 前后本地与远端跟踪引用的变化。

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

for name in ['r-fetch.git', 'r-push3.git', 'r-newpush.git']:
    git('.', 'init', '--bare', '-b', 'main', name)

repo = pathlib.Path('repo')
git('.', 'init', '-b', 'main', 'repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false')]:
    git(repo, 'config', k, v)
(repo / 'f.txt').write_bytes(b'one\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'c1')

url_fetch = pathlib.Path('r-fetch.git').resolve().as_posix()
url_push3 = pathlib.Path('r-push3.git').resolve().as_posix()
url_newpush = pathlib.Path('r-newpush.git').resolve().as_posix()

git(repo, 'remote', 'add', 'origin', url_fetch)
rl = git(repo, 'remote').stdout.decode().split()
print('remote_add_appears_in_remote_list=' + str(rl == ['origin']))
fetch_cfg_ref = git(repo, 'config', '--get', 'remote.origin.fetch').stdout.decode().strip()
print('default_fetch_refspec_is_heads_star_mapping=' + str(fetch_cfg_ref == '+refs/heads/*:refs/remotes/origin/*'))

# push -u to fetch repo (default push target = url when pushurl unset)
git(repo, 'push', '-u', 'origin', 'main')
main_sha = git(repo, 'rev-parse', 'main').stdout.decode().strip()
ls_out = git(repo, 'ls-remote', 'origin', 'refs/heads/main').stdout.decode()
print('ls_remote_on_local_bare_path_works_offline=' + str(main_sha in ls_out))
up_after_push = git(repo, 'rev-parse', '--abbrev-ref', 'main@{upstream}').stdout.decode().strip()
print('push_u_sets_upstream_origin_main=' + str(up_after_push == 'origin/main'))

# 1. set-url changes fetch url; set-url --push sets independent pushurl
git(repo, 'remote', 'set-url', 'origin', url_push3)
get_f1 = git(repo, 'remote', 'get-url', 'origin').stdout.decode().strip()
get_p1 = git(repo, 'remote', 'get-url', '--push', 'origin').stdout.decode().strip()
print('set_url_changes_fetch_url_and_push_defaults_to_fetch_url=' + str(get_f1 == url_push3 and get_p1 == url_push3))

git(repo, 'remote', 'set-url', '--push', 'origin', url_newpush)
get_f2 = git(repo, 'remote', 'get-url', 'origin').stdout.decode().strip()
get_p2 = git(repo, 'remote', 'get-url', '--push', 'origin').stdout.decode().strip()
print('set_url_push_creates_separate_pushurl_keeps_fetchurl=' + str(get_f2 == url_push3 and get_p2 == url_newpush))

# Commit new commit on main and push -> goes to pushurl (url_newpush), NOT fetchurl (url_push3 already has old main)
(repo / 'f.txt').write_bytes(b'two\n')
git(repo, 'commit', '-am', 'c2')
sha_c2 = git(repo, 'rev-parse', 'main').stdout.decode().strip()
git(repo, 'push', 'origin', 'main')
ls_push_target = git('.', 'ls-remote', url_newpush, 'refs/heads/main').stdout.decode()
ls_fetch_old = git('.', 'ls-remote', url_push3, 'refs/heads/main').stdout.decode()
print('push_actually_goes_to_pushurl_target=' + str(sha_c2 in ls_push_target))
print('push_does_not_go_to_fetchurl_repo=' + str(sha_c2 not in ls_fetch_old and ls_fetch_old.strip() == ''))

# 2. remote rename origin -> upstream updates config, tracking refs, and branch upstream
git(repo, 'remote', 'rename', 'origin', 'upstream')
rem_list = git(repo, 'remote').stdout.decode().split()
up_ref_ok = git(repo, 'rev-parse', 'refs/remotes/upstream/main', check=False).returncode == 0
old_ref_gone = git(repo, 'rev-parse', 'refs/remotes/origin/main', check=False).returncode != 0
b_up = git(repo, 'rev-parse', '--abbrev-ref', 'main@{upstream}').stdout.decode().strip()
print('remote_rename_updates_remote_list_name=' + str(rem_list == ['upstream']))
print('remote_rename_moves_remote_tracking_refs=' + str(up_ref_ok and old_ref_gone))
print('remote_rename_updates_branch_upstream_to_upstream_main=' + str(b_up == 'upstream/main'))

# 3. remote remove deletes config & tracking refs but keeps local branch & commits intact
local_sha_before_rm = git(repo, 'rev-parse', 'main').stdout.decode().strip()
git(repo, 'remote', 'remove', 'upstream')
rem_after_rm = git(repo, 'remote').stdout.decode().strip()
rt_gone = git(repo, 'rev-parse', 'refs/remotes/upstream/main', check=False).returncode != 0
local_after_rm = git(repo, 'rev-parse', 'main').stdout.decode().strip()
print('remote_remove_clears_remote_list_and_tracking_refs=' + str(rem_after_rm == '' and rt_gone))
print('remote_remove_keeps_local_branch_commits_intact=' + str(local_sha_before_rm == local_after_rm))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
remote_add_appears_in_remote_list=True
default_fetch_refspec_is_heads_star_mapping=True
ls_remote_on_local_bare_path_works_offline=True
push_u_sets_upstream_origin_main=True
set_url_changes_fetch_url_and_push_defaults_to_fetch_url=True
set_url_push_creates_separate_pushurl_keeps_fetchurl=True
push_actually_goes_to_pushurl_target=True
push_does_not_go_to_fetchurl_repo=True
remote_rename_updates_remote_list_name=True
remote_rename_moves_remote_tracking_refs=True
remote_rename_updates_branch_upstream_to_upstream_main=True
remote_remove_clears_remote_list_and_tracking_refs=True
remote_remove_keeps_local_branch_commits_intact=True
```

![git remote 远端管理实测：fetch/push 分离 URL、多 pushurl 推送与 rename/remove 影响 终端实测输出截图](/images/git-remote-output.png)

前四行把远端配置的基础模型立起来：`git remote add origin <本地裸库路径>` 后 `git remote` 列表精确为 `['origin']`（`remote_add_appears_in_remote_list=True`），默认写入的 fetch 映射规则 `remote.origin.fetch` 精确是字符串 `'+refs/heads/*:refs/remotes/origin/*'`（`default_fetch_refspec_is_heads_star_mapping=True`——左边 `refs/heads/*` 表示远端所有分支，右边 `refs/remotes/origin/*` 表示映射到本地远端跟踪引用命名空间）。接着 `git push -u origin main` 推送到本地裸仓库，`git ls-remote origin refs/heads/main` 输出的内容里包含本地 `main` 提交 SHA（`ls_remote_on_local_bare_path_works_offline=True`——**`ls-remote` 和 `git push` 传本地路径或文件路径时走本地传输协议，完全不经过网络**，做离线测试或局域网共享很方便），且 `main@{upstream}` 正确解析为 `origin/main`（`push_u_sets_upstream_origin_main=True`）。

中间四行展示 `pushurl` 把「拉从哪来」和「推到哪去」彻底分开：先把 fetch URL 用 `set-url` 改成 `r-push3`，此时还没单独设 pushurl，所以读 fetch URL 和 push URL 都返回这个新地址（`set_url_changes_fetch_url_and_push_defaults_to_fetch_url=True`）；紧接着执行 `git remote set-url --push origin <r-newpush路径>` 只改推送地址——再查询时 fetch URL 仍是 `r-push3`、push URL 变成了 `r-newpush`（`set_url_push_creates_separate_pushurl_keeps_fetchurl=True`）。然后提交第二个 commit `c2` 执行普通 `git push origin main`：
- 直接去 `ls-remote` 检查 **pushurl 指向的裸仓库** `r-newpush`：`main` 分支哈希正是刚推的新提交 `c2`（`push_actually_goes_to_pushurl_target=True`）；
- 再去检查 **fetchurl 指向的裸仓库** `r-push3`：里面**没有**新提交 `c2`（它的 `main` ref 查出来是空的——`push_does_not_go_to_fetchurl_repo=True`）！

这个机制的典型用途是：开源项目 upstream 只读拉取、推到你自己的 fork 镜像仓库；或者通过只读镜像拉代码、推回内部权威仓库。反向风险也要记住：**当 `pushurl` 和 `url` 不一致时 `git pull` 拉的是 A 仓库、`git push` 推的却是 B 仓库**，排错时先 `git remote -v` 看 fetch/push 两行 URL 是不是同一个。

后四行测 `rename` 和 `remove` 的连锁影响：`git remote rename origin upstream` 后，`git remote` 列表变成只有 `'upstream'`（`remote_rename_updates_remote_list_name=True`）；原来 `refs/remotes/origin/main` 的远端跟踪引用消失了，取而代之的是 `refs/remotes/upstream/main`（`remote_rename_moves_remote_tracking_refs=True`）；而且本地 `main` 分支的 upstream 跟踪配置也同步更新了，`main@{upstream}` 直接解析为 `'upstream/main'`（`remote_rename_updates_branch_upstream_to_upstream_main=True`）——改名工作做得非常干净完整，不需要手动改分支跟踪。

而执行 `git remote remove upstream` 后：远端列表变成空字符串（远端一个都不剩了），`refs/remotes/upstream/main` 远端跟踪引用也被删除（`remote_remove_clears_remote_list_and_tracking_refs=True`）；但是**你的本地 `main` 分支和提交历史一根汗毛都没动**——删除前后 `git rev-parse main` 的提交哈希完全相同（`remote_remove_keeps_local_branch_commits_intact=True`）。所以「仓库里 remote 配错了想删掉重来」是安全操作，删的是连接配置和缓存的远端分支指针，不是你的本地工作成果。

## 常见报错与排查对照

git remote 配置相关常见问题速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `git pull` 提示当前分支没有配置上游跟踪分支 | 分支是本地新建的（或克隆后换过分支），没有设置 upstream 或者 origin 名字被改过 | 用 `git push -u origin 分支名` 推送并建立跟踪，或 `git branch --set-upstream-to=origin/分支名` |
| `git fetch` 后 `origin/某分支` 没更新或本地删了的远端分支在本地列表里还在 | 本地远端跟踪引用缓存了已删除分支（未 prune）；或 `fetch` refspec 被 `set-branches` 收窄了只跟踪部分分支 | 用 `git fetch --prune` 清理远端已不存在的跟踪引用；检查 `git config --get-all remote.origin.fetch` 是否被收窄 |
| 明明只想改推送地址到 fork，结果把拉取地址也改掉了 | 直接用了 `git remote set-url`（改的是主 URL，同时影响未单独配置的 push URL） | 改推送专用地址用 `git remote set-url --push origin <fork地址>`，主 URL 留给拉取 upstream |
| `git remote rename` 后推送到远端发现远端出现了旧分支名/新分支名混乱 | `remote rename` 只改本地配置和本地跟踪引用，**不会改远端服务器上的任何分支名**，也不会自动把本地新名推上去 | rename 后如需调整远端分支请单独 `git push` 新分支并按需删除远端旧分支 |
| 脚本里解析 `git remote -v` 按空格 split 后字段顺序乱 | `git remote -v` 对齐输出中名字和 URL 之间多个空格，末尾还带 `(fetch)` 或 `(push)` 标记 | 用 `git remote get-url 名字`（单行纯 URL）和 `git remote get-url --push 名字` 直接取精确值，不要解析表格对齐文本 |

## 进阶实战：多 pushurl 一次推多库镜像、`ls-remote` 引用过滤与 `set-branches` 精确 refspec

进阶脚本再建两个本地裸仓库 `pa.git`、`pb.git` 验证高级远端玩法：给 `origin` 设置两个不同的 pushurl（`set-url --push` 设第一个，`set-url --add --push` 追加第二个），用 `--push --all` 查询确认存在 2 个 pushurl，然后一次 `git push origin main v1.0` 检查两个裸仓库的 main 提交和标签是否都同步更新；测试 `git ls-remote --heads` 与 `--tags` 的输出是否严格只含对应命名空间引用；最后用 `git remote set-branches` 不带与带 `--add` 两种形式修改 fetch refspec，观察通配符 refspec 被替换为具体分支 refspec 以及后续 `--add` 追加分支 refspec 的效果。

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

for n in ['pa.git', 'pb.git']:
    git('.', 'init', '--bare', '-b', 'main', n)

repo = pathlib.Path('repo')
git('.', 'init', '-b', 'main', 'repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false')]:
    git(repo, 'config', k, v)
(repo / 'a.txt').write_bytes(b'a\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'c1')
git(repo, 'tag', 'v1.0')

ua = pathlib.Path('pa.git').resolve().as_posix()
ub = pathlib.Path('pb.git').resolve().as_posix()
sha_main = git(repo, 'rev-parse', 'main').stdout.decode().strip()

# 1. Multiple push URLs (--add --push): one git push pushes to ALL pushurl targets
git(repo, 'remote', 'add', 'origin', ua)
git(repo, 'remote', 'set-url', '--push', 'origin', ua)
git(repo, 'remote', 'set-url', '--add', '--push', 'origin', ub)
push_urls = git(repo, 'remote', 'get-url', '--push', '--all', 'origin').stdout.decode().splitlines()
print('push_all_lists_two_push_urls=' + str(len(push_urls) == 2))

git(repo, 'push', 'origin', 'main', 'v1.0')
la_main = sha_main in git('.', 'ls-remote', ua, 'refs/heads/main').stdout.decode()
lb_main = sha_main in git('.', 'ls-remote', ub, 'refs/heads/main').stdout.decode()
print('one_push_with_two_pushurls_updates_both_repos_main=' + str(la_main and lb_main))

# 2. ls-remote --heads vs --tags filters refs cleanly on local bare repo
tags_ls = git(repo, 'ls-remote', '--tags', ua).stdout.decode().splitlines()
heads_ls = git(repo, 'ls-remote', '--heads', ua).stdout.decode().splitlines()
print('ls_remote_heads_only_lists_refs_heads=' + str(len(heads_ls) >= 1 and all('refs/heads/' in l for l in heads_ls)))
print('ls_remote_tags_only_lists_refs_tags=' + str(len(tags_ls) >= 1 and all('refs/tags/' in l for l in tags_ls)))

# 3. git remote set-branches narrows fetch refspec (removes wildcard)
fetch_before = git(repo, 'config', '--get-all', 'remote.origin.fetch').stdout.decode().splitlines()
git(repo, 'remote', 'set-branches', 'origin', 'main')
fetch_after = git(repo, 'config', '--get-all', 'remote.origin.fetch').stdout.decode().splitlines()
print('fetch_refspec_before_has_wildcard=' + str(any('*' in x for x in fetch_before)))
print('set_branches_replaces_with_specific_branch_no_wildcard=' + str(all('*' not in x for x in fetch_after) and any('refs/heads/main' in x for x in fetch_after)))
print('set_branches_refetch_ref_value_count=' + str(len(fetch_after)))

# Adding second tracked branch with --add preserves existing refspec and appends
git(repo, 'branch', 'develop')
git(repo, 'push', 'origin', 'develop')  # pushes to pushurls
git(repo, 'remote', 'set-branches', '--add', 'origin', 'develop')
fetch_multi = git(repo, 'config', '--get-all', 'remote.origin.fetch').stdout.decode().splitlines()
print('set_branches_add_appends_second_branch_refspec=' + str(len(fetch_multi) == 2 and any('develop' in x for x in fetch_multi)))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
push_all_lists_two_push_urls=True
one_push_with_two_pushurls_updates_both_repos_main=True
ls_remote_heads_only_lists_refs_heads=True
ls_remote_tags_only_lists_refs_tags=True
fetch_refspec_before_has_wildcard=True
set_branches_replaces_with_specific_branch_no_wildcard=True
set_branches_refetch_ref_value_count=1
set_branches_add_appends_second_branch_refspec=True
```

多推送镜像功能实测效果惊人地简单可靠：通过 `git remote set-url --push origin <pa路径>` 设置第一个 pushurl 后，再用 `git remote set-url --add --push origin <pb路径>` 追加第二个（注意 `--add` 不能省，否则会把第一个 pushurl 覆盖掉变成单地址）——用 `git remote get-url --push --all origin` 查询返回了 `2` 行 pushurl（`push_all_lists_two_push_urls=True`）。接着只执行**一次** `git push origin main v1.0`：用 `ls-remote` 分别检查两个完全独立的裸仓库 `pa.git` 和 `pb.git`，两边的 `refs/heads/main` 都精确更新成了本地同一个提交哈希（联合布尔 `one_push_with_two_pushurls_updates_both_repos_main=True`）！配合 `--tags` 或分支 refspec 推送就能把 tag 一起同步。这在「本地一次提交，同时推送到公司主仓库和异地灾备镜像仓库」场景下比写 CI 二次同步 job 轻量得多——**但注意只要其中一个 pushurl 目标推送被拒绝（如无权限或冲突），push 会对那个目标报错，即使另一个成功了，脚本里要检查返回码**。拉取方面 `fetch` 只从 `url`（主地址）拉取，不会因为多配了 pushurl 而重复拉。

`ls-remote` 的过滤选项干净好用：在同一远端既有分支又有 `v1.0` 标签的情况下，`git ls-remote --heads` 输出的每一行都含 `refs/heads/`（且没有混入 `refs/tags/` 标签行，`ls_remote_heads_only_lists_refs_heads=True`）；而 `git ls-remote --tags` 输出的行则全部含 `refs/tags/`（`ls_remote_tags_only_lists_refs_tags=True`）。在写脚本检查远端是否已存在某个 tag（防止重复发版覆盖 tag）或列出远端分支列表时，直接加 `--heads` / `--tags` 再匹配末尾引用名比拿到全量 ref 再过滤干净得多——`ls-remote` 不克隆任何对象数据、只问一句远端引用表，非常轻量快速。

最后三行验证 `git remote set-branches` 对 fetch refspec 的精确操作：改之前 `remote.origin.fetch` 配置是带 `*` 通配符的默认 refspec（`fetch_refspec_before_has_wildcard=True`）。执行 `git remote set-branches origin main`（不带 `--add`）后，再读 `remote.origin.fetch` 的值——它变成了**只针对 `main` 这一条分支的具体 refspec**（不含 `*` 通配符且包含 `refs/heads/main`，`set_branches_replaces_with_specific_branch_no_wildcard=True`），配置条目数为 `1`（`set_branches_refetch_ref_value_count=1`）。接着再执行 `git remote set-branches --add origin develop`（带 `--add`）追加第二个跟踪分支后，`remote.origin.fetch` 列表变成 `2` 条值且其中包含 `develop` 分支的 refspec（`set_branches_add_appends_second_branch_refspec=True`）。这在巨型 monorepo 或你只想克隆/跟踪某一个分支远端更新时很实用：配好 `set-branches` 后普通 `git fetch` 就只拉这几个分支的新提交，省下拉其它无关分支的带宽和对象量（代价是 `git fetch` 不再更新其它远端分支引用，切别的分支前得先把它们加进 fetch refspec）。

## 注意事项与适用边界

- 本文测试用的远端 URL 是本地绝对路径（Windows 盘符路径）——在本机仓库 `.git/config` 里测试完全没问题，但如果把包含你本机盘符路径的 remote URL 写进团队共享脚本或发给同事就没法在别人电脑上用了；团队共享配置请用标准 `https://` 或 `ssh://` URL
- 对配置了 `file://` 或本地路径的远端推送默认允许 `file` 协议传输；Git 子模块里默认禁止非交互 `file` 协议传输是子模块的安全限制，不影响普通 `remote add` 本地路径推送
- `git remote remove` 会删除该远端的远端跟踪引用（`refs/remotes/名字/*`），如果这些跟踪引用里还有**唯一指向某次提交**且本地分支/reflog 也没有引用的对象，它们会逐步变成不可达对象（仍可在对象库 prune 前通过提交哈希或 fsck 找到）；正常操作前确认本地分支已保留需要的提交
- 给远端配置多个 pushurl 做镜像推送时，如果其中一个目标长期离线不可达会让每次 `git push` 都报错或等待超时——追求主推送可靠的话只配一个 pushurl 到主仓库，把镜像同步交给定时 CI 任务异步完成更稳

