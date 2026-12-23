---
title: 'git tag：附注标签与轻量标签怎么选，发布版本用哪种'
slug: git-tag
summary: '正式发布用 git tag -a 附注标签（带说明和打标人），临时标记用轻量标签。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['git', 'git-workflow']
---

给版本打 tag 有两种完全不同的类型：**附注标签（annotated）** 和 **轻量标签（lightweight）**。两者名字都叫 tag，底层存储对象却不同，发布正式版本时推荐用附注标签。

## 两种标签的区别

| 特性 | 附注标签 `git tag -a` | 轻量标签 `git tag` |
|---|---|---|
| Git 中的对象 | 独立的 **tag 对象** | 只是指向某个 commit 的**引用指针** |
| 包含信息 | 标签名、打标签的人（Tagger）与邮箱、**时间戳**、标签说明文字，还可带 GPG 签名 | 只有标签名和指向的 commit 哈希，不记谁在何时打的 |
| `git show <tag>` 显示 | 显示打标人信息、说明文字，再显示该提交 | 直接显示 commit 内容，看不到独立标签元信息 |
| 推荐用途 | **正式发版（v1.0.0 等）**、里程碑归档 | 本地临时标记一个位置方便回跳 |

## 常用命令

```bash
# 给当前 HEAD 打附注标签并写说明（-a 不可省，省略会生成轻量标签）
git tag -a v1.2.0 -m "Release 1.2.0: add batch export"

# 给历史上的某个提交补打标签（比如上周漏打 tag 的提交）
git tag -a v1.1.0 9b50e09 -m "Backfill tag for release 1.1.0"

# 轻量标签（临时打个书签用）
git tag backup-before-refactor

# 查看标签，并显示第一行说明（-n1）
git tag -l -n1 "v1.*"

# 推单个标签到远程 / 推送所有本地新标签
git push origin v1.2.0
git push origin --tags
```

## 实测对比：`git tag -l -n1` 下两种标签显示的说明不同

在同一个提交上分别打一个轻量标签 `v1.0-light` 和一个附注标签 `v1.0.0`（带 `-m` 说明），然后用 `git tag -l -n1` 列出它们的标签名和第一行描述：

```powershell
git tag v1.0-light; git tag -a v1.0.0 -m "Release 1.0.0 stable"
git tag -l -n1
```

```text
v1.0-light      feat: release candidate
v1.0.0          Release 1.0.0 stable
```

![git tag：附注标签与轻量标签怎么选，发布版本用哪种 终端实测输出截图](/images/git-tag-output.png)

两行输出直接暴露了两种标签在 Git 存储上的本质区别：

- 轻量标签 `v1.0-light` 后面显示的是 **`feat: release candidate`**——那是它指向的 **commit 说明**，因为轻量标签只是一个指向 commit 的引用名，自己不带任何说明文字；
- 附注标签 `v1.0.0` 后面显示的是 **`Release 1.0.0 stable`**——那是我们 `-m` 写给标签的**标签说明**，因为附注标签是一个独立的 tag 对象，额外记录了标签说明、打标签的人（Tagger）和时间戳。

正式发版推荐用附注标签的原因正在于此：别人 clone 仓库后 `git show v1.0.0` 能看到「是谁在什么时间为什么打了这个版本」以及附带的版本发布说明，而轻量标签只给一个光秃秃的指针。临时在本地打个书签方便回跳时用轻量标签就够了。

推送标签时别忘了：普通 `git push` 默认只推分支不推新标签，要么显式 `git push origin v1.0.0`，要么用 `git push --tags`（或在本地配置 `push.followTags true` 自动推附注标签）。

## 删除与改名注意事项

标签不像分支，远程上的 tag **默认会被人当成不可变发布快照**，打错了尽量在 push 之前处理：

```bash
# 推送前删除本地标签，重新打
git tag -d v1.2.0
git tag -a v1.2.0 -m "Release 1.2.0: corrected"

# 如果已经推到了远程，还需要删除远程标签（谨慎！已有人拉取的不会自动同步删除）
git push origin :refs/tags/v1.2.0
```

