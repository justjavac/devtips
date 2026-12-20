---
title: 'fzf：Ctrl + T 把搜到的文件直接插进命令行'
slug: fzf-ctrl-t-file-insert
summary: '配置好 key-bindings 后，输入 git add 后按 Ctrl+T 模糊选文件自动补路径。'
category: git-github
tools: ["fzf","git"]
toolVersion: 'fzf 0.x'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['fzf', 'git', '终端']
draft: true
---

## 操作

在 shell 里加载 fzf 的快捷键脚本后：

1. 输入 `git add `；
2. 按 `Ctrl + T` 弹出文件模糊选择器；
3. 输入文件名片段、回车——文件路径自动插到光标处。

也支持多选（`Ctrl + A` 全选匹配项后回车一次插入多个文件）。

## 注意事项

- PowerShell 用户可在 `$PROFILE` 里配置 PSReadLine 与 fzf 的集成函数实现类似效果。
- 验证方式：fzf 官方 key-bindings 说明核对。
