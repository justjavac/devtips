---
title: 'git stash -u：把未跟踪新文件一起藏起来，切分支不被污染'
slug: git-stash-include-untracked
summary: 'git stash 默认不带未跟踪文件，加 -u 连新建未 add 的文件一起暂存并清空。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['git', 'git-workflow']
---

正改到一半，需要临时切去别的分支修个紧急 bug。直接 `git stash` 后一看目录：刚新建的几个组件文件还留在工作区里——因为 **`git stash` 默认只处理已被 Git 跟踪的文件，不带未跟踪文件（Untracked files）**，也没碰 `.gitignore` 忽略的文件。

## 三个常用层级

| 命令 | 已跟踪文件的改动 | 未跟踪新文件（`??`） | `.gitignore` 忽略的文件 |
|---|---|---|---|
| `git stash` | 收起 | **不收** | 不收 |
| `git stash push -u`（`--include-untracked`） | 收起 | **收起** | 不收 |
| `git stash push -a`（`--all`） | 收起 | 收起 | 连忽略文件也一起收 |

日常最推荐的是 `-u`。`-a` 很少用：它会把 `node_modules/`、`dist/` 甚至本地 `.env` 全都塞进 stash，恢复时一旦冲突非常麻烦，而且把大目录存取一遍很拖慢速度。

## 实测记录：`-u` 能藏新文件，但故意留下忽略文件

工作区里同时放了三种东西：已跟踪文件的修改（`app.js`）、刚新建还没 `add` 的文件（`draft-note.md`）以及被 `.gitignore` 规则匹配的文件（`local.env`）。对比 `git stash -u` 执行前后的 `git status --short` 就能看清它的边界。

```bash
git status --short
```

```text
 M app.js
?? .gitignore
?? draft-note.md
```

```bash
git stash push -u -m "login-wip"
git status --short
```

```text
?? local.env
```

```bash
git stash pop && git status --short
```

```text
 M app.js
?? .gitignore
?? draft-note.md
```

![git stash -u：把未跟踪新文件一起藏起来，切分支不被污染 终端实测输出截图](/images/git-stash-include-untracked-output.png)

对照 stash 前后的列表：

| 文件类型 | `git stash`（不加参数） | `git stash -u` | 恢复后（`pop`） |
|---|---|---|---|
| 已跟踪修改（` M app.js`） | 收起 | 收起 | 回到未暂存修改状态 |
| 未跟踪新文件（`?? draft-note.md`） | **留在工作区** | **收起并从工作区移走** | 恢复为未跟踪文件 |
| 忽略文件（如 `local.env`） | 留在工作区 | **留在工作区**（示例中它匹配了 `.gitignore`，所以 stash 后未跟踪列表里只剩它） | 仍在原地 |

日常切分支修 hotfix 时推荐 `git stash push -u -m "login-wip"`：`-u` 保证新建文件不污染新分支，`-m` 给暂存记录写上用途，几天后再恢复时看 `git stash list` 一眼就知道是哪件事的半成品。`pop` 如果遇到冲突会自动保留 stash 记录不删除，保护你的数据不丢。

## 常用辅助参数

```bash
# 给 stash 起个看得懂的名字，以后多条 stash 列表里不会分不清谁是谁
git stash push -u -m "fix-login-halfway"

# 查看当前所有 stash 列表及说明
git stash list

# 恢复最近一次 stash 并从列表删除（pop）
git stash pop

# 只恢复不删除（apply）——准备跨分支用两次时先用 apply 更保险
git stash apply stash@{0}

# 把某条 stash 恢复成独立新分支再解决冲突，适合改动隔了很久才想起来恢复
git stash branch recover-login stash@{0}
```

## 注意事项

- **`pop` 遇到冲突不会自动删除 stash**：当藏起来的改动和你当前分支的新改动改到了同一行，`git stash pop` 会在文件里留下冲突标记，**并且保留这条 stash 记录**（不会给你删掉）。这是好事，避免丢数据；解决完冲突确认无误后，再手动 `git stash drop` 清理掉它。
- **不要拿 `-a` 藏环境配置文件长期存放**：stash 适合临时过渡几小时到几天，不是长期存档仓库。超过一周的需求建议直接拉一个 `wip/xxx` 分支提交上去。
