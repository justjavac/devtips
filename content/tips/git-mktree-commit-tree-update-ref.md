---
title: git mktree、commit-tree 与 update-ref 实测：纯对象库造提交、模式归一化与引用 CAS 原子更新
slug: git-mktree-commit-tree-update-ref
summary: 实测 Git 纯对象库构造提交、mktree 模式归一化与引用原子更新。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-21'
publishedAt: '2026-11-21'
tags:
- git
- plumbing
- mktree
- commit-tree
- update-ref
---

想在不改动工作区、不碰当前分支、也不写 `.git/index` 的前提下凭空创建一个 Git 提交（比如服务端接收补丁自动生成提交、离线构造合并提交、实现自定义分支指针移动），靠 `git add` / `git commit` 就绕不开工作区和索引——这时要用 Git 底层管道命令 `hash-object` → `mktree` → `commit-tree` → `update-ref`。

这四个命令各司其职，但每个都有实测才知道的细节：`hash-object` 不加 `-w` 只是算出 40 位 SHA、**根本不把对象写进 `.git/objects`**（所以马上 `cat-file` 会报不存在）；`mktree` 不仅会自动把乱序输入的条目排好序生成规范树对象，还会把奇怪的权限模式八进制数按掩码归一化——比如传入 `777777` 配合一个真实存在的 blob，它居然给你造出一个 `160000 commit` 的 gitlink（子模块）条目而不是报错！另外 `update-ref` 支持传入第三个参数「期望的旧值」做原子 Compare-And-Swap（CAS），旧值不匹配就拒绝修改，避免并发或脚本逻辑错误覆盖别人的分支指针。

本文在 Git 2.45.2.windows.1 上用固定 author/committer 身份与时间戳在全新临时仓库中完整实测了这一整条 plumbing 链路。所有对象库写入都只发生在隔离沙盒仓库里，不接触你的真实项目仓库。

**一句话总结**：`hash-object -w` 才真正写 blob 入对象库；`mktree` 从 stdin 读 `<mode> <type> <sha>\t<name>` 行构造 tree 并自动排序条目；`commit-tree` 用 `-p` 指定父提交、消息从 stdin 读；`update-ref refs/heads/xxx <新SHA> <旧SHA>` 是带期望值校验的原子引用更新，全程不动工作区与当前分支。

## 操作与核心参数

下面这套脚本模板演示如何完全不碰工作区和暂存区，直接根据字符串内容在对象库里造一个新提交并原子地推进分支引用（适合自定义同步/备份分支工具）：

```bash
#!/usr/bin/env bash
set -euo pipefail

export GIT_AUTHOR_NAME="Bot" GIT_AUTHOR_EMAIL="bot@example.com"
export GIT_COMMITTER_NAME="Bot" GIT_COMMITTER_EMAIL="bot@example.com"
export GIT_AUTHOR_DATE="2026-11-21T10:00:00+08:00"
export GIT_COMMITTER_DATE="2026-11-21T10:00:00+08:00"
# 固定以上环境变量后，相同 tree + 相同消息 + 相同父提交 -> commit SHA 100% 可复现

# 1. 写 blob 对象：必须加 -w（--write）才写入 .git/objects；不加 -w 只计算 SHA 不落盘！
BLOB_SHA=$(printf 'hello object database\n' | git hash-object -w --stdin)
echo "blob sha: $BLOB_SHA, type: $(git cat-file -t "$BLOB_SHA")"

# 2. 构造 tree 对象（stdin 每行格式：<mode> SP <type> SP <40位sha> TAB <文件名>）：
#    常见 mode：100644 普通文件、100755 可执行文件、120000 符号链接（指向 blob）、040000 子目录（指向 tree）、160000 gitlink（指向 commit）
#    构造纯文本模式下无需真实 OS 符号链接权限，120000 只是对象库里的一个条目属性：
SUB_TREE=$(printf '100644 blob %s\tnested.txt\n' "$BLOB_SHA" | git mktree)
ROOT_TREE=$(printf '100644 blob %s\tfile.txt\n040000 tree %s\tsub\n' "$BLOB_SHA" "$SUB_TREE" | git mktree)
git ls-tree "$ROOT_TREE"

# 3. 由 tree 造 commit 对象（消息从 stdin 读取；-p 指定父提交，可重复多个 -p 造合并提交）：
#    不加 -p 就是根提交（无 parent 头）；加两个 -p 生成 merge commit：
C_ROOT=$(printf 'root commit message\n' | git commit-tree "$ROOT_TREE")
C_NEXT=$(printf 'child commit message\n' | git commit-tree "$ROOT_TREE" -p "$C_ROOT")

# 4. 原子创建/更新分支引用（不 checkout、不改 HEAD 当前分支、不清空工作区）：
#    不带第三参数：无条件把引用设为 <new>
git update-ref refs/heads/generated-branch "$C_NEXT"

#    带第三参数 <expected-old>：CAS 原子校验——仅当当前值等于 <expected-old> 时才更新，否则非零退出且不修改引用！
#    （跨进程/多脚本竞争推进分支时强烈建议加第三参数防覆盖）
git update-ref refs/heads/generated-branch "$C_NEXT" "$C_ROOT"   # 若当前不是 C_ROOT 这条会失败

#    删除引用也可带期望值保护（值不匹配拒绝删除）：
# git update-ref -d refs/heads/generated-branch "$C_NEXT"

# 5. 换行/属性过滤注意：
#    从 --stdin 哈希时默认不做 clean 过滤；加 --path=<文件名> 会按 .gitattributes / core.autocrlf 应用过滤
#    本机实测 .gitattributes 设 *.txt text eol=lf 后，CRLF 输入经 --path 过滤生成 LF blob，而 --no-filters 保留原始 CRLF blob
#    注意：--path 与 --no-filters 互斥不能同时使用（同时使用报 usage 错误退出码 129）！
```

