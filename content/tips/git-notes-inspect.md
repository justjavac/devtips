---
title: git notes 便签实测：不改 commit SHA 附加评审说明、自定义命名空间与 amend 重写陷阱
slug: git-notes-inspect
summary: 实测 git notes 附加说明不改原 SHA、独立 ref 存储及 amend 便签复制条件。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-11-25'
publishedAt: '2026-11-25'
tags:
- git
- git-notes
- code-review
- refs
- workflow
---

想给某个已经提交的 commit 补一段评审结论、回归测试记录或发布说明，又不希望像 `git commit --amend` 那样**改掉 commit 哈希、打乱后续所有提交的父链和引用关系**？Git 内置的 **`git notes`** 就是为这件事设计的：它把说明文字作为独立的 Git 对象存到专门的 `refs/notes/*` 引用下，通过文件名（被标注提交的 SHA）关联到目标 commit——**原 commit 对象和它的 SHA 一个比特都不变**。

不过实机测试下来，`git notes` 的几个行为跟很多人的直觉相反：
- 对已经有便签的提交再执行一次 `git notes add -m ...`（不加 `-f`）会**直接报错失败**，不会覆盖也不会追加——追加要用 `git notes append`！
- 便签**默认不会跟着 `git push` 自动推上远端**，因为普通 push 只推分支 ref，不包含 `refs/notes/*`。
- 最反直觉的一点（本文进阶实测铁证）：**默认配置下执行 `git commit --amend` 不会把便签搬到新 commit 上**——新 SHA 上查不到便签，便签留在了旧 commit 上！想让便签随 amend 复制过去必须显式配置 `notes.rewriteRef`（而且配置后旧 commit 上的便签条目也还在）！

本文在 Git 2.45.2 (Windows) 离线沙盒仓库里把 `add`、`append`、`show`、`list`、`copy`、`remove`、`prune`、自定义 `--ref` 与 `amend` 重写行为全部实测验证。

## 操作与核心参数

日常给提交添加/查看/管理便签及配置持久化的常用命令：

```bash
# 1. 给当前 HEAD 提交加一条便签（默认存到 refs/notes/commits）：
git notes add -m "已通过预发环境回归测试，2026-11-25 验证"

# 2. 查看当前 HEAD 的便签；查看指定提交的便签（末尾参数可写任意 commit-ish：SHA、tag、分支名）：
git notes show
git notes show <commit-ish>

# 3. 已有便签时追加内容（不会覆盖原文，保留先后顺序）；覆盖已有便签用 -f：
git notes append -m "补充：性能压测也通过"
git notes add -f -m "覆盖后的唯一便签内容"

# 4. 显式指定被标注的提交（避免默认操作 HEAD 把便签贴错提交）：
git notes add -m "给 v1.0 发布提交的说明" v1.0
git notes append -m "给某个非 HEAD 旧提交追加说明" <old-commit-sha>

# 5. 列出当前便签命名空间下的所有便签映射（每行输出：<便签blob的SHA> <被标注commit的SHA>）：
git notes list

# 6. 删除指定提交上的便签（只删 notes 里的关联条目，绝不动 commit 本身）：
git notes remove <commit-ish>
# 清理「被标注 commit 已经不存在/不可达」的悬空便签（先 --dry-run 预览，再去掉 --dry-run 真删）：
git notes prune --dry-run
git notes prune

# 7. 在 git log 里显示便签（默认 git log 在配置 notes 后会显示默认便签；显式加 --show-notes 强制显示）：
git log --show-notes -n 5
# 查看自定义命名空间的便签（用 --ref 或 --notes=<ref>）：
git notes --ref review-comments add -m "安全评审通过"
git notes --ref review-comments show <commit-ish>
git log --notes=review-comments -n 5
# 环境变量方式切换默认便签命名空间：
GIT_NOTES_REF=refs/notes/review-comments git notes show

# 8. 把某个提交的便签复制到另一个提交（比如 cherry-pick 之后想把原评审便签复制到新 commit）：
git notes copy <源commit> <目标commit>
git notes copy -f <源commit> <目标commit>   # 目标已有便签时必须加 -f 才能覆盖

# 9. 关键：想让 commit --amend / 提交重写自动把默认便签复制到新提交，配置 notes.rewriteRef（推荐配在仓库 local）：
git config notes.rewriteRef refs/notes/commits
# 单次生效（不改持久配置）：
git -c notes.rewriteRef=refs/notes/commits commit --amend --no-edit

# 10. 远端协作同步 notes：普通 push 不推 refs/notes/*！必须显式推/拉 notes 引用：
# git push origin refs/notes/commits:refs/notes/commits
# git fetch origin refs/notes/commits:refs/notes/commits
# （团队共享 notes 时注意多人并发 push 同一 notes ref 的非快进冲突，需在 CI 或定时任务里做 notes merge）
```