- **不要反复移动同一个版本号标签**：比如把 `v1.2.0` 删了指向新 commit 再推。下游基于旧 tag 哈希构建的产物和你新 tag 对不上，包管理器锁定的版本完整性哈希也会报错。修 bug 发版请递增到 `v1.2.1`。
- **裸 `git push` 默认不带新标签**：打完 tag 只执行 `git push` 经常发现远程没有标签。要么显式 `git push origin v1.2.0`，要么配置 `git config push.followTags true` 自动带上指向已推送提交的附注标签。

## 常见报错与排查对照

两种标签的区别不止「多一行说明」，它们在 Git 对象库里就是两种不同类型的对象，推送、比对和签名行为都不一样：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| CI 脚本里直接比对 `git rev-parse v1.0.0` 是否等于某个 commit SHA，附注标签永远不相等！ | 附注标签（-a）本身是一个 `tag` 类型的 Git 对象（有自己的对象哈希、tagger 信息、说明文字，再指向 commit）；轻量标签只是一个指向 commit 的分支式引用。`git cat-file -t` 实测轻量标签返回 `commit`、附注标签返回 `tag` | 在脚本里要拿「标签指向的提交 SHA」，统一写 `git rev-parse 'v1.0.0^{}'`（`^{}` 表示递归解引用标签对象直到拿到 commit）——本机实测 `v-ann-1.0^{}` 与目标 commit SHA 精确相等（`yes`），而 `v-ann-1.0` 本身的 SHA 不等于 commit SHA（`no`） |
| 执行 `git push --follow-tags` 后，发现自己本地打的轻量标签没有被推到远端仓库 | `--follow-tags` 的推送规则是「只把指向本次推送提交（或其祖先）的**附注标签**顺带推上去」，它刻意跳过轻量标签——下方本地 bare 远端实测 `--follow-tags` 只推上了 `v-ann-1.0` 和 `v-ann-1.1`，两个 `v-light` 都没上去 | 正式发布版本一律用附注标签（`git tag -a`），这样 `git push --follow-tags` 就能既推代码又只推正式标签，不会把本地随手打的临时轻量测试标记污染到远端 |
| 用 `git push origin --tags` 把本地一堆测试标签（test-123、tmp-tag、删掉的旧版标签）全推到了 GitHub，远端 tag 列表大乱 | `--tags` 是无差别推送本地所有 `refs/tags/*` 下的标签到远端（轻量+附注全推），不会像 `--follow-tags` 那样做筛选 | 日常推送代码尽量只写 `git push --follow-tags` 或指定推单个标签 `git push origin v1.2.0`；已在远端推错标签用 `git push origin --delete <标签名>` 或 `git push origin :refs/tags/<标签名>` 删除远端标签（下方第 4 步实测远端计数归零而本地标签不受影响） |
| 用 `git checkout v-ann-1.0` 切到附注标签后处于 detached HEAD（分离头指针）状态，直接在上面改代码 commit 后切走就找不到了 | 标签指向的是历史固定提交而不是可移动的分支指针，Git 允许你切到标签查看代码但会把 HEAD 置于 detached 状态 | 只是编译验证历史版本 detached HEAD 完全没问题（不修改或临时改后用 stash 存走）；如果要在该版本基础上修 bug 并留提交，先 `git switch -c hotfix-from-v1.0.0 v1.0.0` 从标签拉一个正式分支再提交 |
| 标签已经推到远端，发现版本号打错了（比如把 v1.0.1 打到了 v1.0.0 名字上），删掉重打后同事 `git pull` 本地还是旧 tag | Git 的 tag 一旦发布就被视为不可变引用：远端删除重推同名 tag 后，别人本地已有同名 tag 时普通 `git fetch` / `git pull` **不会覆盖更新本地已有标签**（防止发布包被悄悄掉包） | 最佳实践是发新版本号（如 v1.0.1）而不是原地改已发布 tag；万不得已必须重打时，提前通知团队执行 `git fetch --tags --force` 强制刷新本地标签，并在 CI/构建平台清掉旧版本号构建缓存（制品仓库通常也不允许同版本覆盖上传！） |

## 进阶实战：标签对象哈希解剖与 `--follow-tags` / `--tags` 推送内容实测