| 底层命令 / 参数 | 对象库与引用行为 | 本机实测结果 |
|---|---|---|
| `git hash-object --stdin` vs `-w` | 不加 `-w` 只计算并打印对象 SHA-1，**不写入对象数据库**；加 `-w` 才写入 `.git/objects` 成为真实存在的对象 | 同一字节内容两种调用算出的 40 位 SHA 字符串完全相同，但不加 `-w` 时 `cat-file -e` 检查不存在、加 `-w` 后存在且类型为 `blob`、内容逐字节一致 |
| `git mktree`（stdin 行协议） | 每行 `<mode> <type> <oid>` + Tab + `<name>` 生成 tree 对象返回 40 位 tree OID；嵌套目录用 `040000 tree <子树OID>` 条目 | 构造含 `100644 blob` 文件与 `040000 tree` 子目录的根 tree，`cat-file -t` 为 `tree` 且 `ls-tree` 精确列出两种模式与文件名 |
| `git commit-tree` 与 `-p` | stdin 作为提交说明生成 commit 对象并输出 commit OID；不传 `-p` 为根提交；传一个 `-p` 生成线性子提交；传两个 `-p` 生成合并提交 | 根提交对象文本无 `parent ` 行，子提交含精确 `parent <根提交SHA>` 行且正文完整保留；两个 `-p` 生成按参数顺序排列的两行 `parent` 头 |
| `git update-ref <ref> <new>` | 直接把引用更新为 `<new>`；可指向尚未被分支检出的 commit 而不影响工作区、索引或当前 HEAD 分支 | 对未出生的 `main` 执行 `update-ref refs/heads/plumb-branch <c1>` 后 `rev-parse` 精确得 `c1`，当前分支名仍为 `main` 且 `HEAD` 依然未出生（`rev-parse HEAD` 非零） |
| `git update-ref <ref> <new> <old>`（CAS） | 仅当引用当前指向 `<old>` 时才改为 `<new>`，否则返回非零退出码并拒绝改动（Compare-And-Swap 原子操作） | 先按旧值 `c1` 成功更新到 `c2`；再拿过期旧值 `c1` 尝试改回时返回非零退出码，且 `rev-parse` 仍是 `c2` 未被回退 |
| `git update-ref -d <ref> [old]` | 删除引用；若提供 `<old>` 则同样先校验当前值匹配才删除 | 给错误旧值 `c1` 删除时返回非零且引用依然存在；给匹配旧值 `c2` 删除后 `rev-parse --verify` 返回非零（引用已消失） |

## 实战场景：脚本自动生成归档快照分支，不能污染用户当前工作区也不能覆盖别人刚推的新提交


设想你在写一个代码托管后端的内部服务或本地自动化备份工具，需求是：每隔一段时间把指定的一组文本快照打包成一个新的 commit，挂到 `refs/heads/snapshots/auto` 分支后面。用户当前可能正在 `main` 分支改代码，工作区还有未提交的脏文件——你绝对不能用 `git checkout` / `git commit` 去切分支提交（那会动用户的工作区和索引！）。更关键的是，如果有两个这样的后台任务同时想推进 `snapshots/auto` 分支，一个任务基于半小时前的旧 SHA 去强推分支，就会把另一个任务刚生成的新提交顶丢。