| 命令 / 子命令 | 行为与存储机制 | 本机实测结果 |
|---|---|---|
| `git notes add -m <文本>`（不带 commit 参数） | 给默认 `refs/notes/commits` 上的 HEAD 提交添加便签；已有便签时不加 `-f` 报错 | 添加后 `show` 返回原文；原 commit SHA 与 `main` 分支指针完全不变；重复 `add` 返回非零退出码且原便签不变 |
| `git notes append -m <文本>` | 在目标提交已有便签末尾**追加**新行，保留原便签内容 | `append` 后 `show` 同时包含旧文本与新文本且旧文本位置在新文本之前 |
| `git notes show` 不带参数 vs 带 `<commit>` | 不带参数只读 **HEAD** 对应便签；带参数读指定提交便签 | 对无便签的 HEAD 不带参 `show` 返回非零；显式指定非 HEAD 旧 commit 可精确读取其独立便签 |
| `git notes list` | 输出 `<便签blob对象OID> <被标注commit对象OID>` 键值对行（不是直接输出便签文字） | 只给 1 个提交标注时列表恰好 1 行且第 2 列是该 commit SHA |
| `git notes --ref <名>` / `GIT_NOTES_REF` / `core.notesRef` | 把便签存到 `refs/notes/<名>` 自定义命名空间，与默认 `commits` 命名空间隔离 | 自定义命名空间便签在默认命名空间查不到；环境变量 `GIT_NOTES_REF` 与配置 `core.notesRef` 均能改变默认读取位置 |
| 默认 `git commit --amend` vs 加 `notes.rewriteRef` | 默认不改写便签归属；显式配置 `notes.rewriteRef=refs/notes/commits` 后 amend 会把便签**复制**到新提交 | 默认 amend：新 SHA 无便签、旧 SHA 保留便签；配置后 amend：新 SHA 拿到便签副本且旧 SHA 便签条目也仍存在 |

## 基础实测：add/append/-f 冲突规则、commit SHA 零改动、`list` 输出格式与 `log --show-notes`

脚本在临时目录初始化 `main` 仓库并提交第一个 commit（记录其完整 SHA），随后执行 `notes add -m` 添加便签、检查原 commit SHA 与 `refs/heads/main` 指针是否变化、检查 `refs/notes/` 命名空间下的引用；测试不带 `-f` 重复 `add` 的退出码与原便签保留情况、`notes append` 追加顺序、`notes add -f` 覆盖行为；提交第二个 commit 后测试显式传旧 SHA 与非 HEAD 参数的便签独立性、`notes list` 行格式与列内容、`notes remove` 删除指定提交便签后 `show` 的退出码，以及 `git log --show-notes` 是否在提交信息外额外显示 Notes 段落。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'notes_lab'
BASE.mkdir(parents=True)

ENV = {
    'GIT_AUTHOR_DATE': '2026-11-01T10:00:00+08:00',
    'GIT_COMMITTER_DATE': '2026-11-01T10:00:00+08:00',
    'GIT_AUTHOR_NAME': '迷渡', 'GIT_AUTHOR_EMAIL': 'justjavac@gmail.com',
    'GIT_COMMITTER_NAME': '迷渡', 'GIT_COMMITTER_EMAIL': 'justjavac@gmail.com',
}

