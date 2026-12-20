---
title: 'git reflog：找回被 reset 误删的提交与分支指针'
slug: git-reflog
summary: 'git reflog 记录 HEAD 每次移动历史，误 reset --hard 丢掉的提交可以从这里找回。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['git', 'git-workflow']
---

执行了 `git reset --hard HEAD~1` 把刚写好的提交回滚没了，或者误删了本地分支发现提交跟着不见了——先别慌，只要这些提交曾经在本地 HEAD 上出现过，`git reflog` 就能把它们找回来。

## reflog 是什么

`git log` 查看的是「提交之间的父子关系链」，而 `git reflog` 查看的是**本地 HEAD 指针的移动轨迹**：你每次 commit、checkout、reset、merge、rebase，Git 都会在本地的 reflog 日志里记下一行「指针从哪里移到了哪里」。它只存在于本地，不会推送到远程，默认保留 90 天（具体天数由 `gc.reflogExpire` 配置决定）。

## 实测记录：用 reflog 找回被 reset 抹掉的提交

先在测试仓库提交一个改动（`feat: upgrade to v2`），随后故意执行破坏性操作 `git reset --hard HEAD~1` 把它丢掉。只要曾经提交过，reflog 里就留有 HEAD 移动轨迹，可以顺着记录把分支指针拉回去。

```bash
git reset --hard HEAD~1
```

```text
HEAD is now at cd3bd0b feat: stable version
```

```bash
git reflog -3
```

```text
cd3bd0b reset: moving to HEAD~1
758d494 commit: feat: upgrade to v2
cd3bd0b commit (initial): feat: stable version
```

```bash
git reset --hard 758d494
```

```text
HEAD is now at 758d494 feat: upgrade to v2
```

```bash
cat app.js
```

```text
const version = 2;
```

![git reflog：找回被 reset 误删的提交与分支指针 终端实测输出截图](/images/git-reflog-output.png)

看这三行 `reflog` 记录就能定位救回点：

| reflog 记录（截取说明） | 代表的事件 | 操作意义 |
|---|---|---|
| `reset: moving to HEAD~1`（第一行） | 刚发生了硬回退，HEAD 移到了 `cd3bd0b` | 确认「事故就是这一步造成的」 |
| `commit: feat: upgrade to v2`（第二行，SHA `758d494`） | 回退之前 HEAD 所在的位置 | **这就是被误删提交的精确地址** |
| `commit (initial)`（第三行） | 更早一次初始化提交的位置 | 提供历史上下文 |

示例用 `git reset --hard <旧SHA>` 把当前分支拉了回去，`cat app.js` 验证内容恢复成了 `const version = 2;`。日常操作时如果你的工作区还有别的未提交改动，**更稳妥的写法是 `git switch -c rescue <旧SHA>`** 先拉一个救援分支，避免 `reset --hard` 误伤其他未提交文件。

另外记住边界：reflog 只保存**提交指针的移动历史**，如果你 `reset --hard` 丢掉的是从来没 `git add` 过的新代码，那部分没有 Git 对象备份，reflog 也救不回来。

## 恢复误删分支更安全的写法

如果只是误删了本地分支（例如 `git branch -D feature-x`），恢复时**优先建一个新分支指回原提交**，而不是在当前工作区直接硬重置：

```bash
# 从 reflog 里找到 feature-x 最后一次的提交 SHA
git reflog show feature-x   # 若分支已删，在完整 git reflog 里找对应 commit 信息

git switch -c feature-x <找到的旧SHA>
```

这样如果当前分支上有未提交改动，也不会被 `reset --hard` 连带清掉。

## 注意事项

- **`git reflog` 只能找回提交对象，救不回未提交的内容**：如果你 `git reset --hard` 时工作区还有没 `add` 也没 `commit` 的修改，那部分改动没有被 Git 存成对象，reflog 救不了。养成改大功能前先随手 commit 或 `git stash` 的习惯。
- **reflog 里的 `HEAD@{2}` 写法**：`HEAD@{1}` 代表「上一次 HEAD 所在的位置」，`HEAD@{2}` 是上上次。可以直接用 `git show HEAD@{1}` 查看刚才的位置，但别在脚本里硬编码数字，因为每做一次 Git 操作序号就会往前挪。
- **执行 `git gc --prune=now` 或清理脚本**会提前清掉没有分支引用的旧对象，找回操作要尽快做。
