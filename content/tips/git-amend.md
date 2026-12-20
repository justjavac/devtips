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

## 本机实测验证

在一个干净的测试仓库中，先提交 `line1`，随后补入 `line2` 并执行 `--amend`：

```bash
git commit --amend -m "docs: complete a.txt content"
git log -1 --stat
```

本机实际输出如下，可以看到提交后**只有一个提交记录**，文件改动合并到了同一个提交里：

```text
commit 096f89b79f8427b15a83c4104dce60ef36513bf7
Author: DevTips Lab <lab@devtips.cn>

    docs: complete a.txt content

 a.txt | 2 ++
 1 file changed, 2 insertions(+)
```

同时注意：修补前原提交哈希是 `25e13e7`，修补后变成了 `096f89b`。这说明 `--amend` 并不是在原提交对象上原地修改，而是**创建了一个新提交对象并让分支指针指向它**，原提交成为没有分支引用的悬空对象。

## 什么时候不要用

- **已经 push 到共享分支**：改写提交哈希会导致你和其他协作者的提交历史分叉。别人已经基于旧提交开发时，强推 `--force` 会覆盖他们的工作。非用不可时优先用 `git push --force-with-lease`（带租约检查的安全强推），并先和团队打招呼。
- **需要保留补丁痕迹的场景**：例如给开源项目维护者发 PR 评审意见后，维护者喜欢看到每次修改的增量提交，是否 squash 合并留到合并阶段决定，遵守项目贡献规范。
