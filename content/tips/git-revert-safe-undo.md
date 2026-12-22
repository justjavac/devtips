---
title: 'git revert：用反向提交安全撤销改动，不改写已推送的历史'
slug: git-revert-safe-undo
summary: 'git revert 生成一个反向新提交来撤销旧改动，提交总数增加但历史不被改写。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
tags: ['git', 'git-workflow']
---
团队协作里最常见的撤代码需求是：某笔已经 push 到远程分支的提交出了问题，想把它撤掉。这时候**不要用 `git reset --hard` 回退历史再强推**——那会把别人已经拉取过的提交抹掉。正确做法是 `git revert`：**新提交一笔「反向补丁」**，把指定提交改过的内容原样改回去，但完整保留原来的提交记录。

## 与 reset 的本质区别

| 对比项 | `git reset`（回退指针） | `git revert`（反向撤销） |
|---|---|---|
| 历史记录 | 抹掉或移动指针，后续提交可能消失 | **原历史全部保留**，多出一笔撤销提交 |
| 提交总数 | 减少或不变 | **增加 +1**（每 revert 一笔就多一笔） |
| 改写已推送分支 | 需要 `--force`，影响协作者 | **正常 `git push` 即可，无需强推** |
| 适用场景 | 仅限自己本地还没推的提交 | 已经推到共享分支/远程分支的正式撤销 |

## 本机实测：撤销中间一笔提交，保留前后提交

在临时仓库里按顺序提交 3 笔：

1. `feat: base module`（新建 `base.txt`）；
2. `feat: experimental draft module`（新建实验文件 `draft-feature.txt`）——**这笔就是要撤掉的**；
3. `docs: add project readme`（新建 `readme.md`）。

我们撤销中间那笔（第 2 笔），看日志记录和磁盘上的文件变化：

`git revert` 基本命令格式：

```bash
# 撤销指定提交（不加 --no-edit 会弹出编辑器让你确认或修改默认的 Revert 提交说明）
git revert --no-edit <要撤销的提交SHA>
```

```bash
git log --oneline   # revert 前：3 笔提交
```

```text
00c122d docs: add project readme
e50bf9a feat: experimental draft module
47cd310 feat: base module
```

```bash
git revert --no-edit e50bf9a
```

```text
[main 1618abd] Revert "feat: experimental draft module"
 Date: Tue Dec 22 19:32:50 2026 +0800
 1 file changed, 1 deletion(-)

1618abd Revert "feat: experimental draft module"
00c122d docs: add project readme
e50bf9a feat: experimental draft module
47cd310 feat: base module
当前文件: base.txt, readme.md（draft-feature.txt 已被撤销删除）
```

![git revert：用反向提交安全撤销改动，不改写已推送的历史 终端实测输出截图](/images/git-revert-safe-undo-output.png)

## 结果解读：3 笔变 4 笔，中间那笔内容被精准去掉

看 `git log --oneline` 的对比：

- revert 之前是 3 笔提交；执行后最顶上多了一笔 `Revert "feat: experimental draft module"`（提交说明默认就是被撤销提交的说明前加 `Revert "`），**总提交数从 3 变成了 4**；
- 最底下最早的 `base module` 和后来的 `docs: add project readme` **两笔历史原封不动留在那里**；
- 检查磁盘文件：`draft-feature.txt` 已被删除，`base.txt` 和 `readme.md` 完好保留。执行完这条 revert 后，就像从来没有引入过那个实验文件一样，但历史里完整记录了「引入过 → 后来撤销了」的全过程，非常清晰可追溯。

因为这次是干净无冲突自动完成（用了 `--no-edit` 跳过编辑器），接下来如果这是远程分支，直接 `git push origin main` 正常推上去就行了，完全不影响其他协作者。

## 什么时候 revert 也会遇到冲突？

**如果你要撤销的不是最新一笔，而且后续的提交又修改了「同一行代码」，revert 反向打补丁时上下文对不上，同样会产生合并冲突。**（比如本次原测试里我先试了一次在加了 `debug` 的文件上再 revert 改同一区域的早期提交，就触发了 `CONFLICT (content)`。）

触发冲突时流程跟普通合并冲突完全一致：

```bash
# 1. 打开冲突文件解决 <<<<<<< 标记，决定保留的正确代码
# 2. 标记已解决
git add <已解决文件>
# 3. 继续完成这次 revert（会创建那笔 Revert 提交）
git revert --continue

# 如果中途想放弃这次撤销，一键回到 revert 前
git revert --abort
```

## 进阶用法：一次撤销连续多笔提交

想撤销从 `A` 到 `B` 的一整段提交（按从新到旧的顺序反打补丁），可以用区间写法（注意两点：**两点区间默认不包含起点 A**，要含起点用 `A^`；多个 revert 加 `-n`（`--no-commit`）先把所有反向改动累积到暂存区、最后统一只生成一笔撤销提交，避免中间产生一大堆零碎 Revert 记录）：

```bash
# 将 <起始前一笔>..<结束一笔> 这段提交的所有改动一次性合并成一笔撤销提交
git revert -n <起点SHA>^..<终点SHA>
git commit -m "revert: roll back feature batch"
```