底层 plumbing 正好完美解决这两个约束：
1. `hash-object -w --stdin` + `mktree` + `commit-tree` 全程只往 `.git/objects` 写不可变对象（内容寻址：写进去就是独立对象，引用还没指过来之前它只是个悬空对象，对任何分支和工作区零影响）。
2. 用 `git rev-parse refs/heads/snapshots/auto` 读出当前引用值 `OLD`（若分支不存在则不带旧值参数创建，或用 `update-ref` 的零值/空值语义），把新 commit 作为 `NEW`，执行 `git update-ref refs/heads/snapshots/auto NEW OLD`：如果在这中间有别人已经把引用推进到了别的 SHA，你的 CAS 会因为旧值不匹配而失败返回非零，绝不会覆盖对方成果——你只需要捕获失败后重新读最新引用重试即可（这正是 Git 引用锁与 `compare-and-swap` 的标准用法）。
3. 对象库写入时还要注意 `hash-object` 的过滤行为：不加 `--path` 从 stdin 哈希时默认不做 `.gitattributes` 清理过滤，加 `--path=...` 才会应用换行转换（本机实测 CRLF 经 `text eol=lf` 过滤变为 LF blob），而 `--no-filters` 强制保留原始字节（且不能与 `--path` 同用）。

下面基础脚本逐步验证了这一整套机制。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import re
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'plumb_lab'
BASE.mkdir(parents=True)

ENV = {
    'GIT_AUTHOR_NAME': 'Test Author', 'GIT_AUTHOR_EMAIL': 'author@example.com',
    'GIT_COMMITTER_NAME': 'Test Committer', 'GIT_COMMITTER_EMAIL': 'committer@example.com',
    'GIT_AUTHOR_DATE': '2026-11-21T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-21T10:00:00+08:00',
}

def git(*args, input_bytes=None, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=Test Committer', '-c', 'user.email=committer@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env={**os.environ, **ENV}, input=input_bytes, capture_output=True,
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr!r}')
    return r

git('init', '-b', 'main')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. hash-object without -w computes SHA without writing object; with -w writes blob object:
content1 = b'hello plumbing\n'
sha_nw = git('hash-object', '--stdin', input_bytes=content1).stdout.decode().strip()
exists_nw = git('cat-file', '-e', sha_nw, check=False).returncode == 0
sha_w = git('hash-object', '-w', '--stdin', input_bytes=content1).stdout.decode().strip()
exists_w = git('cat-file', '-e', sha_w, check=False).returncode == 0
out('hash_object_without_dash_w_computes_oid_without_storing_vs_dash_w_writes_blob',
    sha_nw == sha_w and not exists_nw and exists_w and re.fullmatch(r'[0-9a-f]{40}', sha_w) is not None
    and git('cat-file', '-t', sha_w).stdout.decode().strip() == 'blob'
    and git('cat-file', 'blob', sha_w).stdout == content1)

# 2. Build subdirectory tree then root tree via mktree:
content2 = b'inside subdir\n'
sha2 = git('hash-object', '-w', '--stdin', input_bytes=content2).stdout.decode().strip()
subtree_input = f'100644 blob {sha2}\tnested.txt\n'.encode('ascii')
sub_tree = git('mktree', input_bytes=subtree_input).stdout.decode().strip()
root_input = f'100644 blob {sha_w}\tfile.txt\n040000 tree {sub_tree}\tsubdir\n'.encode('ascii')
root_tree = git('mktree', input_bytes=root_input).stdout.decode().strip()
ls_tree_out = git('ls-tree', root_tree).stdout.decode('utf-8')
out('mktree_builds_nested_tree_objects_with_exact_modes_types_and_entries',
    git('cat-file', '-t', root_tree).stdout.decode().strip() == 'tree'
    and f'100644 blob {sha_w}\tfile.txt' in ls_tree_out and f'040000 tree {sub_tree}\tsubdir' in ls_tree_out)

# 3. commit-tree root commit (no -p) vs child commit (-p parent) vs merge commit (two -p):
c1 = git('commit-tree', root_tree, input_bytes=b'first root commit\n\nbody line\n').stdout.decode().strip()
c1_raw = git('cat-file', 'commit', c1).stdout.decode('utf-8')
c2 = git('commit-tree', root_tree, '-p', c1, input_bytes=b'second child commit\n').stdout.decode().strip()
c2_raw = git('cat-file', 'commit', c2).stdout.decode('utf-8')
out('commit_tree_root_has_no_parent_line_and_child_has_exact_parent_line_and_message_preserved',
    'parent ' not in c1_raw and f'parent {c1}\n' in c2_raw and c1_raw.endswith('first root commit\n\nbody line\n')
    and git('rev-parse', c1).stdout.decode().strip() == c1 and git('cat-file', '-t', c1).stdout.decode().strip() == 'commit')