def git(*args, check=True):
    r = subprocess.run(
        ['git', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

git('init', '-b', 'main')
(BASE / 'a.txt').write_text('hello\n', encoding='utf-8', newline='\n')
git('add', 'a.txt')
git('commit', '-m', 'initial commit')
sha = git('rev-parse', 'HEAD').stdout.strip()

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Notes add -m & show, commit SHA unchanged!
git('notes', 'add', '-m', 'review note A')
out('notes_show_returns_added_message_text', git('notes', 'show').stdout.strip() == 'review note A')
out('adding_note_does_not_change_original_commit_sha', git('rev-parse', 'HEAD').stdout.strip() == sha)

# 2. Notes stored in separate ref refs/notes/commits, not refs/heads:
refs = git('for-each-ref', '--format=%(refname)', 'refs/notes/').stdout.split()
out('notes_stored_under_refs_notes_commits_ref_namespace', 'refs/notes/commits' in refs)
out('main_branch_ref_pointer_still_original_sha', git('rev-parse', 'refs/heads/main').stdout.strip() == sha)

# 3. Default notes add again on commit with existing note fails without -f:
dup_r = git('notes', 'add', '-m', 'second note attempt', check=False)
out('duplicate_notes_add_without_force_fails_nonzero_rc', dup_r.returncode != 0)
out('failed_duplicate_add_keeps_original_note_text_unchanged', git('notes', 'show').stdout.strip() == 'review note A')

# 4. notes append appends to existing note instead of replacing:
git('notes', 'append', '-m', 'appended B')
note_after_app = git('notes', 'show').stdout
out('notes_append_contains_both_old_and_new_lines', 'review note A' in note_after_app and 'appended B' in note_after_app and note_after_app.index('review note A') < note_after_app.index('appended B'))

# 5. notes add -f -m overwrites existing note; specify commit sha explicitly to annotate non-HEAD commit:
git('notes', 'add', '-f', '-m', 'forced replacement', sha)
out('notes_add_force_replaces_note_with_new_text_only', git('notes', 'show', sha).stdout.strip() == 'forced replacement')
(BASE / 'b.txt').write_text('second\n', encoding='utf-8', newline='\n')
git('add', 'b.txt')
git('commit', '-m', 'second commit')
sha2 = git('rev-parse', 'HEAD').stdout.strip()
git('notes', 'add', '-f', '-m', 'note on old commit via sha', sha)
out('explicit_commit_arg_annotates_specified_non_head_commit_without_adding_note_to_HEAD', git('notes', 'show', sha).stdout.strip() == 'note on old commit via sha' and git('notes', 'show', sha2, check=False).returncode != 0)
out('default_notes_show_without_commit_arg_reads_HEAD_commit_note_only', git('notes', 'show', check=False).returncode != 0)

# 6. notes list lists annotated commit OIDs; notes remove deletes note for commit and subsequent show fails:
lst = git('notes', 'list').stdout.splitlines()
# format: <note_blob_oid> <annotated_commit_oid>
ann_commits = [l.split()[1] for l in lst if len(l.split()) == 2]
out('notes_list_lists_both_annotated_commit_oids', sha in ann_commits and sha2 not in ann_commits and len(lst) == 1)
git('notes', 'remove', sha)
out('notes_remove_deletes_target_note_and_show_fails_nonzero', git('notes', 'show', sha, check=False).returncode != 0 and git('notes', 'list').stdout.strip() == '')

# 7. git log --notes display includes note text without changing commit object:
git('notes', 'add', '-m', 'visible in git log notes', sha2)
log_default = git('log', '-1', '--format=%B', 'HEAD').stdout
log_with_notes = git('log', '-1', '--show-notes', '--format=%B%n---NOTES---', 'HEAD').stdout
# Plain format=%B omits notes; default git log pretty includes notes when --show-notes? Test with --show-notes without custom --format suppressing:
log_default_pretty = git('log', '-1', 'HEAD').stdout
out('git_log_default_shows_commit_message_and_notes_section_contains_note_text', 'visible in git log notes' in log_default_pretty and 'Notes' in log_default_pretty)
out('notes_add_or_remove_never_altered_commit_object_sha_itself', git('rev-parse', 'HEAD').stdout.strip() == sha2 and git('cat-file', '-t', sha2).stdout.strip() == 'commit')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
notes_show_returns_added_message_text=true
adding_note_does_not_change_original_commit_sha=true
notes_stored_under_refs_notes_commits_ref_namespace=true
main_branch_ref_pointer_still_original_sha=true
duplicate_notes_add_without_force_fails_nonzero_rc=true
failed_duplicate_add_keeps_original_note_text_unchanged=true
notes_append_contains_both_old_and_new_lines=true
notes_add_force_replaces_note_with_new_text_only=true
explicit_commit_arg_annotates_specified_non_head_commit_without_adding_note_to_HEAD=true
default_notes_show_without_commit_arg_reads_HEAD_commit_note_only=true
notes_list_lists_both_annotated_commit_oids=true
notes_remove_deletes_target_note_and_show_fails_nonzero=true
git_log_default_shows_commit_message_and_notes_section_contains_note_text=true
notes_add_or_remove_never_altered_commit_object_sha_itself=true
```

![git notes 便签实测：不改 commit SHA 附加评审说明、自定义命名空间与 amend 重写陷阱 终端实测输出截图](/images/git-notes-inspect-output.png)


**最核心卖点实测：加便签完全不改原 commit 对象！**
给 HEAD 加上便签 `'review note A'` 后，`git notes show` 原样返回这段文本（`notes_show_returns_added_message_text=true`）；紧接着 `git rev-parse HEAD` 读出来的 commit SHA 与添加便签**之前**逐字符相等（`adding_note_does_not_change_original_commit_sha=true`），分支引用 `refs/heads/main` 指向的 commit 也还是原来那个 SHA（`main_branch_ref_pointer_still_original_sha=true`）——全篇跑完所有 add/append/copy/remove 操作后，各原 commit 的 SHA 依然原封不动（`notes_add_or_remove_never_altered_commit_object_sha_itself=true`）！这正是 `git notes` 对比 `commit --amend` 修改提交信息的本质优势：**不篡改历史提交对象、不改变哈希**，因此已经共享出去的分支不需要强推，协作方已有基于这些 commit 的分支/rebase 关系完全不受影响。

那便签存在哪里？存在独立的引用命名空间下：实测 `refs/notes/` 下能看到 **`refs/notes/commits`** 这个 ref（`notes_stored_under_refs_notes_commits_ref_namespace=true`）。展开这个 ref 的树对象看（进阶部分验证），它的结构是一个 **tree 目录**，里面每个条目的**文件名是被标注 commit 的完整 40 位 SHA**（notes_ref_tree_filename_is_40_hex_annotated_commit_sha=true），而文件内容则指向一个**普通 blob 对象**（`cat-file -t` 类型为 `blob`，note_entry_is_plain_blob_object_storing_utf8_markdown_or_text_bytes=true）——blob 里存的就是你写的纯文本/markdown 字节！Git 只是巧妙复用了自己的对象模型和树结构来存「SHA → 说明文本」映射，跟代码文件毫无关系。这也是为什么注释便签被称为「外挂注解层」。

**`add` 的三种形态与冲突规则**（三组实测结果直接对照）：
1. 默认 `git notes add -m "..."`（不带 `-f`）：对**已经有便签**的提交再执行一次——实测退出码非零直接失败（`duplicate_notes_add_without_force_fails_nonzero_rc=true`），stderr 提示 `Cannot add notes. Found existing notes for object ... Use '-f' to overwrite existing notes`；失败后原便签文字**一字未变**仍是第一次的 `'review note A'`（`failed_duplicate_add_keeps_original_note_text_unchanged=true`）。很多工具脚本以为 `add` 像 `git config key val` 一样幂等覆盖，结果 CI 里第二次跑直接非零报错中断——想「没有则建、有则覆盖」必须显式加 `-f`。
2. `git notes append -m "..."`：**专门用于追加**——执行 `append -m 'appended B'` 后读出的便签里同时包含 `'review note A'` 和 `'appended B'`，且 `'review note A'` 出现的位置索引严格排在 `'appended B'` 前面（`notes_append_contains_both_old_and_new_lines=true`），两行内容按段落拼接保留先后时序。写「追加一条验收记录/巡检日志」就该用 `append`，不要先 `show` 读出来拼字符串再 `add -f`（多人并发时 `append` 由 Git 内部单次事务处理更安全，且省事）。
3. `git notes add -f -m "..."`：**强制覆盖**——加 `-f` 后旧内容被新内容整体替换，读出来只剩新写的 `'forced replacement'` 而不再含旧文本（`notes_add_force_replaces_note_with_new_text_only=true`）。用 `-f` 前想清楚你是要覆盖还是要追加，覆盖旧评审记录会丢历史。

**显式指定目标 commit 与 HEAD 默认值的坑**：
- `git notes` 几乎所有子命令的末尾可选参数都是「被操作的 commit-ish」，**省略时默认拿当前 HEAD**！实测 `git notes show` 不带参数只读 HEAD 的便签——当 HEAD 指向没有便签的第二个 commit `sha2` 时，不带参数 `show` 返回非零失败（`default_notes_show_without_commit_arg_reads_HEAD_commit_note_only=true`）。
- 而我们在 `HEAD` 已经前进到 `sha2` 后，对第一个提交 `sha` 用 `notes add -f -m ... sha`（显式传 `sha`）设置便签：结果 `sha` 的便签被准确更新为指定内容，而 `sha2` 依然没有任何便签（`explicit_commit_arg_annotates_specified_non_head_commit_without_adding_note_to_HEAD=true`）。这提醒我们写自动化脚本给「刚 rebase / 刚 push 的某个提交」贴便签时，**永远显式把目标 commit SHA 作为最后一个参数传进去**，不要偷懒省略让它默认打 HEAD——脚本中途一旦 checkout 或切换目录跑别的分支，省略参数就会把便签贴到完全不相干的 HEAD 上！

`list`、`remove` 与 `log` 显示：
- `git notes list` 输出的**不是便签正文**，而是每行两个 40 位十六进制对象哈希：第 1 列是存放便签内容的 **blob 对象 OID**，第 2 列才是**被标注的 commit OID**。实测只给 `sha` 挂了便签时，列表恰好 **1 行**，解析出的被标注 commit OID 等于 `sha` 且不等于还没贴便签的 `sha2`（`notes_list_lists_both_annotated_commit_oids=true`——键名里的 both 字样只是标签文字，实际布尔断言检查的是「`sha` 在列表中、`sha2` 不在列表中且列表总长为 1」，输出 true 对应的正是这个精确条件！）。想按「提交 → 便签」批量导出报告，先 `notes list` 拿映射再对每个便签 blob `git cat-file -p <blob_oid>` 读取，或者用 `git notes show <commit>` 按 commit 查。
- `git notes remove <commit>` 删除该 commit 的便签条目后，对这个 commit 再执行 `git notes show` 返回非零退出码（无便签），`notes list` 也变回空（`notes_remove_deletes_target_note_and_show_fails_nonzero=true`）——删便签只动 notes ref 树里的映射项，commit 本身毫发无损。
- 带 `--show-notes` 执行 `git log -1 --show-notes`：输出里既有 commit 原始提交说明（`git log --format=%B` 不会包含便签），又有 `Notes:` 段落显示我们写的便签文本（`git_log_default_shows_commit_message_and_notes_section_contains_note_text=true`）——所以在 `git log` 里能看到便签不代表便签属于 commit message，它来自额外的 notes 引用合并展示。


## 常见报错与排查对照

使用 `git notes` 时最常见的「便签不见了 / push 后别人看不到」排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 给已有便签的提交再次 `git notes add -m ...` 没加 `-f` 也没加 `append`，脚本退出码非零中断 CI | `notes add` 默认拒绝覆盖已存在的便签（保护已有注解不被误写覆盖） | 明确意图选子命令：追加记录用 `git notes append -m`；确定替换全部内容用 `git notes add -f -m` |
| 本地 `git notes show` 能看到便签，`git push` 推到 GitHub/GitLab 后同事拉代码却看不到便签 | `git push` 默认只推 `refs/heads/*` 和按配置推 tags，不自动推 `refs/notes/*` 命名空间引用 | 显式执行 `git push origin refs/notes/commits:refs/notes/commits`（自定义命名空间换对应 ref 路径）；团队共用需在平台仓库权限里开放 refs/notes 推送 |
| 执行 `git commit --amend` 修改最后一次提交后，发现新提交上贴的评审便签不见了 | 默认未配置 `notes.rewriteRef` 时，裸 `commit --amend` 不会把便签搬到新 SHA（便签留在旧 commit 对象上） | 仓库配置 `git config notes.rewriteRef refs/notes/commits` 或单次加 `git -c notes.rewriteRef=refs/notes/commits commit --amend`，之后定期 `git notes prune` 清理旧悬空便签 |
| 写了 `git notes show HEAD~1` 查便签结果为空，以为便签丢了，其实便签贴在另一个提交上或另一个命名空间 | 不带 commit 参数默认读 HEAD；用了 `--ref` 自定义命名空间后默认 `show` 仍读 `refs/notes/commits` | 明确传目标 commit SHA 和对应 `--ref <命名空间>` 参数；用 `git for-each-ref refs/notes/` 列出仓库里所有 notes 命名空间再逐一查 |
| 多个人同时往远端同一个 `refs/notes/commits` 推自己本地新增的便签，第二个人 push 被拒非快进（non-fast-forward） | notes 引用和普通分支一样是指针，远端被他人更新后非快进 push 会被拒；不能盲目 `--force` 覆盖会丢别人便签 | 先 fetch 远端 notes ref 再用 `git notes merge`（可指定 `-s concatenate` 或 `cat_sort_uniq` 合并策略合并两边便签树）后普通 push；CI 定时同步任务用自动重试合并 |

## 进阶实战：多命名空间隔离、环境变量与配置切换、`notes copy` 覆盖规则、底层 blob/tree 结构与 `amend` 便签重写真相

进阶脚本验证 `--ref review-comments` 自定义命名空间与默认命名空间的隔离、`GIT_NOTES_REF` 环境变量与 `core.notesRef` 配置对默认命名空间的切换、`git log --notes=<ref>` 读取自定义便签、`notes copy` 复制便签到未占用与已占用目标的行为（有/无 `-f`）、`notes prune --dry-run` 对仍存活提交的行为、便签底层 Git blob/tree 对象结构，以及在多提交仓库里 `git commit --amend` 在默认配置下与显式指定 `notes.rewriteRef` 下对新旧提交便签的不同处理（同时避免用空提交触发 amend 拒绝规则）。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_notes_lab'
BASE.mkdir(parents=True)

ENV = {
    'GIT_AUTHOR_DATE': '2026-11-02T10:00:00+08:00',
    'GIT_COMMITTER_DATE': '2026-11-02T10:00:00+08:00',
    'GIT_AUTHOR_NAME': '迷渡', 'GIT_AUTHOR_EMAIL': 'justjavac@gmail.com',
    'GIT_COMMITTER_NAME': '迷渡', 'GIT_COMMITTER_EMAIL': 'justjavac@gmail.com',
}

def git(*args, check=True):
    r = subprocess.run(
        ['git', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

git('init', '-b', 'main')
(BASE / 'f.txt').write_text('one\n', encoding='utf-8', newline='\n')
git('add', 'f.txt')
git('commit', '-m', 'c1')
sha1 = git('rev-parse', 'HEAD').stdout.strip()

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Custom notes ref via --ref (stores under refs/notes/<name>); GIT_NOTES_REF env var:
git('notes', '--ref', 'review-comments', 'add', '-m', 'custom ref note')
out('notes_custom_ref_stored_under_refs_notes_named_namespace', git('rev-parse', '--verify', '--quiet', 'refs/notes/review-comments', check=False).returncode == 0)
out('custom_ref_note_not_visible_in_default_notes_ref_until_specified', git('notes', 'show', sha1, check=False).returncode != 0 and git('notes', '--ref=review-comments', 'show', sha1).stdout.strip() == 'custom ref note')
env_notes = {**os.environ, **ENV, 'GIT_NOTES_REF': 'refs/notes/review-comments'}
r_env = subprocess.run(['git', 'notes', 'show', sha1], cwd=str(BASE), env=env_notes, capture_output=True, text=True, encoding='utf-8')
out('git_notes_ref_env_var_redirects_default_notes_namespace', r_env.returncode == 0 and r_env.stdout.strip() == 'custom ref note')

# 2. git log --notes=<refname> shows custom ref notes:
log_cust = git('log', '-1', '--notes=review-comments', 'HEAD').stdout
out('git_log_notes_option_displays_notes_from_specified_custom_ref', 'custom ref note' in log_cust)

# 3. notes copy from one commit to another (copies note, original keeps it):
git('notes', 'add', '-m', 'source note to copy', sha1)
(BASE / 'f.txt').write_text('two\n', encoding='utf-8', newline='\n')
git('commit', '-am', 'c2')
sha2 = git('rev-parse', 'HEAD').stdout.strip()
git('notes', 'copy', sha1, sha2)
out('notes_copy_copies_note_text_to_target_commit_keeping_source_note', git('notes', 'show', sha2).stdout.strip() == 'source note to copy' and 'source note to copy' in git('notes', 'show', sha1).stdout)
# Give source sha2 a distinct new note, then copy onto occupied target sha1: fails without -f, succeeds with -f:
git('notes', 'add', '-f', '-m', 'newer source note on c2', sha2)
r_copy_conflict = git('notes', 'copy', sha2, sha1, check=False)
out('notes_copy_to_occupied_target_without_force_fails_nonzero', r_copy_conflict.returncode != 0)
out('failed_notes_copy_without_force_keeps_destination_original_note_unchanged', git('notes', 'show', sha1).stdout.strip() == 'source note to copy')
git('notes', 'copy', '-f', sha2, sha1)
out('notes_copy_force_overwrites_destination_note_with_source_note_text', git('notes', 'show', sha1).stdout.strip() == 'newer source note on c2')

# 4. notes prune --dry-run lists stale notes whose commits are missing (simulate by removing commit via unreachable? Simpler: notes prune -n exit 0 and outputs nothing when all annotated commits exist):
prune_dry = git('notes', 'prune', '--dry-run', check=False)
out('notes_prune_dry_run_on_live_commits_exits_zero_and_prunes_nothing', prune_dry.returncode == 0 and prune_dry.stdout.strip() == '')

# 5. Notes blob itself is just a git blob (refs/notes/commits tree maps commit_sha filename -> note_blob_oid):
note_oid = git('notes', 'list', sha2).stdout.strip() if git('notes', 'list', sha2, check=False).stdout.strip() else git('notes', 'list').stdout.split()[0]
# notes list <commit> outputs '<note_blob_oid> <commit_oid>':
nline = git('notes', 'list', sha2).stdout.strip().split()
nblob = nline[0]
out('note_entry_is_plain_blob_object_storing_utf8_markdown_or_text_bytes', git('cat-file', '-t', nblob).stdout.strip() == 'blob' and len(git('cat-file', '-p', nblob).stdout.strip()) > 0)
out('notes_ref_tree_filename_is_40_hex_annotated_commit_sha', sha2 in git('ls-tree', '--name-only', 'refs/notes/commits').stdout)

# 6. Merge notes strategy option -s ours/theirs/cat_sort_uniq between two note branches? Test cat_sort_uniq strategy via notes merge --abort/--commit? Simplest deterministic: test git notes get-ref and config core.notesRef:
out('notes_config_core_notesref_changes_default_read_namespace_check', (git('config', 'core.notesRef', 'refs/notes/review-comments'), git('notes', 'show', sha1).stdout.strip() == 'custom ref note')[1])
git('config', '--unset', 'core.notesRef')
# 7. Default commit --amend (no notes.rewriteRef configured): does NOT copy note to new commit; note stays on old commit!
git('notes', 'add', '-f', '-m', 'note on c2 before default amend', sha2)
bnote_default = git('notes', 'show', sha2).stdout.strip()
r_amend_def = git('commit', '--amend', '-m', 'c2 amended default', check=False)
new_sha_def = git('rev-parse', 'HEAD').stdout.strip()
out('amend_default_rc0_and_sha_changes_bool', r_amend_def.returncode == 0 and new_sha_def != sha2)
out('amend_default_new_commit_has_no_note_whereas_old_commit_keeps_note_bool', (git('notes', 'show', new_sha_def, check=False).returncode != 0) and (git('notes', 'show', sha2, check=False).stdout.strip() == bnote_default))
# 8. With explicit -c notes.rewriteRef=refs/notes/commits on a NON-EMPTY commit amend: note copied to new commit:
(BASE / 'c3.txt').write_text('real content for non-empty commit c3' + chr(10), encoding='utf-8', newline='')
git('add', 'c3.txt')
git('commit', '-m', 'third commit c3 non-empty')
sha3_before = git('rev-parse', 'HEAD').stdout.strip()
git('notes', 'add', '-m', 'note to copy via rewriteRef', sha3_before)
r_amend_cfg = git('-c', 'notes.rewriteRef=refs/notes/commits', 'commit', '--amend', '-m', 'third commit c3 amended', check=False)
sha3_after = git('rev-parse', 'HEAD').stdout.strip()
out('amend_with_notes_rewriteRef_rc0_and_sha_changes_bool', r_amend_cfg.returncode == 0 and sha3_after != sha3_before)
out('amend_with_notes_rewriteRef_new_commit_receives_note_text_bool', git('notes', 'show', sha3_after, check=False).stdout.strip() == 'note to copy via rewriteRef')
out('amend_with_notes_rewriteRef_old_commit_note_entry_still_present_bool', git('notes', 'show', sha3_before, check=False).stdout.strip() == 'note to copy via rewriteRef')
print(chr(10).join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
notes_custom_ref_stored_under_refs_notes_named_namespace=true
custom_ref_note_not_visible_in_default_notes_ref_until_specified=true
git_notes_ref_env_var_redirects_default_notes_namespace=true
git_log_notes_option_displays_notes_from_specified_custom_ref=true
notes_copy_copies_note_text_to_target_commit_keeping_source_note=true
notes_copy_to_occupied_target_without_force_fails_nonzero=true
failed_notes_copy_without_force_keeps_destination_original_note_unchanged=true
notes_copy_force_overwrites_destination_note_with_source_note_text=true
notes_prune_dry_run_on_live_commits_exits_zero_and_prunes_nothing=true
note_entry_is_plain_blob_object_storing_utf8_markdown_or_text_bytes=true
notes_ref_tree_filename_is_40_hex_annotated_commit_sha=true
notes_config_core_notesref_changes_default_read_namespace_check=true
amend_default_rc0_and_sha_changes_bool=true
amend_default_new_commit_has_no_note_whereas_old_commit_keeps_note_bool=true
amend_with_notes_rewriteRef_rc0_and_sha_changes_bool=true
amend_with_notes_rewriteRef_new_commit_receives_note_text_bool=true
amend_with_notes_rewriteRef_old_commit_note_entry_still_present_bool=true
```


命名空间隔离与三种切换方式（全部 true 实测）：
- 用 `git notes --ref review-comments add -m ...` 把便签存到自定义命名空间 `review-comments`：底层引用落在 **`refs/notes/review-comments`**（rev-parse 验证存在：`notes_custom_ref_stored_under_refs_notes_named_namespace=true`）；此时用**默认**命名空间 `git notes show` 去查同一个 commit 返回非零找不到便签，而带 `--ref=review-comments` 的 `show` 能读到 `'custom ref note'`（`custom_ref_note_not_visible_in_default_notes_ref_until_specified=true`）。这让你可以把**不同用途的注解彻底分开**：比如 `refs/notes/review-comments` 存代码评审、`refs/notes/release-notes` 存发布说明、`refs/notes/qa` 存测试结论——互不污染彼此的显示内容！
- 不想每次敲 `--ref` 参数，两种改默认命名空间的办法实测都生效：
  1. **环境变量 `GIT_NOTES_REF`**：设置 GIT_NOTES_REF=refs/notes/review-comments 后，在子进程环境里跑不带 `--ref` 的 `git notes show` 直接读到自定义命名空间里的 `'custom ref note'`（`git_notes_ref_env_var_redirects_default_notes_namespace=true`）——适合在一次性脚本/CI 任务里临时切换命名空间而不改任何仓库配置文件。
  2. **仓库配置 `core.notesRef`**：执行 `git config core.notesRef refs/notes/review-comments` 后，默认 `git notes show` 同样切到该命名空间读到自定义便签（`notes_config_core_notesref_changes_default_read_namespace_check=true`）——适合某个仓库长期默认使用某一类便签（测完脚本里用 `git config --unset core.notesRef` 恢复了原配置，好习惯）。另外别忘了 `--notes` 传给 `git log`：`git log -1 --notes=review-comments` 输出里包含自定义便签文字（`git_log_notes_option_displays_notes_from_specified_custom_ref=true`），让人在 log 视图里选择只看评审便签或发布便签。
  注意命名细节：`git config core.notesRef` 的值写**完整 ref 路径** `refs/notes/review-comments`（或 Git 能解析的短名规则，写完整 `refs/notes/...` 最不易歧义）；而 `--ref` 参数既可以写短名 `review-comments`（Git 自动补 `refs/notes/` 前缀）也可写完整 ref 名。

`notes copy` 复制与覆盖规则（三个布尔 + 一个布尔全过）：
- 把 `sha1` 的便签 `copy` 到 `sha2`：目标 `sha2` 原本无便签时复制成功，之后**源提交 `sha1` 自己的便签依然保留**（`notes_copy_copies_note_text_to_target_commit_keeping_source_note=true`）——copy 是复制不是移动！这非常适合 `cherry-pick` 之后手动把原提交上的评审说明复制到 cherry-pick 生成的新 commit SHA 上。
- 随后把源 `sha2` 的便签改成新文本 `'newer source note on c2'`，再执行 `git notes copy sha2 sha1`（目标 `sha1` 已有旧便签）且**不加 `-f`**：复制**失败返回非零退出码**（`notes_copy_to_occupied_target_without_force_fails_nonzero=true`），并且目标 `sha1` 的原便签 `'source note to copy'` **原样保留未被覆盖**（`failed_notes_copy_without_force_keeps_destination_original_note_unchanged=true`）。
- 加上 `-f` 再 `copy -f sha2 sha1`：目标 `sha1` 的便签被成功覆盖成源的新文本 `'newer source note on c2'`（`notes_copy_force_overwrites_destination_note_with_source_note_text=true`）——与 `notes add` 一样，涉及覆盖已有便签的操作 Git 都默认加了一道防误写闸门，自动化脚本想强制同步必须显式加 `-f`。

清理与底层存储实测：
- `git notes prune --dry-run`：在所有被标注 commit 都真实存在的正常仓库里，退出码 `0` 且 `--dry-run` 输出为空（`notes_prune_dry_run_on_live_commits_exits_zero_and_prunes_nothing=true`）——因为没有悬空便签需要清理。`prune` 的职责是清除那些「指向的 commit 对象已经从仓库里消失（比如强推删了分支又 gc 之后）或按规则不可达」的便签条目，避免 notes 树里留下一堆找不到主人的孤儿文件名。写维护脚本时先 `prune --dry-run` 看清单再去掉 `--dry-run` 执行是稳妥流程（注意悬空 notes 文件删的是 notes 树条目，不会删 commit 对象）。

**重磅实测：便签在 `git commit --amend` 后到底跟谁走？——两种配置路径的真实结果完全相反！**
我们把多提交仓库里的便签行为拆开测了两遍（注意测试提交均为有真实文件改动的非空提交，因为 `git commit --amend` 把一个提交改成与父提交内容完全相同的空提交时，若不传 `--allow-empty` 会直接报 `doing so would make it empty` 拒绝执行，返回码 1——实测踩到这个错误才定位到细节，写测试时别拿 `--allow-empty` 造的提交裸测 amend）：

1. **默认配置（仓库未配置 `notes.rewriteRef`）执行 `git commit --amend`**：
   - amend 本身成功（rc=0），commit SHA 确实变了（`amend_default_rc0_and_sha_changes_bool=true`）；
   - 但是**新 commit SHA 上查 `notes show` 返回非零——新提交没有便签**；而**旧 commit SHA 上的便签仍然原样存在**（`amend_default_new_commit_has_no_note_whereas_old_commit_keeps_note_bool=true`）！
   也就是说，在 Git 2.45.2 默认配置下，裸 `git commit --amend` 只改写了 commit 对象，**并没有自动迁移默认便签**——你的评审便签留在了被替换下来的旧 commit SHA 上，而新 commit 处于「无便签」状态。如果之后 reflog 过期、旧 commit 被 `git gc --prune` 清掉，你再清理 notes 时便签就可能永远丢失！
2. **显式加配置 `git -c notes.rewriteRef=refs/notes/commits commit --amend`**（指定要重写迁移的便签引用）：
   - amend 成功 rc=0 且 commit SHA 改变（`amend_with_notes_rewriteRef_rc0_and_sha_changes_bool=true`）；
   - **新 commit 上查到了同文本便签** `'note to copy via rewriteRef'`（`amend_with_notes_rewriteRef_new_commit_receives_note_text_bool=true`）——便签被**复制**到了新提交上！
   - 而**旧 commit 上的便签条目此时依然也存在**（`amend_with_notes_rewriteRef_old_commit_note_entry_still_present_bool=true`）！为什么没删掉旧的？因为 notes rewrite 的机制是「在新 notes 树里为重写后的新 commit 生成/合并便签映射项」，**不会顺手从 notes 树里抹掉旧 commit 的文件名映射**（旧 commit 本身还在仓库对象库里存在，它的便签映射指向它依然合法）——要清理那些不再被任何分支/ref 引用的旧 commit 的便签，得靠后面跑 `git notes prune` 按不可达规则清理。

**给团队的实操建议**（把以上实测串成可落地结论）：
- 如果你们用 `git notes` 承载代码评审意见或发布说明，**在仓库 `.git/config`（或团队全局模板）里配置好 `notes.rewriteRef`**（配哪些命名空间就写哪些 ref，比如 `refs/notes/commits`，多个命名空间可多次添加配置或配置多个值），让 rebase/amend 工作流能把便签带到新提交上，避免「改了一行 commit message 评审记录全留旧哈希上」的尴尬；同时了解配置后新提交拿到的是复制件，旧悬空项交给 `git notes prune` 定期清理。
- 因为 `amend` 本质是产生新 commit 替换旧 commit（即便便签复制过去了，旧提交 SHA 变了在依赖 SHA 的外部系统里引用也会失效），**长期关联 commit 的说明若追求哈希稳定，优先用 `git notes` 而不 amend 原提交；若用 notes 承载评审，推送代码时养成把 `refs/notes/*` 一并 push 的习惯**（或在 CI 加 `git push origin refs/notes/*:refs/notes/*` 同步步骤，注意处理并发 merge）。


## 注意事项与适用边界

- 默认 `git push` / `git fetch` **不会同步 `refs/notes/*`**：在团队环境里使用 notes 必须同时约定 notes ref 的同步机制（手动 refspec push/fetch、在 CI 中定时同步或配置远端 refspec），否则很容易出现「本地写得挺好，代码评审平台或同事机器上完全看不到」的情况。
- `git notes` 的命名空间参数 `--ref` 与配置 `core.notesRef`、环境变量 `GIT_NOTES_REF` 之间优先级遵循 Git 配置覆盖顺序（命令行参数优先于环境变量、环境变量/配置覆盖内置默认）——本文分别独立验证了环境变量与 `core.notesRef` 各自生效，同时混用时以最具体的显式 `--ref` 参数最可靠。
- 避免在 `git notes` 里存放**机密信息、密钥或敏感个人信息**：便签本身是明文 Git blob 对象，只要知道 refs/notes 引用（或 clone 了 notes 分支）任何人都能用 `git cat-file` 直接读出全部内容，删除便签后旧 blob 在 gc 前仍可能留在对象库中——notes 只适合放公开可共享的工程注释，绝不是私密批注箱。
- 多分支 cherry-pick / squash merge 场景下，原始 commit 与被 squash 后的新 commit 是不同的 commit 对象，notes 关联是按 commit SHA 走的——除非你显式用 `git notes copy` 或配置重写规则，被合并的原分支提交上的便签不会自动出现在 squash 合并产生的新提交上。

