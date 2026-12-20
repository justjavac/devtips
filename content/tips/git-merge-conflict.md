---
title: 'git merge 冲突处理：看懂冲突标记并干净收场'
slug: git-merge-conflict
summary: 'merge 出现 CONFLICT 时读懂 <<<<<<< 标记，add 后 commit，或 --abort 回退。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['git', 'git-workflow', 'troubleshooting']
---

merge（或 pull）碰到冲突不是 Git 坏了，而是两边改了同一个位置，Git 不敢替你猜哪边对。搞懂冲突文件里的四行标记和三条收尾命令，就不用一遇到冲突就紧张。

## 实测记录：超时配置冲突与冲突标记的完整形态

构造了一个线上很常见的配置冲突：主干把请求超时时间改成 45 秒，热修分支把它改成 60 秒，两边改的都是 `config.json` 的同一个键。执行 `git merge hotfix-timeout` 后冲突立即触发（命令返回码为 1），下面同时展示了合并命令的终端输出与冲突文件的实际内容。

```powershell
git merge hotfix-timeout
```

```text
Auto-merging config.json
CONFLICT (content): Merge conflict in config.json
Automatic merge failed; fix conflicts and then commit the result.

config.json 内容：
<<<<<<< HEAD
{"timeout": 45}
=======
{"timeout": 60}
>>>>>>> hotfix-timeout
```

![git merge 冲突处理：看懂冲突标记并干净收场 终端实测输出截图](/images/git-merge-conflict-output.png)

对照冲突文件的上下两段就能看懂该改哪里：

| 标记区间 | 文件里显示的内容 | 来自哪边 |
|---|---|---|
| `<<<<<<< HEAD` 与 `=======` 之间 | `{"timeout": 45}` | 你当前所在的分支（`main`） |
| `=======` 与 `>>>>>>> hotfix-timeout` 之间 | `{"timeout": 60}` | 正在合进来的分支（`hotfix-timeout`） |

这次与简单新增文件冲突不同，两边改的是同一个键，所以显示的是 `CONFLICT (content)` 而不是 `add/add`。处理方法是用编辑器删掉 `<<<<<<<`、`=======`、`>>>>>>>` 三行标记，保留你需要的超时值（或改成一个新的合理值如 50），然后执行 `git add config.json` 和 `git commit --no-edit` 完成合并。

如果刚开始合并就发现合错了分支、冲突太多不想继续，执行 `git merge --abort`（上面测试脚本结尾就是用它干净还原测试仓库的）——只要还没 commit 合并结果，它能 100% 恢复到合并前的状态。

## 读懂冲突标记的四个部分

```text
<<<<<<< HEAD
choice main          ← 当前所在分支（HEAD）的内容
=======              ← 分隔线
choice A             ← 正在合进来的分支（conflict-a）的内容
>>>>>>> conflict-a   ← 合进来的分支名标识
```

你可以只留 `HEAD` 那段，只留对方那段，或者**把两段手动改成一段新的逻辑**。最终文件里**绝对不能残留** `<<<<<<<`、`=======`、`>>>>>>>` 这三类标记本身。

## 解决与收场的完整流程

```bash
# 1. 随时查看还有哪些文件处于未解决状态（Unmerged paths）
git status

# 2. 编辑完所有冲突文件、删掉冲突标记后，把它们标记为「已解决」
git add m.txt
# 如果有多处冲突一起改完了，检查后再 add
git status

# 3. 完成合并提交（不带 -m 会沿用默认 Merge 提交说明）
git commit --no-edit
```

### 不想合了：一键回到合并前

如果合并刚开始就发现合错了分支、冲突比预想多得多，或者改乱了想推倒重来：

```bash
git merge --abort
```

`git merge --abort` 会把分支指针、暂存区和工作区**全部恢复到执行 `git merge` 之前的状态**（只要你在 merge 之前没有未提交的重要改动——这也是 merge 前要求工作区干净的原因）。这个命令只在「合并尚未 commit」时有效，一旦已经 `git commit` 完成合并，再想撤就要用 `git reset --hard ORIG_HEAD`（或 reflog）回退了。

## 实用排查小技巧

```bash
# 只看发生冲突的代码块差异，过滤掉普通 diff 干扰
git diff

# 分别查看我们这边 / 共同祖先 / 对方那边的版本（三阶段对比）
git show :1:m.txt    # 共同祖先 base
git show :2:m.txt    # 我们（ours / HEAD）
git show :3:m.txt    # 他们（theirs / 合入分支）
```

如果项目已经在用 IDE（VS Code、JetBrains 等），它们内置的「合并编辑器（Merge Editor）」底层识别的也是这几行标记，但强烈建议**先看懂文本标记本身**，这样在任何纯终端环境（包括 SSH 到 Linux 服务器）遇到冲突都能独立解决。
