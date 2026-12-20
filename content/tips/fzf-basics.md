---
title: "fzf：模糊搜索文件，终端找文件提速"
slug: fzf-basics
summary: "fzf 交互式模糊查找，git 分支、文件、历史命令边输边筛。"
category: dev-basics
tools: ["fzf"]
toolVersion: "fzf 0.x"
verifiedAt: 2026-09-26
publishedAt: 2026-09-26
tags: [工具, 终端, 效率]
draft: true
---

## 操作

```bash
winget install fzf
fzf                      # 模糊搜索当前目录文件
git branch | fzf         # 模糊搜分支
```

配合 `Ctrl+T` 贴路径进命令行，比一层层 tab 补全快得多。

## 注意事项

- 装完重开终端加载补全快捷键。
- 文档级验证。
