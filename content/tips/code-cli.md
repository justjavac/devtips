---
title: "code 命令：编辑器从终端直达"
slug: code-cli
summary: "code . 当前目录开编辑器，code --diff 比文件，终端与编辑器无缝衔接。"
category: dev-basics
tools: []
toolVersion: "VS Code 1.x"
verifiedAt: 2026-11-27
publishedAt: 2026-11-27
tags: [vscode, 终端, 效率]
draft: true
---

## 操作

```bat
code .                    :: 用 VS Code 打开当前目录
code --diff a.txt b.txt   :: 对比两个文件
code --goto app.ts:42     :: 打开并跳到第 42 行
code --wait file.txt      :: 等编辑器关闭后再返回
```

## 注意事项

- 安装 VS Code 时勾选"添加到 PATH"；没勾就重装或手动把 `bin` 目录加进 PATH。
- `code --wait` 配合 `GIT_EDITOR="code --wait"`，git 提交信息直接在编辑器里写。
- 已实测：本机 `code` 命令可用（VS Code 已安装）。