脚本在本地 bare 远端仓库上打了 2 个轻量标签（`v-light-1.0`、`v-light-1.1`）和 2 个附注标签（`v-ann-1.0`、`v-ann-1.1`），分别落在两笔不同提交上。先用 `git cat-file -t`、`git rev-parse` 与 `git for-each-ref` 解剖四种标签的对象属性，再依次测试 `git push --follow-tags` 和 `git push --tags` 推到远端后到底有哪些标签，最后验证删除远端标签命令的作用边界。

```bash
set -euo pipefail
exec 2>&1
export GIT_PAGER=cat PAGER=cat
export GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=core.hooksPath
export GIT_CONFIG_VALUE_0=/dev/null
export GIT_AUTHOR_NAME="Lab Author"
export GIT_AUTHOR_EMAIL="author@example.com"
export GIT_COMMITTER_NAME="Lab Committer"
export GIT_COMMITTER_EMAIL="committer@example.com"
export LC_ALL=C
WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"
git init --bare -q -b main remote.git
git clone -q remote.git repo
cd repo
git config --local commit.gpgsign false

echo base > app.txt
git add app.txt
git commit -q -m "feat: base for v1"
C1=$(git rev-parse HEAD)
git push -q origin main

git tag v-light-1.0
git tag -a v-ann-1.0 -m "Release 1.0 annotated" "$C1"

git commit -q --allow-empty -m "feat: next work for v1.1"
C2=$(git rev-parse HEAD)
git tag v-light-1.1
git tag -a v-ann-1.1 -m "Release 1.1 annotated" "$C2"
git push -q origin main

echo "== 1. 对象类型与 ^{} 解引用：附注标签本身是独立 Git 对象 =="
echo "light_object_type=$(git cat-file -t v-light-1.0) ann_object_type=$(git cat-file -t v-ann-1.0)"
echo "ann_ref_itself_sha_equals_commit=$([ "$(git rev-parse v-ann-1.0)" = "$C1" ] && echo yes || echo no) ann_deref_sha_equals_commit=$([ "$(git rev-parse 'v-ann-1.0^{}')" = "$C1" ] && echo yes || echo no)"
git for-each-ref refs/tags --format='tag=%(refname:short) type=%(objecttype) tagger=[%(taggername)] target_commit=%(*objectname)' | while IFS= read -r l; do
  short_line=$(echo "$l" | sed -E 's/target_commit=[0-9a-f]{12}[0-9a-f]*/target_short_commit=.../')
  echo "  $(echo "$l" | sed -E 's/tag=([^ ]+) type=([^ ]+) tagger=\[([^]]*)\].*/name=\1 type=\2 tagger=[\3]/')"
done

echo "== 2. --follow-tags 只推附注标签到远端，轻量标签被自动跳过！ =="
git push -q --follow-tags origin main
REMOTE_TAGS=$(git ls-remote --tags origin | awk '{print $2}' | sed 's|refs/tags/||' | grep -v '\^{}' | sort | paste -sd ',' -)
echo "remote_tags_after_follow_tags=[$REMOTE_TAGS]"
echo "$REMOTE_TAGS" | grep -q "v-ann-1.0"
echo "$REMOTE_TAGS" | grep -q "v-ann-1.1"
if echo "$REMOTE_TAGS" | grep -q "v-light"; then
  echo "unexpected lightweight tag pushed by follow-tags" >&2
  exit 1
fi
echo "lightweight_tags_skipped_by_follow_tags=True"

echo "== 3. --tags 会把所有本地标签（含轻量标签）全推上去 =="
git push -q origin --tags
REMOTE_TAGS_ALL=$(git ls-remote --tags origin | awk '{print $2}' | sed 's|refs/tags/||' | grep -v '\^{}' | sort | paste -sd ',' -)
echo "remote_tags_after_tags_flag=[$REMOTE_TAGS_ALL]"
echo "$REMOTE_TAGS_ALL" | grep -q "v-light-1.0"

echo "== 4. 删除远端标签（只删本地 bare 测试远端，验证对称 refspec） =="
git push -q origin :refs/tags/v-light-1.1
LEFT_AFTER_DEL=$(git ls-remote --tags origin refs/tags/v-light-1.1 | wc -l | tr -d ' ')
echo "remote_light_1.1_after_delete_count=$LEFT_AFTER_DEL local_tag_still_exists=$(git tag -l v-light-1.1 | wc -l | tr -d ' ')"
[ "$LEFT_AFTER_DEL" -eq 0 ]
echo "ALL_ASSERTIONS_PASSED"
```

