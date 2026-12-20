---
title: "cmd：del 与 ren，删除和重命名"
slug: cmd-del-ren
summary: "del 删文件、ren 改名，/f 强删只读、通配符批量操作要谨慎。"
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
del old.txt          :: 删除文件
del /f old.txt       :: 强制删除只读文件
ren old.txt new.txt  :: 重命名（同目录内）
ren *.tmp *.bak      :: 批量改后缀
```

## 注意事项

- cmd 的 del **不进回收站**，直接永久删除；通配符删除前先 `dir` 确认范围。
- 已实测：本机 ren 与 del 流程正常。
