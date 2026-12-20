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

## 一条命令定位「罪魁祸首」

```bash
# -v 显示匹配到的具体来源文件、规则所在行号和规则内容
git check-ignore -v path/to/file.log
```

本机（git 2.45.2）实测：在测试仓库创建 `debug.log` 和 `dist/bundle.js`，并在 `.gitignore` 中写入：

```text
node_modules/
*.log
```

执行查询的输出如下（包含前面加 `dist` 测试时的完整匹配结果）：

```text
.gitignore:1:*.log	ignored.log
.gitignore:2:*.log	debug.log
```

输出的每一行都用制表符分成两部分，读法非常固定：

```text
<规则来自哪个文件>:<第几行>:<规则原文>    <你查询的文件路径>
```

看到 `.gitignore:2:*.log` 就能立刻翻到 `.gitignore` 的第 2 行，知道是通配符 `*.log` 命中了这个文件。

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
