---
title: "cmd：copy 与 move，复制和移动"
slug: cmd-copy-move
summary: "copy 复制、move 移动/改名，/Y 覆盖不询问，批量文件管理基础。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-16
publishedAt: 2026-10-16
tags: [cmd, 入门, 文件管理]
draft: true
---

## 操作

```bat
copy a.txt b.txt            :: 复制
copy /Y a.txt dest\         :: 覆盖不询问
move a.txt dest\            :: 移动
move old.txt new.txt        :: 改名
```

## 注意事项

- 跨盘复制大量文件建议用 robocopy（本站另篇），支持续传与多线程。
- 已实测：本机 copy/move 往返正常。