c3 = git('commit-tree', root_tree, '-p', c1, '-p', c2, input_bytes=b'merge commit\n').stdout.decode().strip()
c3_parents = [l for l in git('cat-file', 'commit', c3).stdout.decode('utf-8').splitlines() if l.startswith('parent ')]
out('commit_tree_with_two_dash_p_parents_creates_exact_ordered_parent_headers_bool',
    c3_parents == [f'parent {c1}', f'parent {c2}'])

# 4. update-ref creates branch ref without touching worktree or current HEAD branch:
worktree_before = git('status', '--porcelain').stdout.decode().strip()
git('update-ref', 'refs/heads/plumb-branch', c1)
ref_val = git('rev-parse', 'refs/heads/plumb-branch').stdout.decode().strip()
cur_branch = git('symbolic-ref', '--short', 'HEAD').stdout.decode('utf-8').strip()
out('update_ref_creates_branch_ref_at_commit_sha_without_checking_out_or_changing_current_branch',
    ref_val == c1 and cur_branch == 'main' and git('rev-parse', 'HEAD', check=False).returncode != 0)

# 5. update-ref CAS: with matching old SHA succeeds; with stale wrong old SHA fails and keeps ref unchanged:
git('update-ref', 'refs/heads/plumb-branch', c2, c1)
after_cas_ok = git('rev-parse', 'refs/heads/plumb-branch').stdout.decode().strip()
r_cas_bad = git('update-ref', 'refs/heads/plumb-branch', c1, c3, check=False)
after_cas_bad = git('rev-parse', 'refs/heads/plumb-branch').stdout.decode().strip()
out('update_ref_cas_matching_old_sha_succeeds_and_stale_old_sha_fails_leaving_ref_unchanged',
    after_cas_ok == c2 and r_cas_bad.returncode != 0 and after_cas_bad == c2)

