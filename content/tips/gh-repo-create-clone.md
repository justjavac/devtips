---
title: 'gh：命令行创建仓库、一键克隆与网页直达'
slug: gh-repo-create-clone
summary: 'gh repo create 建仓库、gh repo clone 克隆、gh browse 直达网页链接。'
category: git-github
tools: ['gh']
toolVersion: 'gh 2.89.0'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['gh', 'GitHub', '仓库', 'CLI']
draft: true
---

新建 GitHub 仓库、把本地已有项目推上去、克隆别人的仓库，全程不用离开终端；想打开网页看代码或 blame，也有内置命令直达对应页面。

## 创建新仓库

```bash
# 不带参数进入交互式向导（推荐第一次用）
gh repo create

# 非交互式：必须显式指定 --public / --private / --internal 之一
gh repo create my-project --private --clone

# 带描述、gitignore 模板和开源许可证
gh repo create my-project --public --clone \
  -d "My side project" -g Node -l MIT
```

关键规则（核对自 `gh repo create --help`）：

- 非交互模式只给仓库名不够，**必须同时给可见性参数**（`--public`、`--private` 或 `--internal`），否则命令会报错或转入交互提示。
- 省略 `OWNER/` 前缀时，默认建在**当前登录账号**名下；组织仓库写成 `org-name/my-project`（需要在组织内有建库权限）。
- `-c, --clone` 建完后立刻克隆到当前目录；`-r, --remote` 可以自定义远程名（默认 `origin`）。

## 把本地已有目录推成 GitHub 仓库

目录里已经 `git init` 并有提交时，加 `--source` 和 `--push`：

```bash
cd my-local-project
gh repo create my-local-project --private --source=. --push
```

`--source` 指定本地仓库路径（默认远程仓库名取源目录名），`--push` 会把本地提交一起推送到新远程。若本地还没有任何 commit，需要先 `git add` + `git commit` 再执行。

## 克隆与网页直达

```bash
# 克隆仓库（自动按 gh 配置选择 HTTPS 或 SSH）
gh repo clone owner/repo
gh repo clone owner/repo subdir-name    # 指定本地目录名

# 浏览器打开仓库主页
gh repo view --web

# gh browse：打开网页，或用 -n 只打印 URL 不弹浏览器
gh browse
gh browse -n                           # 打印仓库主页 URL
gh browse -n --blame README.md         # 打印 README 在默认分支的 blame 链接
gh browse -b feature-x -n src/index.ts # 指定分支打开某个文件
```

`gh browse -n` 在脚本里特别实用：本机在一个仓库中实测输出如下（不会弹出浏览器窗口）：

```text
https://github.com/justjavac/devtips
https://github.com/justjavac/devtips/blame/main/README.md
```

`gh browse` 还支持 `--actions`、`--releases`、`--wiki`、`--settings`、`--projects` 直接跳到对应子页面；在当前终端把某行代码地址发给同事时，加 `-n` 复制链接即可。

## 注意事项

- `gh repo create` 会**真实创建远程仓库并触发 GitHub API 写入**，批量测试脚本时别拿正式账号乱建公开仓库；内部试验统一加 `--private`。本文未实际创建新仓库，创建参数与说明核对自 gh 2.89.0 官方帮助输出；`gh repo view --json nameWithOwner` 与 `gh browse -n` 已在本机实测通过。
- `gh repo create` 创建的仓库默认分支名跟随你的 GitHub 账号设置（Settings → Repositories → Default branch），不一定是 `master` 或 `main`，脚本里写死分支名前先用 `gh repo view --json defaultBranchRef` 查一下。
- 已有本地仓库且已配置 `origin` 时，再加 `--source=. --push` 可能因 remote 已存在而失败，先 `git remote -v` 检查。