将脚本丢进全新临时目录执行（git 2.45.2.windows.1（本地 bare 远端仓库，实测 tag 对象类型、^{} 解引用与推送行为）），返回码 0，实测控制台输出整理如下：

```text
warning: You appear to have cloned an empty repository.
== 1. 对象类型与 ^{} 解引用：附注标签本身是独立 Git 对象 ==
light_object_type=commit ann_object_type=tag
ann_ref_itself_sha_equals_commit=no ann_deref_sha_equals_commit=yes
  name=v-ann-1.0 type=tag tagger=[Lab Committer]
  name=v-ann-1.1 type=tag tagger=[Lab Committer]
  name=v-light-1.0 type=commit tagger=[]
  name=v-light-1.1 type=commit tagger=[]
== 2. --follow-tags 只推附注标签到远端，轻量标签被自动跳过！ ==
remote_tags_after_follow_tags=[v-ann-1.0,v-ann-1.1]
lightweight_tags_skipped_by_follow_tags=True
== 3. --tags 会把所有本地标签（含轻量标签）全推上去 ==
remote_tags_after_tags_flag=[v-ann-1.0,v-ann-1.1,v-light-1.0,v-light-1.1]
== 4. 删除远端标签（只删本地 bare 测试远端，验证对称 refspec） ==
remote_light_1.1_after_delete_count=0 local_tag_still_exists=1
ALL_ASSERTIONS_PASSED
```

第 1 步的对象解剖结果一目了然：`light_object_type=commit` 而 `ann_object_type=tag`；`ann_ref_itself_sha_equals_commit=no`（附注标签引用本身存的是 tag 对象的 SHA），`ann_deref_sha_equals_commit=yes`（加上 `^{}` 解引用后等于目标提交 SHA）——以后写 CI 校验 tag 对应的 commit 一定要用 `'vX.Y.Z^{}'` 写法。`git for-each-ref` 输出里只有附注标签的 `tagger` 列有值（`tagger=[Lab Committer]`），轻量标签的 `tagger` 为空（`[]`），这也是脚本批量识别「哪些是正式附注标签」的依据（可以按 `%(objecttype)` 是否为 `tag` 过滤）。第 2 步 `git push --follow-tags origin main` 推完后远端标签列表实测为 `[v-ann-1.0,v-ann-1.1]`，两个轻量标签被自动跳过（`lightweight_tags_skipped_by_follow_tags=True`）——这让 `--follow-tags` 成为日常发布比 `--tags` 安全得多的默认选项。第 3 步改用 `--tags` 后，远端标签立刻变成 4 个（`v-ann-1.0,v-ann-1.1,v-light-1.0,v-light-1.1`），轻量标签全被推上去了。第 4 步 `git push origin :refs/tags/v-light-1.1`（空源 refspec 推送到目标引用即删除该引用）让远端该标签数量变成 `0`，而本地标签仍存在（`local_tag_still_exists=1`）——本地与远端删除互不影响。

## 实战取舍：什么时候用这个方法，什么时候换

轻量标签只是「起个名字的提交指针」，附注标签才是完整可留档的发布对象；发布软件包请固定用附注标签。

- 正式发布版本（要打 zip 包、触发 CI 发布流水线）：用 `git tag -a vX.Y.Z -m "说明"` 附注标签，包含打标人、日期与说明，支持签名，且能被 `--follow-tags` 自动推送。
- 平时本地临时做个记号方便回跳（类似个人书签，从不 push）：轻量标签足够轻便，`git tag tmp-before-refactor` 一行就打好了。
- 推送代码时只想把指向本次提交的正式附注标签带上：用 `git push --follow-tags`，避免 `--tags` 把本地临时测试标签一股脑推到远端仓库。
- CI 或脚本里要拿 tag 对应的提交 SHA 做产物命名/比对：统一写 `git rev-parse 'v1.2.3^{}'` 解引用，避免附注标签 tag 对象哈希与 commit SHA 不相等导致判断失败。