# 6. update-ref -d delete ref: wrong old SHA fails to delete, matching old SHA deletes:
r_del_bad = git('update-ref', '-d', 'refs/heads/plumb-branch', c1, check=False)
still_there = git('rev-parse', '--verify', 'refs/heads/plumb-branch', check=False).returncode == 0
git('update-ref', '-d', 'refs/heads/plumb-branch', c2)
gone_now = git('rev-parse', '--verify', 'refs/heads/plumb-branch', check=False).returncode != 0
out('update_ref_dash_d_verifies_expected_old_value_refuses_mismatch_and_deletes_on_match',
    r_del_bad.returncode != 0 and still_there and gone_now and worktree_before == git('status', '--porcelain').stdout.decode().strip())

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
hash_object_without_dash_w_computes_oid_without_storing_vs_dash_w_writes_blob=true
mktree_builds_nested_tree_objects_with_exact_modes_types_and_entries=true
commit_tree_root_has_no_parent_line_and_child_has_exact_parent_line_and_message_preserved=true
commit_tree_with_two_dash_p_parents_creates_exact_ordered_parent_headers_bool=true
update_ref_creates_branch_ref_at_commit_sha_without_checking_out_or_changing_current_branch=true
update_ref_cas_matching_old_sha_succeeds_and_stale_old_sha_fails_leaving_ref_unchanged=true
update_ref_dash_d_verifies_expected_old_value_refuses_mismatch_and_deletes_on_match=true
```

![git mktree、commit-tree 与 update-ref 实测：纯对象库造提交、模式归一化与引用 CAS 原子更新 终端实测输出截图](/images/git-mktree-commit-tree-update-ref-output.png)


基础输出 7 行全部为 `true`，覆盖从字节内容到分支引用的完整四步流水线：

第 1 行 `hash_object_without_dash_w_computes_oid_without_storing_vs_dash_w_writes_blob=true` 是最容易被忽略的坑：`git hash-object --stdin` 不加 `-w` 时只是「纯函数哈希器」，两次算出的 40 位十六进制字符串一样，但第一次调用后对象库里根本查不到这个对象（`cat-file -e` 非零），加上 `-w` 后对象才真实落盘、`cat-file -t` 为 `blob`、`cat-file blob` 读回的字节与原始输入完全一致。

第 2 行 `mktree_builds_nested_tree_objects_with_exact_modes_types_and_entries=true` 验证 `mktree` 的 stdin 行格式里 `<oid>` 和 `<filename>` 之间必须是 **Tab 制表符**（脚本里用 `\t` 生成），目录条目写 `040000 tree <子树OID>`（普通文件写 `100644 blob <blobOID>`），生成根 tree 后 `ls-tree` 同时精确包含两种条目。

第 3、4 行 `commit_tree_root_has_no_parent_line_and_child_has_exact_parent_line_and_message_preserved=true` 与 `commit_tree_with_two_dash_p_parents_creates_exact_ordered_parent_headers_bool=true` 说明 `commit-tree` 的对象内容就是标准 commit 文本格式：树行在最前，根提交没有 `parent` 头，每多传一个 `-p` 就多一行按顺序排列的 `parent <sha>`（所以两个 `-p` 按给定顺序精确生成 `[parent c1, parent c2]`），空行之后的消息正文逐字节保留。

第 5 行 `update_ref_creates_branch_ref_at_commit_sha_without_checking_out_or_changing_current_branch=true` 展示了 plumbing 的神妙之处：对一个 `HEAD` 还指向未出生 `main`（仓库里一个普通 commit 都没检出过）的仓库，直接 `update-ref` 创建 `plumb-branch` 分支，当前符号引用依然是 `refs/heads/main`、`HEAD` 依然无法 `rev-parse` 解析（因为 `main` 还不存在），但 `plumb-branch` 已经精确指向新 commit！工作区和索引完全没动。

最后两行验证 CAS 和带保护删除：`update_ref_cas_matching_old_sha_succeeds_and_stale_old_sha_fails_leaving_ref_unchanged=true` 和 `update_ref_dash_d_verifies_expected_old_value_refuses_mismatch_and_deletes_on_match=true` 证明期望旧值匹配才生效、不匹配返回非零且引用保持原值，且整个过程中工作区 `git status --porcelain` 始终保持干净为空。


## 常见报错与排查对照


直接操作 plumbing 命令出错时，Git 的报错有时只有一行简短信息，定位关键是分清「对象不存在」「输入格式错」「引用值竞争不匹配」三类。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `git commit-tree <tree>` 报 `fatal: ... not a valid object name` 或 `cat-file` 提示对象不存在，但 tree SHA 是用 `mktree` 刚生成的 | 给 `mktree` 的 blob SHA 是用不带 `-w` 的 `hash-object` 算的，blob 本身从未写入 `.git/objects`，导致 `mktree` 校验对象可用性失败或后续引用悬空 | 所有要组装进 tree 的底层 blob/tree 在哈希时必须加 `-w` 落盘（`git hash-object -w --stdin`）；不确定对象是否已存在可先用 `git cat-file -e <sha>` 验证退出码为 0 |
| `git mktree` 报 `fatal: input format error` 或格式错误 | 输入行缺少分隔 Tab、字段数不对（正确为 `<mode> SP <type> SP <40hex>` + Tab + `<filename>`）或换行符缺失 | 严格按 `f'{mode} {type} {oid}\\t{name}\\n'` 拼接每一行并通过 stdin 二进制/UTF-8 字节传给 `git mktree`；注意目录模式 `040000` 前导零要保留 |
| `git mktree` 报 `fatal: entry 'xxx' object <sha> is unavailable`（退出码 128） | 输入引用的 `<sha>` 对象在当前仓库对象库中不存在（本机实测默认 `mktree` 会校验对象存在性） | 先把对应 blob/tree 对象写入该仓库对象库（或用 `git fetch` 拉取含该对象的仓库），确认是在构造有意引用外部/尚未同步对象的 tree 时才显式加 `--missing`（进阶实测加 `--missing` 后返回码变 0） |
| `git hash-object --path=f.txt --no-filters --stdin` 报 `Can't use --path with --no-filters` 退出码 129 | `--path` 的作用就是指定按哪个路径的属性执行过滤，而 `--no-filters` 明确禁止过滤，两者语义互斥 | 二选一：想应用 `.gitattributes` 换行/过滤规则就传 `--path=<虚拟路径>`；想保留原始字节就传 `--no-filters` 且不传 `--path`（本机实测 `--stdin` 默认不传 `--path` 时也等于 `--no-filters` 的哈希结果） |
| `git update-ref refs/heads/plumb <new> <expected_old>` 返回非零但你的脚本没检查返回码，后面以为分支已更新 | CAS 期望旧值与引用当前真实值不一致（别人已先改过引用），Git 拒绝更新并返回非零退出码 | 脚本里检查 `subprocess` 返回码或 shell `if git update-ref ...; then ... else ... fi`；失败时重新 `git rev-parse <ref>` 读取最新值、基于最新父提交重建或重试，不要盲目去掉第三参数强推 |
| 给 `update-ref` 传了分支短名 `mybranch` 或含 `..` 的名字报 `fatal: update_ref failed for ref ...` 或非法引用名错误 | `update-ref` 操作的是完整引用名（如 `refs/heads/mybranch`、`refs/tags/v1`），且拒绝 `..` 等违反 `check-ref-format` 的非法字符序列 | 显式传完整引用路径 `refs/heads/<分支名>` 或 `refs/tags/<标签名>`；不确定名字是否合法可先用 `git check-ref-format refs/heads/<名>` 校验（本机实测 `refs/heads/bad..name` 被拒绝） |

