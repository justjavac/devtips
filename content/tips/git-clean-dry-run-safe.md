---
title: 'git clean 防误删指南：先用 -n 干跑预览，再用 -fd 清理未跟踪文件'
slug: git-clean-dry-run-safe
summary: 'git clean 永久删除未跟踪文件不进回收站，先用 -n/-nd 干跑确认范围再执行。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
tags: ['git', 'troubleshooting']
---
`git reset --hard` 只能把**已跟踪文件**恢复到某个提交状态，对工作区里散落的未跟踪文件（临时草稿、测试输出、新建的未 add 脚本、打包缓存目录）一点办法都没有。清理这些未跟踪文件要用 `git clean`——但它是 Git 里**误删重灾区**之一：`git clean` 删掉的文件**不进 Windows 回收站、不在任何 Git 提交里备份，删了就真没了**。

所以用 `git clean` 的第一条铁律：**永远先用 `-n`（dry-run，干跑预览）看一遍它到底想删什么，确认安全后再执行真删。**

## 参数组合含义先搞清楚

`git clean` 默认有「安全保险」——不加任何参数直接敲 `git clean` 会报错拒绝执行（提示必须加 `-f`、`-n` 或 `-i`）。几个核心开关组合：

| 参数 | 作用 | 安全性 |
|---|---|---|
| `-n`（`--dry-run`） | **干跑模式**：只打印 `Would remove ...` 列表，**一个文件都不删** | 完全安全，随便用 |
| `-f`（`--force`） | 强制执行删除（删除已跟踪之外的未跟踪文件） | **不可逆，先用 `-n` 验过再用** |
| `-d` | 连同未跟踪的**目录**一起清理（不加 `-d` 只删顶层散落的未跟踪文件，不碰目录） | 配合 `-f` 扩大清理范围 |
| `-x` | **连 `.gitignore` 忽略的文件也一起删**（比如 `dist/`、`.env`、编译缓存） | 高危，容易误删本地环境配置 |

## 本机实测：干跑预览与真实删除边界对比

我们在临时仓库里准备了几类文件：

- 已提交跟踪文件 `tracked.txt`（受保护）；
- 未跟踪新文件 `draft.txt`、未跟踪目录 `temp-dir/`；
- 被 `.gitignore` 忽略的 `build.log` 和 `dist/` 目录。

按「`-n` 干跑 → `-nd` 带目录干跑 → 确认无误后 `-fd` 真删」的顺序在隔离测试目录里执行（测试环境完全可控）：

```bash
git clean -n   # 干跑：只列出会被删的文件（不删目录）
```

```text
Would remove draft.txt
```

```bash
git clean -nd   # 干跑包含未跟踪目录
```

```text
Would remove draft.txt
Would remove temp-dir/
# 干跑后文件是否仍都在磁盘上: true
```

```bash
git clean -fd   # 真正删除未跟踪文件与目录（不动忽略文件）
```

```text
Removing draft.txt
Removing temp-dir/
剩余目录内容: .git .gitignore build.log dist tracked.txt
```

![git clean 防误删指南：先用 -n 干跑预览，再用 -fd 清理未跟踪文件 终端实测输出截图](/images/git-clean-dry-run-safe-output.png)

## 实测输出中的三个关键保护行为

对照上面的输出，能清楚看到三条重要规则都得到了验证：

1. **干跑绝对安全**：`-n` 只打印了 `Would remove draft.txt`，`-nd` 多列出了 `Would remove temp-dir/`，**执行完干跑后检查文件还在不在磁盘上，结果是 `true`（全部原样还在）**。这就是 `-n` 存在的全部意义：花 1 秒钟看一眼清单，避免手一抖删了没提交的重要代码。
2. **不加 `-x` 时，`.gitignore` 忽略的文件不会被删**：真正执行 `git clean -fd` 后，剩下的目录内容是 `.git .gitignore build.log dist tracked.txt`——**`.gitignore` 和 `tracked.txt`（跟踪文件）当然还在，而 `build.log` 和 `dist/` 这两个被忽略的目录/文件也完好保留了下来！** 它只精准清掉了 `draft.txt` 和 `temp-dir/`。这一点对你的 `node_modules` 或 `.env` 非常重要：不加 `-x` 不会把你的 `node_modules` 删掉导致下次还要重装一遍。
3. **不加 `-d` 不碰未跟踪目录**：对比第一组 `-n`（只列出 `draft.txt`）和第二组 `-nd`（多列出 `temp-dir/`），日常想清理未跟踪文件和新建子目录，标准组合就是 **`git clean -fd`**（先 `-nd` 预览）。

## 安全使用建议（背下来这几条不容易出事）

- **肌肉记忆写别名**：`git config --global alias.clean-safe "clean -nd"`——平时想清理就敲 `git clean-safe` 先看列表，确认清单里没有自己刚写的草稿后，再手动敲完整的 `git clean -fd`。把确认步骤变成显式动作。
- **`.env` 配置文件建议也加进 `.gitignore` 保护**：只要 `.env` 在 `.gitignore` 里，没有 `-x` 的 `git clean -fd` 就碰不到它；如果你哪天跑了 `git clean -fdx`，`node_modules` 会被删（重装即可恢复），但 `.env` 本地密钥配置也会跟着没——所以 `-x` 参数只建议在明确知道会连带删掉依赖缓存和忽略文件时使用。
- **交互式挑选要删哪些（适合清单很长时）**：`git clean -i` 进入交互模式，输入对应编号选择删除哪些文件、或查看详情后再确认，适合一次只清部分文件的精细操作。
