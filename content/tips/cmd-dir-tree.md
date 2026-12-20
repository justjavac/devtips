---
title: "cmd：dir 与 tree，看目录的两板斧"
slug: cmd-dir-tree
summary: "dir /s 递归列目录，tree /f 树状图看文件层级，输出重定向存档。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-15
publishedAt: 2026-10-15
tags: [cmd, 入门, 文件管理]
draft: true
---

## 操作

```bat
dir /b          :: 只列名字
dir /s          :: 递归列出所有文件
tree /f         :: 树状显示，含文件名
tree /f > tree.txt   :: 导出目录树到文件
```

## 注意事项

- `dir` 结尾加反斜杠只看目录，文件名加星号匹配。
- 已实测：本机 dir /b 与 tree /f 输出正常。