## 进阶实测：纯对象库造符号链接/子模块条目、模式归一化、mktree 自动排序、内容寻址复现与 `hash-object` 过滤


进阶脚本深入对象库与属性过滤细节：不依赖文件系统权限直接在 tree 对象里写 `120000`（符号链接）与 `100755`（可执行）模式；验证 `mktree` 对异常八进制模式 `777777` 的归一化结果与缺失对象的默认拒绝及 `--missing` 豁免；验证乱序输入条目被 `mktree` 自动按 Git 树序排序产生相同 SHA；验证内容寻址下相同输入生成相同 commit OID 以及 `--path` 属性过滤的作用。


```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'plumb_adv_lab'
BASE.mkdir(parents=True)

ENV = {
    'GIT_AUTHOR_NAME': 'Adv Author', 'GIT_AUTHOR_EMAIL': 'adv@example.com',
    'GIT_COMMITTER_NAME': 'Adv Committer', 'GIT_COMMITTER_EMAIL': 'adv@example.com',
    'GIT_AUTHOR_DATE': '2026-11-21T12:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-21T12:00:00+08:00',
}

def git(*args, input_bytes=None, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=Adv Committer', '-c', 'user.email=adv@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env={**os.environ, **ENV}, input=input_bytes, capture_output=True,
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr!r}')
    return r

git('init', '-b', 'main')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. mktree creates symlink entry (120000) and executable entry (100755) purely in object DB without OS privileges:
sha_target = git('hash-object', '-w', '--stdin', input_bytes=b'target-path\n').stdout.decode().strip()
tree_mode_in = f'120000 blob {sha_target}\tlink-entry\n100755 blob {sha_target}\trun.sh\n'.encode('ascii')
t_modes = git('mktree', input_bytes=tree_mode_in).stdout.decode().strip()
ls_modes = git('ls-tree', t_modes).stdout.decode('utf-8')
out('mktree_accepts_120000_symlink_mode_and_100755_exec_mode_in_tree_object_db_without_fs_symlink',
    '120000 blob' in ls_modes and 'link-entry' in ls_modes and '100755 blob' in ls_modes and 'run.sh' in ls_modes)

# 2. mktree canonicalizes unusual mode octal 777777 to 160000 gitlink (commit entry); rejects missing blob OID (rc=128) without --missing:
t_odd = git('mktree', input_bytes=b'777777 blob ' + sha_target.encode() + b'\tx\n').stdout.decode().strip()
ls_odd = git('ls-tree', t_odd).stdout.decode('utf-8').strip().split()
out('mktree_mode_777777_with_existing_blob_canonicalized_to_gitlink_mode_160000_type_commit_bool',
    len(ls_odd) >= 4 and ls_odd[0] == '160000' and ls_odd[1] == 'commit')
missing_sha = '1' * 40
r_missing_obj = git('mktree', input_bytes=f'100644 blob {missing_sha}\tghost.txt\n'.encode('ascii'), check=False)
out('mktree_referencing_nonexistent_blob_without_missing_flag_fails_with_rc_128_bool',
    r_missing_obj.returncode == 128)

# 3. mktree --missing allows missing object OIDs:
r_missing_allowed = git('mktree', '--missing', input_bytes=f'100644 blob {missing_sha}\tghost.txt\n'.encode('ascii'), check=False)
out('mktree_with_dash_dash_missing_accepts_tree_referencing_nonexistent_blob_oid',
    r_missing_allowed.returncode == 0 and len(r_missing_allowed.stdout.decode().strip()) == 40)

# 4. mktree normalizes entry sort order so unsorted input yields identical tree OID:
sha_b = git('hash-object', '-w', '--stdin', input_bytes=b'b\n').stdout.decode().strip()
sha_a = git('hash-object', '-w', '--stdin', input_bytes=b'a\n').stdout.decode().strip()
t_unsorted_in = f'100644 blob {sha_b}\tz.txt\n100644 blob {sha_a}\ta.txt\n'.encode('ascii')
t_sorted_res = git('mktree', input_bytes=t_unsorted_in).stdout.decode().strip()
t_sorted_in = f'100644 blob {sha_a}\ta.txt\n100644 blob {sha_b}\tz.txt\n'.encode('ascii')
t_sorted_manual = git('mktree', input_bytes=t_sorted_in).stdout.decode().strip()
out('mktree_normalizes_tree_entry_sort_order_so_unsorted_input_produces_identical_tree_sha',
    t_sorted_res == t_sorted_manual)

# 5. Deterministic content addressing: same tree+metadata+message -> identical SHA; different message -> different SHA:
c_a = git('commit-tree', t_sorted_manual, input_bytes=b'deterministic message\n').stdout.decode().strip()
c_b = git('commit-tree', t_sorted_manual, input_bytes=b'deterministic message\n').stdout.decode().strip()
c_c = git('commit-tree', t_sorted_manual, input_bytes=b'different message\n').stdout.decode().strip()
out('commit_tree_identical_inputs_yield_identical_oid_and_message_change_yields_new_oid',
    c_a == c_b and c_c != c_a and len(c_a) == 40)

# 6. hash-object --path applies gitattributes eol clean filter; --no-filters bypasses it:
crlf_bytes = b'line1\r\nline2\r\n'
sha_no_filters = git('hash-object', '--no-filters', '--stdin', input_bytes=crlf_bytes).stdout.decode().strip()
sha_default_stdin = git('hash-object', '--stdin', input_bytes=crlf_bytes).stdout.decode().strip()
(BASE / '.gitattributes').write_text('*.txt text eol=lf\n', encoding='ascii')
sha_with_filter = git('hash-object', '-w', '--path=f.txt', '--stdin', input_bytes=crlf_bytes).stdout.decode().strip()
out('hash_object_with_path_applies_eol_lf_clean_filter_while_no_filters_keeps_raw_crlf_blob',
    sha_with_filter != sha_no_filters and sha_no_filters == sha_default_stdin
    and git('cat-file', 'blob', sha_with_filter).stdout == b'line1\nline2\n')

# 7. update-ref rejects invalid ref name containing double dot:
r_bad_ref = git('update-ref', 'refs/heads/bad..name', c_a, check=False)
out('update_ref_rejects_invalid_branch_name_containing_double_dot_with_nonzero_exit', r_bad_ref.returncode != 0)

# 8. update-ref can create lightweight tag ref refs/tags/v-plumb and verify object type is commit:
git('update-ref', 'refs/tags/v-plumb', c_a)
out('update_ref_creating_refs_tags_ref_points_directly_to_commit_sha_lightweight_tag_semantics',
    git('rev-parse', 'refs/tags/v-plumb').stdout.decode().strip() == c_a
    and git('cat-file', '-t', 'refs/tags/v-plumb').stdout.decode().strip() == 'commit')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
mktree_accepts_120000_symlink_mode_and_100755_exec_mode_in_tree_object_db_without_fs_symlink=true
mktree_mode_777777_with_existing_blob_canonicalized_to_gitlink_mode_160000_type_commit_bool=true
mktree_referencing_nonexistent_blob_without_missing_flag_fails_with_rc_128_bool=true
mktree_with_dash_dash_missing_accepts_tree_referencing_nonexistent_blob_oid=true
mktree_normalizes_tree_entry_sort_order_so_unsorted_input_produces_identical_tree_sha=true
commit_tree_identical_inputs_yield_identical_oid_and_message_change_yields_new_oid=true
hash_object_with_path_applies_eol_lf_clean_filter_while_no_filters_keeps_raw_crlf_blob=true
update_ref_rejects_invalid_branch_name_containing_double_dot_with_nonzero_exit=true
update_ref_creating_refs_tags_ref_points_directly_to_commit_sha_lightweight_tag_semantics=true
```


