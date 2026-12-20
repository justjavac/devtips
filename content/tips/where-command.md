---
title: "where：Windows 版 which，找可执行文件位置"
slug: where-command
summary: "where node 列出 PATH 里所有匹配可执行文件，查版本冲突第一步。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-29
publishedAt: 2026-11-29
tags: [windows, 命令行, 排障]
draft: true
---

## 操作

```bat
where node
where python
where /r D:\tools node.exe    :: 递归搜指定目录
```

列出 PATH 中所有匹配的可执行文件完整路径——装了多个版本时，**第一行就是实际生效的那个**。PowerShell 对应写法：`Get-Command node -All`。

## 注意事项

- 输出顺序 = PATH 顺序，上面的覆盖下面的。
- 已实测：本机 `where python` 返回两个路径（Python313 与商店占位），第一行为实际生效版本。
