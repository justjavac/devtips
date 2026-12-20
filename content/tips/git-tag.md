---
title: 'git tag：附注标签与轻量标签怎么选，发布版本用哪种'
slug: git-tag
summary: '正式发布用 git tag -a 附注标签（带说明和打标人），临时标记用轻量标签。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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

## 本机实测对比

在测试仓库里同时打一个轻量标签 `v1.0.0-light` 和一个附注标签 `v1.0.0`：

```bash
git tag v1.0.0-light
git tag -a v1.0.0 -m "Release 1.0.0 for production"
git tag -l -n1 "v1.0.0*"
git show --no-patch v1.0.0
```

本机实际输出：

```text
# git tag -l -n1 的输出（附注标签显示了自己的说明，轻量标签只能显示 commit 说明）：
v1.0.0          Release 1.0.0 for production
v1.0.0-light    unrelated append

# git show --no-patch v1.0.0 的开头：
tag v1.0.0
Tagger: DevTips Lab <lab@devtips.cn>

Release 1.0.0 for production
9b50e09 unrelated append
```

能清楚看到：`git tag -l -n1` 对附注标签显示的是我们写的标签说明 `Release 1.0.0 for production`，而对轻量标签显示的是它指向的 commit 说明 `unrelated append`；`git show` 则多出了独立的 `tag v1.0.0` 和 `Tagger:` 头信息。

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