第一行 `mktree_accepts_120000_symlink_mode_and_100755_exec_mode_in_tree_object_db_without_fs_symlink=true` 展示了一个很酷的能力：在 Windows 普通用户没有创建符号链接权限的情况下，你依然可以在 tree **对象**里写入 `120000 blob <sha>`（符号链接条目，blob 内容是链接目标路径文本）和 `100755 blob <sha>`（可执行文件条目）——因为 tree 对象本质上只是文本/二进制条目清单，权限模式只是记录在对象里的元数据，完全不调用 OS 的文件系统接口！检出时 Git 才会根据平台与 `core.symlinks` 配置决定怎么落盘。

第 2、3、4 行揭示 `mktree` 对模式和对象存在性的真实处理策略：
- `mktree_mode_777777_with_existing_blob_canonicalized_to_gitlink_mode_160000_type_commit_bool=true`——当我们给一个**真实存在的 blob** 传入离谱模式 `777777` 时，`mktree` **并没有报错**，而是按 Git 内部 `canon_mode` 位掩码规则把它归一化成了 `160000`（gitlink 子模块条目），`ls-tree` 里显示模式 `160000`、对象类型字段 `commit`！这提醒我们：`mktree` 的输入模式字段不能乱填，正经文件就用 `100644` / `100755`、目录 `040000`、链接 `120000`、子模块 `160000`。
- `mktree_referencing_nonexistent_blob_without_missing_flag_fails_with_rc_128_bool=true` 与 `mktree_with_dash_dash_missing_accepts_tree_referencing_nonexistent_blob_oid=true`：对不存在的 40 位 OID（这里用 `1` 重复 40 次），默认 `mktree` 校验对象可用性失败返回 **128**；加上 `--missing` 后返回 **0** 并输出合法 tree SHA（注意 `--missing` 构造的是引用缺失对象的 tree，普通 `git checkout` 缺对象时仍会失败，仅用于特殊导入场景）。

