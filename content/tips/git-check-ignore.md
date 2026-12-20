---
title: 'git check-ignore：查明某个文件为什么没被 Git 跟踪'
slug: git-check-ignore
summary: 'git check-ignore -v 直接告诉你是哪条 .gitignore 规则忽略了文件，附行号。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['git', 'troubleshooting']
---

明明刚建了一个配置文件，执行 `git status` 却死活看不到它；或者好不容易写进 `.gitignore` 的忽略规则就是不生效。靠肉眼对着几百行 `.gitignore` 猜规则，不如让 Git 自己告诉你答案。

## 实测记录：定位规则来源，并看穿「已跟踪文件」误区

在测试仓库 `.gitignore` 第一行写了 `*.log`，同时放了一个**新建未跟踪**的 `debug.log` 和一个之前用 `git add -f` **强制加入过版本库**的 `tracked.log`。分别用 `git check-ignore -v` 测试这两个文件，再看 `git status --short`：

```bash
git check-ignore -v debug.log
```

```text
.gitignore:1:*.log	debug.log
```

```bash
git status --short
```

```text

# 注：tracked.log 已被跟踪所以不出现在未跟踪列表；debug.log 被忽略未显示
```

![git check-ignore：查明某个文件为什么没被 Git 跟踪 终端实测输出截图](/images/git-check-ignore-output.png)

这组对比把「为什么 `.gitignore` 有时不灵」讲得最透彻：

1. `debug.log` 被忽略：`git check-ignore -v` 返回 `.gitignore:1:*.log`（Tab 分隔后面跟文件路径），清楚指出**命中的规则在 `.gitignore` 第 1 行**；
2. `git status --short` 里既没有 `debug.log`（被忽略隐藏了），也**没有显示 `tracked.log` 为未跟踪文件**——因为 `tracked.log` 之前被强制加入过 Git 跟踪，它已经是 tracked 状态；
3. **`.gitignore` 对已跟踪文件不生效**：如果你已经跟踪了一个文件再往 `.gitignore` 里加规则，`git status` 依然会继续追踪它每次修改。想让它真正被忽略，先把它从索引里移除（保留磁盘文件）：`git rm --cached tracked.log` 再提交；
4. `git check-ignore -v tracked.log` 对未忽略的路径**没有任何输出且退出码为 1**——所以判断「是否被忽略」也可以看退出码（0 表示被忽略，1 表示未被忽略），脚本里很方便。

如果 `check-ignore -v` 打印出来的规则来源不是项目的 `.gitignore`，而是 `.git/info/exclude` 或用户目录下的全局 excludes 文件，那就是全局配置在起作用——尤其当「为什么全组只有我的电脑忽略了某个文件」时，先查这两个位置。

## 排查「规则为什么不生效」的两个经典误区

### 误区 1：文件已经被 `git add` 跟踪了

`.gitignore` **只对尚未被 Git 跟踪的文件生效**。如果一个文件早就被提交过（tracked），后来才把它加进 `.gitignore`，`git status` 照样会追踪它的每次改动！

用下面命令区分「它到底是没被 ignore，还是已经被跟踪了」：

```bash
# 查询它有没有被忽略：没有任何输出且退出码为 1，说明它没被 ignore！
git check-ignore -v path/to/file

# 查询它是否已经被 Git 跟踪：有输出说明已被跟踪
git ls-files --error-unmatch path/to/file
```

如果确认已被跟踪，需要先从索引里移除（保留本地文件）：

```bash
git rm --cached path/to/file
git commit -m "chore: stop tracking ignored file"
```

### 误区 2：全局 gitignore 或仓库外的 exclude 在作怪

规则不一定只写在项目根目录的 `.gitignore` 里！它可能来自三个地方：

1. 各级子目录自己的 `.gitignore`；
2. 仓库里的 `.git/info/exclude`（仅本机生效、不提交到仓库，所以团队里只有你一个人出怪现象时先查它）；
3. 全局 `core.excludesFile`（通常在用户目录下，专门忽略 `.DS_Store`、`Thumbs.db`、编辑器临时文件）。

`git check-ignore -v` 的好处就是**把真实命中的文件路径直接打出来**——如果来源显示是 `/Users/.../.gitconfig` 指向的全局文件或 `.git/info/exclude`，你一眼就能定位，不用在项目里瞎找。

## 检查多条规则与目录

```bash
# 同时检查多个路径（只输出确实被忽略的，未被忽略的不会出现）
git check-ignore -v file1 file2 dir3/file4

# 非静默模式下看「所有匹配规则」而不只是最后生效的那一条（--no-index 不适用此处，用 debug 参数在特定版本支持，通用做法是 -v --non-matching）
git check-ignore -v --non-matching file.log
```

退出码约定也很简单：`0` 表示至少一个查询路径被忽略了，`1` 表示查询的路径**都未被忽略**，`128` 表示参数写错。在脚本里结合 `git check-ignore -q <路径>` 做条件判断非常方便。
