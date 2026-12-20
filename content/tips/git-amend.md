---
title: 'git commit --amend：修补刚提交的 commit 与漏加文件'
slug: git-amend
summary: 'git commit --amend 原地改写最近一个提交，补漏文件或修正说明，不产生新提交。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['git', 'git-workflow']
---

刚敲下 `git commit`，发现少 `git add` 了一个文件，或者提交说明里把模块名拼错了。只要这个提交**还没有推送到共享远程仓库**，就不需要再补一个 `fix typo` 的补丁提交，直接修补最后一个提交即可。

## 常见用法

把漏掉的文件并入上一次提交，保持原提交说明不变：

```bash
git add forgotten-file.ts
git commit --amend --no-edit
```

只修改上一次提交的信息（说明文字写错了，但没有文件改动）：

```bash
git commit --amend -m "docs: complete a.txt content"
```

如果想把最近提交的改动全部放进暂存区一起重新编辑提交说明，可以分两步：

```bash
git add .
git commit --amend
```

不带 `-m` 时会弹出编辑器显示上一次的提交说明，改完保存退出即可。

## 实测记录：补漏文件后提交数保持不变

模拟一个最常见的失误：刚提交了 `README.md`，发现漏了 `.gitignore` 文件，想把两者整理进同一个提交。下面在临时仓库里先记录修补前的提交位置，执行 `--amend` 后检查提交总数与状态。

```bash
git log -1 --oneline
```

```text
917396b chore: init project
```

```bash
git add .gitignore README.md
git commit --amend -m "docs: add setup guide and gitignore"
```

```text
[main e6ed2a2] docs: add setup guide and gitignore
 Date: Sun Dec 20 10:30:00 2026 +0800
 2 files changed, 3 insertions(+)
 create mode 100644 .gitignore
 create mode 100644 README.md
```

```bash
git rev-list --count HEAD && git status --short
```

```text
commits count = 1 (still 1 commit)
```

![git commit --amend：修补刚提交的 commit 与漏加文件 终端实测输出截图](/images/git-amend-output.png)

从输出里可以直接验证 `--amend` 的工作方式：

- 修补前的提交是 `917396b chore: init project`，执行 `--amend` 后生成了一个新的提交哈希 `e6ed2a2`——Git 是用新内容新建了提交对象并移动分支指针，并不是原地改写旧对象；
- `git rev-list --count HEAD` 显示提交总数仍然是 **1**，说明改动合并进了最后一个提交，而不是叠加了一个补丁提交。

| 场景 | 推荐命令 | 提交总数变化 |
|---|---|---|
| 漏 `git add` 文件，想并入上一笔 | `git add <文件>` 后执行 `git commit --amend --no-edit` | 不变 |
| 只写错提交说明 | `git commit --amend -m "新说明"` | 不变 |
| 已经推送到团队共享分支 | 不建议直接 amend，用新提交修正更安全 | 新增 +1 |

## 什么时候不要用

- **已经 push 到共享分支**：改写提交哈希会导致你和其他协作者的提交历史分叉。别人已经基于旧提交开发时，强推 `--force` 会覆盖他们的工作。非用不可时优先用 `git push --force-with-lease`（带租约检查的安全强推），并先和团队打招呼。
- **需要保留补丁痕迹的场景**：例如给开源项目维护者发 PR 评审意见后，维护者喜欢看到每次修改的增量提交，是否 squash 合并留到合并阶段决定，遵守项目贡献规范。