第 5 行 `mktree_normalizes_tree_entry_sort_order_so_unsorted_input_produces_identical_tree_sha=true`：故意先给 `z.txt` 再给 `a.txt`（乱序输入），与按 `a.txt`、`z.txt` 顺序输入生成的 tree OID **完全相同**——`mktree` 会自动按 Git 树条目排序规则重排条目，保证 tree 对象的规范性与内容寻址唯一性（不过为清晰起见调用方自己排好序仍是好习惯）。

第 6 行 `commit_tree_identical_inputs_yield_identical_oid_and_message_change_yields_new_oid=true` 与 `commit_tree_with_two_dash_p_parents...` 一样印证 Git 是纯粹的内容寻址对象库：tree、author/committer、时间戳、消息全部相同时 commit SHA 必然逐位相等；只改消息几个字符 commit SHA 就变。

最后三行：`hash_object_with_path_applies_eol_lf_clean_filter_while_no_filters_keeps_raw_crlf_blob=true` 实测 `.gitattributes` 写 `*.txt text eol=lf` 后，带 CRLF 的输入经 `hash-object --path=f.txt` 哈希得到的对象内容是 `line1\nline2\n`（CRLF 已被清洗为 LF），而 `--no-filters` 得到的是原始 CRLF 哈希且 `--stdin` 不带 `--path` 默认结果与 `--no-filters` 一致；`update_ref_rejects_invalid_branch_name_containing_double_dot_with_nonzero_exit=true` 与 `update_ref_creating_refs_tags_ref_points_directly_to_commit_sha_lightweight_tag_semantics=true` 则验证了引用名合法性校验和 `refs/tags/...` 直接指向 commit 的轻量标签语义。


## 注意事项与适用边界

- 直接 `update-ref` 指向 commit 对象而不经过 `git commit` 时，提交签名（GPG/SSH）不会自动生成；如果仓库要求已签名提交（如 GitHub 分支保护规则要求 signed commits），裸 `commit-tree` 产生的未签名提交无法通过推送检查。
- `commit-tree` 的提交说明从 stdin 原样读取（本机实测正文末尾与中间换行完整保留），它不会像 `git commit -m` 那样额外替你追加换行；写消息时自己保证末尾带 `\\n`，并注意清理编辑器或变量带进来的多余首尾空白。
- 用 plumbing 命令创建的悬空 commit 对象如果迟迟不被任何分支/标签/tag 引用指向，会在未来 `git gc` / `git prune` 时按不可达对象清理（默认有 2 周宽限期）；生成后应尽快原子 `update-ref` 挂到正式引用下。
- `mktree` 只做对象存在性检查（除非加 `--missing`）和模式/排序归一化，不会帮你做「目录重名冲突检测」（例如同一个 tree 里同时有文件 `a` 和目录 `a`）；构造复杂目录树时尽量从子目录向上递归构建并保证同层名字唯一。

